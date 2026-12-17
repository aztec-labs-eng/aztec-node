import { omit } from '@aztec-labs/foundation/collection';
import { inspect } from '@aztec-labs/foundation/inspect';
import { type Logger, type LoggerBindings, createLogger } from '@aztec-labs/foundation/log';
import { retryUntil } from '@aztec-labs/foundation/retry';
import type { DateProvider } from '@aztec-labs/foundation/timer';
import { type Client, type Hex, type PublicActions, publicActions, walletActions } from 'viem';

import { computeSignedTransactionHash, parseSignedTransaction, recoverSignedTransactionAddress } from '../blob_tx.js';
import { type ViemClient, isExtendedClient } from '../types.js';

const MAX_WAIT_TIME_SECONDS = 180;

/** The public actions needed to follow the chain. */
type BlockReader = Pick<PublicActions, 'getBlock' | 'getBlockNumber'>;

/** Returns whether the client was already extended with viem's public actions, which are only added all together. */
function hasPublicActions(client: Client): client is Client & BlockReader {
  return 'getBlockNumber' in client && typeof client.getBlockNumber === 'function';
}

/** Returns the client itself if it has public actions, or an extension of it that does. */
function toBlockReader(client: Client): BlockReader {
  return hasPublicActions(client) ? client : client.extend(publicActions);
}

export function waitUntilBlock<T extends Client>(
  client: T,
  blockNumber: number | bigint,
  logger?: Logger,
  timeout?: number,
) {
  const publicClient = toBlockReader(client);

  return retryUntil(
    async () => {
      const currentBlockNumber = await publicClient.getBlockNumber({ cacheTime: 0 });
      logger?.debug(`Block number is ${currentBlockNumber} (waiting until ${blockNumber})`);
      return currentBlockNumber >= BigInt(blockNumber);
    },
    `Wait until L1 block ${blockNumber}`,
    timeout ?? MAX_WAIT_TIME_SECONDS,
    0.1,
  );
}

export function waitUntilL1Timestamp<T extends Client>(
  client: T,
  timestamp: number | bigint,
  logger?: Logger,
  timeout?: number,
) {
  const publicClient = toBlockReader(client);

  let lastBlock: bigint | undefined = undefined;
  return retryUntil(
    async () => {
      const currentBlockNumber = await publicClient.getBlockNumber({ cacheTime: 0 });
      if (currentBlockNumber === lastBlock) {
        return false;
      }
      lastBlock = currentBlockNumber;
      const currentBlock = await publicClient.getBlock({ includeTransactions: false, blockNumber: currentBlockNumber });
      const currentTs = currentBlock.timestamp;
      logger?.debug(`Block timstamp is ${currentTs} (waiting until ${timestamp})`);
      return currentTs >= BigInt(timestamp);
    },
    `Wait until L1 timestamp ${timestamp}`,
    timeout ?? MAX_WAIT_TIME_SECONDS,
    0.1,
  );
}

/** Manages tx delaying for testing, intercepting sendRawTransaction calls to delay or cancel them. */
export class Delayer {
  private logger: Logger;

  public maxInclusionTimeIntoSlot: number | undefined = undefined;
  public ethereumSlotDuration: bigint;
  public nextWait:
    | { l1Timestamp: bigint; timeoutSeconds?: number }
    | { l1BlockNumber: bigint; timeoutSeconds?: number }
    | { indefinitely: true }
    | undefined = undefined;
  public sentTxHashes: Hex[] = [];
  public cancelledTxs: Hex[] = [];

  constructor(
    public dateProvider: DateProvider,
    opts: { ethereumSlotDuration: bigint | number },
    bindings: LoggerBindings,
  ) {
    this.ethereumSlotDuration = BigInt(opts.ethereumSlotDuration);
    this.logger = createLogger('ethereum:tx_delayer', bindings);
  }

  /** Returns the logger instance used by this delayer. */
  getLogger(): Logger {
    return this.logger;
  }

  /** Returns the hashes of all effectively sent txs. */
  getSentTxHashes() {
    return this.sentTxHashes;
  }

  /** Returns the raw hex for all cancelled txs. */
  getCancelledTxs(): Hex[] {
    return this.cancelledTxs;
  }

  /** Delays the next tx to be sent so it lands on the given L1 block number. */
  pauseNextTxUntilBlock(l1BlockNumber: number | bigint, timeoutSeconds?: number) {
    this.nextWait = { l1BlockNumber: BigInt(l1BlockNumber), timeoutSeconds };
  }

  /** Delays the next tx to be sent so it lands on the given timestamp. */
  pauseNextTxUntilTimestamp(l1Timestamp: number | bigint, timeoutSeconds?: number) {
    this.nextWait = { l1Timestamp: BigInt(l1Timestamp), timeoutSeconds };
  }

  /** Delays the next tx to be sent indefinitely. */
  cancelNextTx() {
    this.nextWait = { indefinitely: true };
  }

  /**
   * Sets max inclusion time into slot. If more than this many seconds have passed
   * since the last L1 block was mined, then any tx will not be mined in the current
   * L1 slot but will be deferred for the next one.
   */
  setMaxInclusionTimeIntoSlot(seconds: number | undefined) {
    this.maxInclusionTimeIntoSlot = seconds;
  }
}

/**
 * Creates a new Delayer instance. Exposed so callers can create a single shared delayer
 * and pass it to multiple `wrapClientWithDelayer` calls.
 */
export function createDelayer(
  dateProvider: DateProvider,
  opts: { ethereumSlotDuration: bigint | number },
  bindings: LoggerBindings,
): Delayer {
  return new Delayer(dateProvider, opts, bindings);
}

/** Tries to recover the sender address from a serialized signed transaction. */
async function tryRecoverSender(serializedTransaction: Hex): Promise<string | undefined> {
  try {
    return await recoverSignedTransactionAddress(serializedTransaction);
  } catch {
    return undefined;
  }
}

/**
 * Wraps a viem client with tx delaying logic. Returns the wrapped client.
 * The delayer intercepts sendRawTransaction calls and delays them based on the delayer's state.
 */
export function wrapClientWithDelayer<T extends ViemClient>(client: T, delayer: Delayer): T {
  const logger = delayer.getLogger();

  // Tweak sendRawTransaction so it uses the delay defined in the delayer.
  // Note that this will only work with local accounts (ie accounts for which we have the private key).
  // Transactions signed by the node will not be delayed since they use sendTransaction directly,
  // but we do not use them in our codebase at all.
  const delayRawTxs = (publicClient: Client & BlockReader & Pick<PublicActions, 'sendRawTransaction'>) => ({
    async sendRawTransaction(...args: Parameters<PublicActions['sendRawTransaction']>) {
      let wait: Promise<unknown> | undefined;
      let txHash: Hex | undefined;

      const { serializedTransaction } = args[0];
      const sender = await tryRecoverSender(serializedTransaction);

      if (delayer.nextWait !== undefined) {
        // Check if we have been instructed to delay the next tx.
        const waitUntil = delayer.nextWait;
        delayer.nextWait = undefined;

        // Compute the tx hash manually so we emulate sendRawTransaction response
        txHash = computeSignedTransactionHash(serializedTransaction);

        // Cancel tx outright if instructed
        if ('indefinitely' in waitUntil && waitUntil.indefinitely) {
          logger.info(`Cancelling tx ${txHash}`, { sender });
          delayer.cancelledTxs.push(serializedTransaction);
          return Promise.resolve(txHash);
        }

        // Or wait until the desired block number or timestamp
        wait =
          'l1BlockNumber' in waitUntil
            ? waitUntilBlock(publicClient, waitUntil.l1BlockNumber - 1n, logger, waitUntil.timeoutSeconds)
            : 'l1Timestamp' in waitUntil
              ? waitUntilL1Timestamp(
                  publicClient,
                  waitUntil.l1Timestamp - delayer.ethereumSlotDuration,
                  logger,
                  waitUntil.timeoutSeconds,
                )
              : undefined;

        logger.info(`Delaying tx ${txHash} until ${inspect(waitUntil)}`, {
          sender,
          argsLen: args.length,
          ...omit(parseSignedTransaction(serializedTransaction), 'data', 'sidecars'),
        });
      } else if (delayer.maxInclusionTimeIntoSlot !== undefined) {
        // Check if we need to delay txs sent too close to the end of the slot.
        const currentBlock = await publicClient.getBlock({ includeTransactions: false });
        const { timestamp: lastBlockTimestamp, number } = currentBlock;
        const now = delayer.dateProvider.now();

        txHash = computeSignedTransactionHash(serializedTransaction);
        const logData = {
          sender,
          ...omit(parseSignedTransaction(serializedTransaction), 'data', 'sidecars'),
          lastBlockTimestamp,
          now,
          maxInclusionTimeIntoSlot: delayer.maxInclusionTimeIntoSlot,
        };

        if (now / 1000 - Number(lastBlockTimestamp) > delayer.maxInclusionTimeIntoSlot) {
          // If the last block was mined more than `maxInclusionTimeIntoSlot` seconds ago, then we cannot include
          // any txs in the current slot, so we delay the tx until the next slot.
          logger.info(`Delaying inclusion of tx ${txHash} until the next slot since it was sent too late`, logData);
          wait = waitUntilBlock(publicClient, number + 1n, logger);
        } else {
          logger.debug(`Immediately sending tx ${txHash} as it was received early enough in the slot`, logData);
        }
      }

      if (wait !== undefined) {
        // Do not await here so we can return the tx hash immediately as if it had been sent on the spot.
        // Instead, delay it so it lands on the desired block number or timestamp, assuming anvil will
        // mine it immediately.
        void wait!
          .then(async () => {
            const clientTxHash = await publicClient.sendRawTransaction(...args);
            if (clientTxHash !== txHash) {
              logger.error(`Tx hash returned by the client does not match computed one`, {
                clientTxHash,
                computedTxHash: txHash,
              });
            }
            logger.info(`Sent previously delayed tx ${clientTxHash}`, { sender });
            delayer.sentTxHashes.push(clientTxHash);
          })
          .catch(err => logger.error(`Error sending tx after delay`, err));
        return Promise.resolve(txHash!);
      } else {
        const txHash = await publicClient.sendRawTransaction(...args);
        logger.debug(`Sent tx immediately ${txHash}`, { sender });
        delayer.sentTxHashes.push(txHash);
        return txHash;
      }
    },
  });

  // The sendRawTransaction override is applied to all clients regardless of type.
  const original: ViemClient = client;
  if (!isExtendedClient(original)) {
    return original.extend(delayRawTxs) as T;
  }

  // Only re-bind wallet actions (sendTransaction, writeContract, deployContract) for wallet clients.
  // This is needed for tests that use wallet actions directly rather than sendRawTransaction.
  const extended = original
    .extend(delayRawTxs)
    // Re-extend with sendTransaction so it uses the modified sendRawTransaction.
    .extend(client => ({ sendTransaction: walletActions(client).sendTransaction }))
    // And with the actions that depend on the modified sendTransaction
    .extend(client => ({
      writeContract: walletActions(client).writeContract,
      deployContract: walletActions(client).deployContract,
    }));

  return extended as T;
}
