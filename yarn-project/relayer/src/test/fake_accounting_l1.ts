import type { ViemPublicClient } from '@aztec-labs/ethereum/types';
import { times } from '@aztec-labs/foundation/collection';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { RELAY_VAULT_ABI } from '@aztec-labs/relay-lib';
import {
  type AbiEvent,
  type Hex,
  createPublicClient,
  encodeAbiParameters,
  encodeEventTopics,
  fallback,
  getAbiItem,
  http,
  numberToHex,
  zeroAddress,
  zeroHash,
} from 'viem';
import { foundry } from 'viem/chains';

const ZERO_BLOOM = numberToHex(0, { size: 256 });

type FakeLog = { address: Hex; topics: Hex[]; data: Hex };

type FakeReceipt = { hash: Hex; sender: EthAddress; nonce: number; isReverted?: boolean; cost: bigint };

/** What a block of a {@link FakeAccountingL1} has. */
export type FakeBlockContent = { logs?: FakeLog[]; transactions?: FakeReceipt[]; ethPerFeeAsset?: bigint };

type FakeBlock = Required<FakeBlockContent> & { number: number; hash: Hex; timestamp: number };

/** The final blocks of an L1, behind an RPC that only has what is needed to know what somebody earned and paid. */
export class FakeAccountingL1 {
  public readonly client: ViemPublicClient;
  /** Whether the RPC does not answer. */
  public isDown = false;
  /** Transactions whose receipts the RPC does not have. */
  public readonly forgottenReceipts = new Set<Hex>();
  /** Transactions whose receipts, and blocks whose events, the RPC takes from another chain. */
  public readonly orphans = new Set<Hex>();
  /** First block with state in the RPC. */
  public firstBlockWithState = 0;
  /** How many of the last final blocks the RPC does not know to be final. */
  public finalityLag = 0;
  /** Most blocks whose events the RPC returns at once. */
  public maxBlocksPerQuery = Infinity;
  /** How many times the RPC returns each event. */
  public copiesOfEvents = 1;

  private readonly blocks: FakeBlock[] = [];
  private hashCount = 0;

  constructor(
    private readonly vault: EthAddress,
    startTimestamp: number,
  ) {
    const fetchFn = async (_url: unknown, init?: RequestInit) => {
      if (this.isDown) {
        return new Response('Service unavailable', { status: 503 });
      }
      const { id, method, params } = await new Response(init?.body).json();
      try {
        return Response.json({ jsonrpc: '2.0', id, result: this.handle(method, params) ?? null });
      } catch (err) {
        return Response.json({ jsonrpc: '2.0', id, error: { code: -32000, message: String(err) } });
      }
    };
    this.client = createPublicClient({
      chain: foundry,
      transport: fallback([http('http://fake-l1', { fetchFn, retryCount: 0 })], { retryCount: 0 }),
      cacheTime: 0,
    });
    this.addBlock(startTimestamp, {});
  }

  public get last(): FakeBlock {
    return this.blocks.at(-1)!;
  }

  /** Adds a final block some seconds after the last one. The price is that of the last one if it is not given. */
  public mine(seconds: number, content: FakeBlockContent = {}): FakeBlock {
    return this.addBlock(this.last.timestamp + seconds, { ethPerFeeAsset: this.last.ethPerFeeAsset, ...content });
  }

  /** Removes the blocks from one on, although they were final. */
  public removeFrom(number: number): void {
    this.blocks.splice(number);
  }

  public makeSettled(payee: EthAddress, gasPayment: bigint, netRelayTip: bigint): FakeLog {
    return this.makeLog('RequestSettled', { requestId: zeroHash, app: zeroHash, payee: payee.toString() }, [
      gasPayment,
      netRelayTip,
      5n,
    ]);
  }

  public makeTipAccrued(prover: EthAddress, netTip: bigint): FakeLog {
    return this.makeLog('LatencyTipAccrued', { requestId: zeroHash, prover: prover.toString() }, [netTip]);
  }

  public makeCollected(beneficiary: EthAddress, amount: bigint): FakeLog {
    return this.makeLog('Collected', { beneficiary: beneficiary.toString() }, [amount]);
  }

  private makeLog(
    eventName: 'RequestSettled' | 'LatencyTipAccrued' | 'Collected',
    args: Record<string, Hex>,
    values: bigint[],
  ): FakeLog {
    const event: AbiEvent = getAbiItem({ abi: RELAY_VAULT_ABI, name: eventName });
    const topics = encodeEventTopics({ abi: [event], eventName, args }) as Hex[];
    const data = encodeAbiParameters(
      event.inputs.filter(({ indexed }) => !indexed),
      values,
    );
    return { address: this.vault.toString(), topics, data };
  }

  private addBlock(
    timestamp: number,
    { logs = [], transactions = [], ethPerFeeAsset = 10n ** 9n }: FakeBlockContent,
  ): FakeBlock {
    const hash = numberToHex(++this.hashCount, { size: 32 });
    const block = { number: this.blocks.length, hash, timestamp, logs, transactions, ethPerFeeAsset };
    this.blocks.push(block);
    return block;
  }

  private handle(method: string, params: any[]): unknown {
    switch (method) {
      case 'eth_getBlockByNumber':
        return this.formatBlock(
          params[0] === 'finalized' ? this.blocks.at(-1 - this.finalityLag)! : this.blocks[Number(params[0])],
        );
      case 'eth_getTransactionCount':
        return numberToHex(this.countTransactions(params[0], this.getBlockWithState(Number(params[1])).number));
      case 'eth_getTransactionReceipt':
        return this.formatReceipt(params[0]);
      case 'eth_getLogs':
        return this.getLogs(params[0]);
      case 'eth_call': {
        const { blockHash } = params[1];
        const { number } = this.blocks.find(({ hash }) => hash === blockHash)!;
        return numberToHex(this.getBlockWithState(number).ethPerFeeAsset, { size: 32 });
      }
      default:
        throw new Error(`Unexpected request ${method}`);
    }
  }

  private getBlockWithState(number: number): FakeBlock {
    if (number < this.firstBlockWithState) {
      throw new Error('missing trie node');
    }
    return this.blocks[number];
  }

  private countTransactions(account: Hex, until: number): number {
    const nonces = this.blocks
      .slice(0, until + 1)
      .flatMap(({ transactions }) => transactions)
      .filter(({ sender }) => sender.toString() === account.toLowerCase())
      .map(({ nonce }) => nonce);
    return Math.max(-1, ...nonces) + 1;
  }

  private formatBlock({ number, hash, timestamp }: FakeBlock) {
    return { number: numberToHex(number), hash, timestamp: numberToHex(timestamp), transactions: [] };
  }

  private formatReceipt(hash: Hex) {
    const block = this.blocks.find(({ transactions }) => transactions.some(tx => tx.hash === hash));
    if (!block || this.forgottenReceipts.has(hash)) {
      return undefined;
    }
    const { sender, isReverted, cost } = block.transactions.find(tx => tx.hash === hash)!;
    return {
      transactionHash: hash,
      transactionIndex: '0x0',
      blockHash: this.orphans.has(hash) ? numberToHex(0xdead, { size: 32 }) : block.hash,
      blockNumber: numberToHex(block.number),
      from: sender.toString(),
      to: zeroAddress,
      contractAddress: null,
      status: isReverted ? '0x0' : '0x1',
      gasUsed: numberToHex(cost),
      cumulativeGasUsed: numberToHex(cost),
      effectiveGasPrice: '0x1',
      logs: [],
      logsBloom: ZERO_BLOOM,
      type: '0x2',
    };
  }

  private getLogs({ address, topics, fromBlock, toBlock }: Record<string, any>) {
    const matches = (topic: Hex, wanted: Hex | Hex[] | null | undefined) =>
      !wanted || [wanted].flat().some(value => value.toLowerCase() === topic.toLowerCase());
    if (Number(toBlock) - Number(fromBlock) >= this.maxBlocksPerQuery) {
      throw new Error('query exceeds max block range');
    }
    const found = this.blocks.slice(Number(fromBlock), Number(toBlock) + 1).flatMap(({ number, hash, logs }) =>
      logs
        .map((log, i) => ({
          ...log,
          blockNumber: numberToHex(number),
          blockHash: this.orphans.has(hash) ? numberToHex(0xdead, { size: 32 }) : hash,
          transactionHash: zeroHash,
          transactionIndex: '0x0',
          logIndex: numberToHex(i),
          removed: false,
        }))
        .filter(
          log => log.address === address.toLowerCase() && log.topics.every((topic, i) => matches(topic, topics[i])),
        ),
    );
    return times(this.copiesOfEvents, () => found).flat();
  }
}
