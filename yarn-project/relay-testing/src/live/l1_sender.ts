import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';
import { asyncMap } from '@aztec-labs/foundation/async-map';
import { sumBigint } from '@aztec-labs/foundation/bigint';
import { compactArray, maxBy } from '@aztec-labs/foundation/collection';
import type { Logger } from '@aztec-labs/foundation/log';
import { bufferToHex, hexToBuffer } from '@aztec-labs/foundation/string';
import { sendTransaction, signTransaction } from '@aztec-labs/relay-deployment';
import {
  type Hex,
  type TransactionReceipt,
  TransactionReceiptNotFoundError,
  type TransactionSerializedEIP1559,
  formatEther,
  keccak256,
  parseTransaction,
} from 'viem';

import { LiveTestError } from './errors.js';
import type { L1Attempt, L1Operation, LiveJournal } from './journal.js';
import { type PollOptions, poll } from './poll.js';

/**
 * How many times the base fee a transaction can pay. It never gets a higher fee later, and all of this counts for the
 * limits until its block is final.
 */
const BASE_FEE_MARGIN = 4n;

/** The most that a journal can spend. It counts what each transaction can cost until it is known what it cost. */
export type SpendLimits = { maxEth?: bigint; maxAztec?: bigint };

/** The limits, and how long to wait for each transaction. */
export type L1SenderOptions = SpendLimits & PollOptions;

/** A transaction to send once. */
export type L1Call = Pick<L1Operation, 'to' | 'data'> & Partial<Pick<L1Operation, 'aztec'>>;

/** A transaction of the journal that no block has, and that can still get into one. */
export type WaitingTransaction = {
  /** The one of its operation. */
  name: string;
  hash: Hex;
  nonce: number;
  /** The most that it pays, which has to be over the base fee for a block to take it. */
  maxFeePerGas: bigint;
  /** The one of the last block. */
  baseFeePerGas: bigint;
};

type AttemptState =
  | { type: 'included'; receipt: TransactionReceipt }
  /** Its nonce is free, so it can still be included. */
  | { type: 'waiting' }
  /** Another transaction has its nonce, in a block that can still leave the chain. */
  | { type: 'contested' }
  /** Another transaction has its nonce for good. */
  | { type: 'replaced' };

/**
 * The only thing here that sends L1 transactions. It saves each one in the journal before it sends it, and one after the
 * other. An operation gets a second transaction only when the first one cannot have any effect any more: its nonce was
 * used by another one, or it reverted, and that is final.
 */
export class L1Sender {
  constructor(
    private readonly client: ExtendedViemWalletClient,
    private readonly journal: LiveJournal,
    private readonly options: L1SenderOptions,
    private readonly log: Logger,
  ) {}

  /** Sends again all that a reorg or a process that stopped left out of the chain, and waits for it. */
  public async recover(): Promise<void> {
    for (const { name, attempt } of this.getUnfinished()) {
      await this.follow(name, attempt);
    }
  }

  /**
   * Does something on L1 once, no matter how many times this is called with the same name.
   * @returns The receipt of the transaction that did it.
   */
  public async send(name: string, call: L1Call): Promise<TransactionReceipt> {
    const { to, data, aztec = 0n } = call;
    const saved = this.journal.getL1Operation(name);
    if (saved && (!saved.to.equals(to) || saved.data !== data || saved.aztec !== aztec)) {
      throw new LiveTestError('journal', `The journal has another transaction for ${name}, so this was not sent.`);
    }
    const last = saved?.attempts.at(-1);
    if (last) {
      const receipt = await this.follow(name, last);
      if (receipt?.status === 'success') {
        return receipt;
      }
      if (receipt && !(await this.isFinal(receipt.blockNumber))) {
        // A reorg could still make it work, besides the one that replaces it.
        throw new LiveTestError(
          'reverted',
          `Transaction ${last.hash} for ${name} reverted. Run this again once L1 block ${receipt.blockNumber} is final.`,
        );
      }
    }

    const attempt = await this.sign(name, { chain: 'l1', to, data, aztec, attempts: this.getAttempts(name) });
    const receipt = await this.follow(name, attempt);
    if (receipt?.status !== 'success') {
      const outcome = receipt ? 'reverted' : 'was replaced by one that is not in the journal';
      throw new LiveTestError('reverted', `Transaction ${attempt.hash} for ${name} ${outcome}.`);
    }
    return receipt;
  }

  /** Returns what the transactions of the journal cost, or can cost until that is final. */
  public getSpent(): { eth: bigint; aztec: bigint } {
    const operations = this.journal.operations.flatMap(([, operation]) =>
      operation.chain === 'l1' ? [operation] : [],
    );
    return {
      eth: sumBigint(operations.flatMap(({ attempts }) => attempts.map(({ cost, maxCost }) => cost ?? maxCost))),
      aztec: sumBigint(operations.map(({ aztec }) => aztec)),
    };
  }

  /** Finds what no block has yet. It sends nothing, so it also works while another process sends. */
  public async findWaiting(): Promise<WaitingTransaction[]> {
    const { baseFeePerGas } = await this.client.getBlock({ includeTransactions: false });
    const found = await asyncMap(this.getUnfinished(), async ({ name, attempt }) => {
      const { type } = await this.getState(attempt);
      if (type !== 'waiting') {
        return undefined;
      }
      const { maxFeePerGas } = parseTransaction(await this.readTransaction(attempt.hash));
      const { hash, nonce } = attempt;
      return { name, hash, nonce, maxFeePerGas: maxFeePerGas ?? 0n, baseFeePerGas: baseFeePerGas ?? 0n };
    });
    return compactArray(found);
  }

  /** Returns the last transaction of each operation that is not final, in the order in which they can be included. */
  private getUnfinished(): { name: string; attempt: L1Attempt }[] {
    return compactArray(
      this.journal.operations.map(([name, operation]) => {
        const attempt =
          operation.chain === 'l1' && !operation.included?.isFinal ? operation.attempts.at(-1) : undefined;
        return attempt && { name, attempt };
      }),
    ).sort((a, b) => a.attempt.nonce - b.attempt.nonce);
  }

  private async readTransaction(hash: Hex): Promise<TransactionSerializedEIP1559> {
    return bufferToHex(await this.journal.readTransaction(hash)) as TransactionSerializedEIP1559;
  }

  private getAttempts(name: string): L1Attempt[] {
    return this.journal.getL1Operation(name)?.attempts ?? [];
  }

  private async sign(name: string, operation: L1Operation): Promise<L1Attempt> {
    const nonce = await this.getNonce();
    const { to, data, aztec, attempts } = operation;
    const signed = await signTransaction(this.client, { to: to.toString(), data, nonce }, BASE_FEE_MARGIN);
    const { serializedTransaction, gas, maxFeePerGas } = signed;
    const attempt = { hash: keccak256(serializedTransaction), nonce, maxCost: gas * maxFeePerGas };
    this.checkLimits(name, attempt.maxCost, attempts.length === 0 ? aztec : 0n);

    // The bytes first, so that the journal never has a transaction without them.
    await this.journal.saveTransaction(attempt.hash, hexToBuffer(serializedTransaction));
    await this.journal.saveOperation(name, { ...operation, included: undefined, attempts: [...attempts, attempt] });
    this.log.info(`Sending L1 transaction ${attempt.hash} for ${name}`, { ...attempt, to });
    return attempt;
  }

  private checkLimits(name: string, eth: bigint, aztec: bigint): void {
    const spent = this.getSpent();
    for (const [unit, total, limit] of [
      ['ETH', spent.eth + eth, this.options.maxEth],
      ['AZTEC', spent.aztec + aztec, this.options.maxAztec],
    ] as const) {
      if (limit !== undefined && total > limit) {
        throw new LiveTestError(
          'over_limit',
          `With ${name}, this journal can spend ${formatEther(total)} ${unit}, and the limit is ${formatEther(limit)}.`,
        );
      }
    }
  }

  /** Returns the next nonce, once the RPC knows all that is in the journal. */
  private async getNonce(): Promise<number> {
    const used = this.journal.operations.flatMap(([, operation]) =>
      operation.chain === 'l1' ? operation.attempts.map(({ nonce }) => nonce) : [],
    );
    const lowest = (maxBy(used, nonce => nonce) ?? -1) + 1;
    const nonce = await this.poll('RPC is up to date', async () => {
      const count = await this.getTransactionCount('latest');
      return count >= lowest ? { count } : undefined;
    });
    if ((await this.getTransactionCount('pending')) > nonce.count) {
      const { address } = this.client.account;
      throw new LiveTestError(
        'not_included',
        `Account ${address} has pending transactions that are not of this journal.`,
      );
    }
    return nonce.count;
  }

  /**
   * Waits until a transaction is included, sending its same bytes again if needed.
   * @returns Its receipt, or undefined if it can never be included.
   */
  private async follow(name: string, attempt: L1Attempt): Promise<TransactionReceipt | undefined> {
    let wasSent = false;
    const { receipt } = await this.poll(`L1 transaction ${attempt.hash} for ${name}`, async () => {
      const state = await this.getState(attempt);
      if (state.type === 'waiting' && !wasSent) {
        await sendTransaction(this.client, await this.readTransaction(attempt.hash));
        wasSent = true;
      }
      if (state.type === 'included') {
        return { receipt: state.receipt };
      }
      const included = this.journal.getL1Operation(name)?.included;
      if (state.type === 'replaced' && included) {
        // The account is only for this, so it is more likely that the RPC is behind or deletes old receipts.
        throw new Error(
          `The RPC does not have the receipt of ${included.hash}, which was in block ${included.blockNumber}`,
        );
      }
      return state.type === 'replaced' ? { receipt: undefined } : undefined;
    });
    await this.saveOutcome(name, attempt, receipt);
    return receipt;
  }

  private async saveOutcome(name: string, attempt: L1Attempt, receipt: TransactionReceipt | undefined): Promise<void> {
    const operation = this.journal.getL1Operation(name)!;
    const isFinal = !receipt || (await this.isFinal(receipt.blockNumber));
    // In another block it could cost more, so until then what counts is the most that it can cost.
    const cost = isFinal ? (receipt ? receipt.gasUsed * receipt.effectiveGasPrice : 0n) : undefined;
    const attempts = operation.attempts.map(other => (other.hash === attempt.hash ? { ...attempt, cost } : other));
    const included = receipt?.status === 'success' && {
      hash: attempt.hash,
      blockNumber: receipt.blockNumber,
      isFinal,
    };
    await this.journal.saveOperation(name, { ...operation, attempts, included: included || undefined });
  }

  private async getState({ hash, nonce }: L1Attempt): Promise<AttemptState> {
    // The receipt goes last: if the nonce was used before it, and it is not there, another transaction used it.
    const finalized = await this.getTransactionCount('finalized');
    const latest = await this.getTransactionCount('latest');
    const receipt = await this.getReceipt(hash);
    if (receipt) {
      return { type: 'included', receipt };
    }
    return { type: finalized > nonce ? 'replaced' : latest > nonce ? 'contested' : 'waiting' };
  }

  private async getReceipt(hash: Hex): Promise<TransactionReceipt | undefined> {
    try {
      return await this.client.getTransactionReceipt({ hash });
    } catch (err) {
      if (err instanceof TransactionReceiptNotFoundError) {
        return undefined;
      }
      throw err;
    }
  }

  private getTransactionCount(blockTag: 'latest' | 'pending' | 'finalized'): Promise<number> {
    return this.client.getTransactionCount({ address: this.client.account.address, blockTag });
  }

  private async isFinal(blockNumber: bigint): Promise<boolean> {
    const finalized = await this.client.getBlock({ blockTag: 'finalized', includeTransactions: false });
    return finalized.number >= blockNumber;
  }

  private poll<T>(name: string, tryGet: () => Promise<T | undefined>): Promise<T> {
    return poll(name, this.options, tryGet);
  }
}
