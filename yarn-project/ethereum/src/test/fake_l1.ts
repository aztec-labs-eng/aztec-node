import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { jsonStringify } from '@aztec-labs/foundation/json-rpc';
import { type Hex, createPublicClient, custom, numberToHex } from 'viem';
import { foundry } from 'viem/chains';

import type { L1AttemptClient, L1BlockRef } from '../l1_attempts/canonical_view.js';

/** A mined transaction. Succeeds and costs 1 wei unless it says otherwise. */
export type FakeTransaction = {
  sender: EthAddress;
  nonce: number;
  hash: Hex;
  status?: 'success' | 'reverted';
  cost?: bigint;
};
type FakeBlock = L1BlockRef & { counts: Map<string, number>; transactions: FakeTransaction[] };

/** An L1 chain that answers the JSON-RPC requests of the journals of attempts and bundles. */
export class FakeL1 {
  public readonly client: L1AttemptClient = createPublicClient({
    chain: foundry,
    transport: custom({ request: ({ method, params }) => this.respond(method, params) }, { retryCount: 0 }),
  });
  public supportsBlockHash = true;
  /** Transactions whose receipts are not served. */
  public readonly hiddenReceipts = new Set<Hex>();
  /** Receipts are served once this resolves. */
  public receiptGate: Promise<void> | undefined;
  /** Runs once, before the next receipt is read. */
  public onReceiptRead: (() => void) | undefined;

  /** Blocks that are not served by number. */
  public readonly missingBlocks = new Set<bigint>();
  /** Hashes of blocks whose state is not served. */
  public readonly prunedStates = new Set<Hex>();
  /** Answers the reads of transaction counts. */
  public transactionCountNode: FakeL1 | undefined;

  /** Methods of the requests that it got, in order. */
  public readonly requests: string[] = [];

  private blocks: FakeBlock[] = [];
  private finalizedHash: Hex | undefined;
  private blockCount = 0;
  private finalized = 0n;

  constructor(private readonly seed = 0xb10c0000) {
    this.mine();
  }

  public get head(): L1BlockRef {
    const { number, hash } = this.blocks.at(-1)!;
    return { number, hash };
  }

  public setTransactionCount(sender: EthAddress, count: number): void {
    this.blocks.at(-1)!.counts.set(sender.toString(), count);
  }

  public getTransactionCountAt(sender: EthAddress, block = this.blocks.at(-1)!): number {
    return block.counts.get(sender.toString()) ?? 0;
  }

  public mine(...transactions: FakeTransaction[]): void {
    const counts = new Map(this.blocks.at(-1)?.counts);
    transactions.forEach(({ sender, nonce }) => counts.set(sender.toString(), nonce + 1));
    const number = BigInt(this.blocks.length);
    this.blocks.push({ number, hash: numberToHex(this.seed + ++this.blockCount, { size: 32 }), counts, transactions });
  }

  /** Drops the blocks after the given one. */
  public reorgTo(blockNumber: bigint): void {
    this.blocks = this.blocks.slice(0, Number(blockNumber) + 1);
  }

  public finalize(hash = this.head.hash): void {
    this.finalized = this.head.number;
    this.finalizedHash = hash;
  }

  private async respond(method: string, params: unknown[]): Promise<unknown> {
    this.requests.push(method);
    const [param, blockParam] = params;
    if (method === 'eth_getBlockByNumber') {
      if (param === 'finalized') {
        const hash = this.finalizedHash ?? this.blocks[0].hash;
        return { number: numberToHex(this.finalized), hash, transactions: [] };
      }
      const block = this.blocks[Number(param)];
      return block && !this.missingBlocks.has(block.number)
        ? { number: numberToHex(block.number), hash: block.hash, transactions: [] }
        : null;
    } else if (method === 'eth_getTransactionCount') {
      const node = this.transactionCountNode ?? this;
      return numberToHex(node.getTransactionCountAt(EthAddress.fromString(String(param)), node.findBlock(blockParam)));
    } else if (method === 'eth_getTransactionReceipt') {
      await this.receiptGate;
      this.onReceiptRead?.();
      this.onReceiptRead = undefined;
      return this.getReceipt(String(param));
    }
    throw new Error(`Method ${method} not found`);
  }

  private findBlock(param: unknown): FakeBlock {
    if (typeof param === 'string') {
      return this.blocks[Number(param)];
    }
    if (!this.supportsBlockHash) {
      throw Object.assign(new Error('invalid argument 1: cannot unmarshal object'), { code: -32602 });
    }
    const block = this.blocks.find(({ hash }) => jsonStringify(param) === jsonStringify(pinTo(hash)));
    if (!block) {
      throw new Error('header for hash not found');
    }
    if (this.prunedStates.has(block.hash)) {
      throw new Error('missing trie node');
    }
    return block;
  }

  private getReceipt(transactionHash: string) {
    const block = this.blocks.find(({ transactions }) => transactions.some(({ hash }) => hash === transactionHash));
    const transaction = block?.transactions.find(({ hash }) => hash === transactionHash);
    if (!block || !transaction || this.hiddenReceipts.has(transaction.hash)) {
      return null;
    }
    return {
      transactionHash,
      blockNumber: numberToHex(block.number),
      blockHash: block.hash,
      status: transaction.status === 'reverted' ? '0x0' : '0x1',
      gasUsed: '0x1',
      effectiveGasPrice: numberToHex(transaction.cost ?? 1n),
      logs: [],
    };
  }
}

/** The parameter that reads the state at a block, and fails if it is not canonical. */
export const pinTo = (blockHash: Hex) => ({ blockHash, requireCanonical: true });
