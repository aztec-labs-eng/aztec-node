import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { Logger } from '@aztec-labs/foundation/log';
import {
  BaseError,
  type Hex,
  InvalidParamsRpcError,
  type TransactionReceipt,
  TransactionReceiptNotFoundError,
} from 'viem';

import type { ViemPublicClient } from '../types.js';
import { type L1AttemptOutcome, toL1AttemptOutcome } from './attempt.js';

/** Number of transaction receipts to read from L1 in parallel for one nonce. */
export const MAX_RECEIPTS_AT_ONCE = 20;

/** Number and hash of an L1 block. */
export type L1BlockRef = { number: bigint; hash: Hex };

/** The L1 reads that reconciliation needs. */
export type L1AttemptClient = Pick<ViemPublicClient, 'getBlock' | 'getTransactionCount' | 'getTransactionReceipt'>;

/** Thrown if L1 reads do not describe the chain of the block they should be about. Reading again later can work. */
export class L1ViewError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'L1ViewError';
  }
}

/**
 * Reads L1 as of one block. Some reads can only be made by block number or transaction hash, so what they return is
 * only valid if {@link assertCanonical} passes after all of them.
 */
export class CanonicalL1View {
  private readonly blockHashes = new Map<bigint, Promise<Hex>>();

  constructor(
    private readonly client: L1AttemptClient,
    public readonly block: L1BlockRef,
    private readonly log: Logger,
  ) {
    this.blockHashes.set(block.number, Promise.resolve(block.hash));
  }

  /** Returns the hash of the block of this chain with the given number, which cannot be after that of the view. */
  public getBlockHash(blockNumber: bigint): Promise<Hex> {
    if (blockNumber > this.block.number) {
      throw new L1ViewError(`L1 block ${blockNumber} is after block ${this.block.number}`);
    }
    let hash = this.blockHashes.get(blockNumber);
    if (hash === undefined) {
      hash = this.readBlockHash(blockNumber);
      this.blockHashes.set(blockNumber, hash);
    }
    return hash;
  }

  /** Returns whether the given block is part of this canonical chain, up to the block of the view. */
  public async isCanonicalBlock({ number, hash }: L1BlockRef): Promise<boolean> {
    return number <= this.block.number && (await this.getBlockHash(number)) === hash;
  }

  /** Returns the number of transactions that the account has sent as of the block. */
  public async getTransactionCount(account: EthAddress): Promise<number> {
    const address = account.toString();
    try {
      return await this.client.getTransactionCount({
        address,
        blockHash: this.block.hash,
        requireCanonical: true,
      });
    } catch (err) {
      // Not every RPC takes a block hash here. With any other error the RPC may not have this block, and reading by number
      // could then return the nonce in another fork.
      if (!(err instanceof BaseError && err.walk(cause => cause instanceof InvalidParamsRpcError))) {
        throw err;
      }
      this.log.debug(`Could not read a nonce by block hash, trying by number`, { address, ...this.block, err });
    }
    await this.assertCanonical();
    const count = await this.client.getTransactionCount({ address, blockNumber: this.block.number });
    await this.assertCanonical();
    return count;
  }

  /** Returns the receipt of a transaction that was mined in this chain, up to the block. */
  public async getReceipt(hash: Hex): Promise<TransactionReceipt | undefined> {
    let receipt: TransactionReceipt;
    try {
      receipt = await this.client.getTransactionReceipt({ hash });
    } catch (err) {
      if (err instanceof TransactionReceiptNotFoundError) {
        return undefined;
      }
      throw err;
    }
    const isCanonical = await this.isCanonicalBlock({ number: receipt.blockNumber, hash: receipt.blockHash });
    return isCanonical ? receipt : undefined;
  }

  /**
   * Reads caller-selected batches of transaction hashes in order, in parallel within each batch, and returns the first
   * hash with a canonical receipt and its outcome.
   */
  public async findFirstOutcome(
    hashBatches: readonly (readonly Hex[])[],
  ): Promise<{ hash: Hex; outcome: L1AttemptOutcome } | undefined> {
    for (const batch of hashBatches) {
      const receipts = await Promise.all(batch.map(hash => this.getReceipt(hash)));
      const index = receipts.findIndex(receipt => receipt !== undefined);
      if (index !== -1) {
        return { hash: batch[index], outcome: toL1AttemptOutcome(receipts[index]!) };
      }
    }
    return undefined;
  }

  /** Returns the number of the last finalized block, or undefined if it is not known to be part of this chain. */
  public async getFinalizedBlockNumber(): Promise<bigint | undefined> {
    try {
      const { number, hash } = await this.client.getBlock({ blockTag: 'finalized', includeTransactions: false });
      return (await this.isCanonicalBlock({ number, hash })) ? number : undefined;
    } catch (err) {
      this.log.debug(`Could not read the finalized L1 block`, { err });
      return undefined;
    }
  }

  /** Throws if the block is not part of the chain of the RPC. */
  public async assertCanonical(): Promise<void> {
    const hash = await this.readBlockHash(this.block.number);
    if (hash !== this.block.hash) {
      throw new L1ViewError(`L1 block ${this.block.number} is now ${hash} instead of ${this.block.hash}`);
    }
  }

  private async readBlockHash(blockNumber: bigint): Promise<Hex> {
    const { hash } = await this.client.getBlock({ blockNumber, includeTransactions: false });
    return hash;
  }
}
