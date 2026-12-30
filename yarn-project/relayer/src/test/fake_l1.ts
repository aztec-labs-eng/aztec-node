import type { L1BlockRef } from '@aztec-labs/ethereum/l1-attempts';
import type { ViemPublicClient } from '@aztec-labs/ethereum/types';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { hexToBuffer } from '@aztec-labs/foundation/string';
import {
  RELAY_EXECUTOR_ABI,
  RELAY_VAULT_ABI,
  type RelayDeployment,
  computeRelayRequestId,
  deserializeRelayDescriptor,
  relayCoreFromFields,
} from '@aztec-labs/relay-lib';
import {
  type Hex,
  createPublicClient,
  decodeFunctionData,
  encodeAbiParameters,
  encodeErrorResult,
  encodeEventTopics,
  encodeFunctionResult,
  fallback,
  http,
  numberToHex,
  parseAbi,
  parseAbiParameters,
  zeroAddress,
  zeroHash,
} from 'viem';
import { foundry } from 'viem/chains';

import type { RelayL1Contracts } from '../l1-state.js';
import { isSimulationProbe, makeProbeAnswer } from './probe_answer.js';

const SLOT_DURATION = 12n;
const PAYEE = EthAddress.fromNumber(0xbeef).toString();
const PROTOCOL_ABI = parseAbi([
  'function getEthPerFeeAsset() external view returns (uint256)',
  'function hasMessageBeenConsumedAtEpoch(uint256 epoch, uint256 leafId) external view returns (bool)',
  'function getRootData(uint256 epoch, uint256 numCheckpointsInEpoch) external view returns (bytes32)',
]);
const CALLS_ABI = [...PROTOCOL_ABI, ...RELAY_VAULT_ABI, ...RELAY_EXECUTOR_ABI];

/** A transaction that executes a request, or fails to. */
export type FakeTransaction = { hash: Hex; sender: EthAddress; nonce: number; requestId: Fr; reverts?: boolean };

type FakeBlock = L1BlockRef & { timestamp: bigint; transactions: FakeTransaction[]; outboxRoot: Hex };
type Call = { to: Hex; data?: Hex; input?: Hex };

/**
 * An L1 chain with the contracts that a relayer uses, behind an RPC. Runs no code: every call of the executor succeeds,
 * except for those to the targets that a test chooses.
 */
export class FakeL1 {
  public readonly executor = EthAddress.fromNumber(0xe0).toString();
  public readonly contracts: RelayL1Contracts = {
    vault: EthAddress.fromNumber(0xa0),
    rollup: EthAddress.fromNumber(0xb0),
    outbox: EthAddress.fromNumber(0xc0),
  };
  public readonly client: ViemPublicClient;

  /** Transactions to include in the next block. */
  public pending: FakeTransaction[] = [];
  /** Targets that revert, and targets with which the simulation itself fails. */
  public readonly revertingTargets = new Set<string>();
  public readonly failingTargets = new Set<string>();
  public isDown = false;
  /** Whether it has `eth_simulateV1`. */
  public canSimulate = true;
  public finalizedNumber = 0n;
  /** What the vault takes from tips, in hundredths of a percent. */
  public tipFeeBps = 0;
  /** Root of the Outbox for any number of checkpoints, from the next block on. */
  public outboxRoot: Hex = zeroHash;

  /** Runs in the middle of each simulation. */
  public onSimulate: (() => Promise<void>) | undefined;

  /** Requests to the RPC, and the targets of those that were simulations. */
  public requestCount = 0;
  public readonly simulatedTargets: string[] = [];

  private blocks: FakeBlock[] = [];
  private hashCount = 0;

  constructor(
    private readonly deployment: RelayDeployment,
    startTimestamp: bigint,
  ) {
    const fetchFn = async (_url: unknown, init?: RequestInit) => {
      const { id, ...request } = await new Response(init?.body).json();
      return Response.json({ jsonrpc: '2.0', id, result: (await this.handle(request)) ?? null });
    };
    this.client = createPublicClient({
      chain: foundry,
      transport: fallback([http('http://fake-l1', { fetchFn, retryCount: 0 })], { retryCount: 0 }),
      cacheTime: 0,
    });
    this.blocks.push(this.makeBlock(0n, startTimestamp));
  }

  public get head(): FakeBlock {
    return this.blocks.at(-1)!;
  }

  /** Mines a block with the pending transactions. */
  public mine(): void {
    this.blocks.push(
      this.makeBlock(this.head.number + 1n, this.head.timestamp + SLOT_DURATION, this.pending.splice(0)),
    );
  }

  /** Removes the last blocks. */
  public reorg(depth: number): void {
    this.blocks.splice(-depth);
  }

  public finalize(): void {
    this.finalizedNumber = this.head.number;
  }

  /** Returns the transactions that were mined for a request. */
  public getTransactions(requestId: Fr): FakeTransaction[] {
    return this.blocks.flatMap(({ transactions }) => transactions).filter(tx => tx.requestId.equals(requestId));
  }

  private makeBlock(number: bigint, timestamp: bigint, transactions: FakeTransaction[] = []): FakeBlock {
    const hash = numberToHex(0xb10c0000 + ++this.hashCount, { size: 32 });
    return { number, hash, timestamp, transactions, outboxRoot: this.outboxRoot };
  }

  private async handle({ method, params }: { method: string; params?: any }): Promise<unknown> {
    this.requestCount++;
    await Promise.resolve();
    if (this.isDown) {
      throw new Error('L1 is down');
    }
    switch (method) {
      case 'eth_getBlockByNumber':
      case 'eth_getBlockByHash':
        return this.formatBlock(this.getBlock(params[0]));
      case 'eth_getTransactionCount':
        return numberToHex(this.getChain(params[1]).filter(tx => tx.sender.toString() === params[0]).length);
      case 'eth_getTransactionReceipt':
        return this.getReceipt(params[0]);
      case 'eth_getBalance':
        return numberToHex(10n ** 20n);
      case 'eth_call':
        return this.call(params[0], this.getChain(params[1]), this.getBlock(params[1]));
      case 'eth_simulateV1':
        if (!this.canSimulate) {
          throw new Error('No simulations');
        }
        return [await this.simulate(params[0].blockStateCalls[0], this.getBlock(params[1]))];
      default:
        throw new Error(`Unexpected method ${method}`);
    }
  }

  private getBlock(id: string | { blockHash: Hex }): FakeBlock {
    const block =
      id === 'latest'
        ? this.head
        : this.blocks.find(({ number, hash }) =>
            typeof id === 'object'
              ? hash === id.blockHash
              : id === 'finalized'
                ? number === this.finalizedNumber
                : numberToHex(number) === id || hash === id,
          );
    if (!block) {
      throw new Error('Block not found');
    }
    return block;
  }

  /** Returns the transactions up to a block. */
  private getChain(id: string | { blockHash: Hex }): FakeTransaction[] {
    const { number } = this.getBlock(id);
    return this.blocks.filter(block => block.number <= number).flatMap(({ transactions }) => transactions);
  }

  private formatBlock({ number, hash, timestamp }: FakeBlock) {
    return {
      number: numberToHex(number),
      hash,
      parentHash: zeroHash,
      timestamp: numberToHex(timestamp),
      baseFeePerGas: numberToHex(10n ** 9n),
      gasUsed: numberToHex(30_000_000),
      gasLimit: numberToHex(60_000_000),
      transactions: [],
    };
  }

  private getReceipt(hash: Hex) {
    const block = this.blocks.find(({ transactions }) => transactions.some(tx => tx.hash === hash));
    const tx = block?.transactions.find(tx => tx.hash === hash);
    return (
      block &&
      tx && {
        transactionHash: hash,
        blockNumber: numberToHex(block.number),
        blockHash: block.hash,
        status: tx.reverts ? '0x0' : '0x1',
        gasUsed: '0x1',
        effectiveGasPrice: '0x1',
        cumulativeGasUsed: '0x1',
        transactionIndex: '0x0',
        logs: [],
        type: '0x2',
      }
    );
  }

  private call({ data, input }: Call, transactions: FakeTransaction[], block: FakeBlock): Hex {
    const { functionName, args } = decodeFunctionData({ abi: CALLS_ABI, data: (data ?? input)! });
    switch (functionName) {
      case 'getEthPerFeeAsset':
        return encodeFunctionResult({ abi: PROTOCOL_ABI, functionName, result: 10n ** 7n });
      case 'hasMessageBeenConsumedAtEpoch':
        return encodeFunctionResult({ abi: PROTOCOL_ABI, functionName, result: false });
      case 'getRootData':
        return encodeFunctionResult({ abi: PROTOCOL_ABI, functionName, result: block.outboxRoot });
      case 'getExecutionAuthority':
        return encodeFunctionResult({ abi: RELAY_VAULT_ABI, functionName, result: this.executor });
      case 'getFeePolicy':
        return encodeFunctionResult({ abi: RELAY_VAULT_ABI, functionName, result: [0, this.tipFeeBps, zeroAddress] });
      case 'getReceipt': {
        const wasExecuted = transactions.some(tx => !tx.reverts && tx.requestId.toString() === args[0]);
        const result = [wasExecuted ? PAYEE : zeroAddress, 0n] as const;
        return encodeFunctionResult({ abi: RELAY_EXECUTOR_ABI, functionName, result });
      }
      default:
        throw new Error(`Unexpected call to ${functionName}`);
    }
  }

  private async simulate({ blockOverrides, calls }: { blockOverrides: any; calls: Call[] }, parent: FakeBlock) {
    const block = {
      ...this.formatBlock(parent),
      number: numberToHex(parent.number + 1n),
      parentHash: parent.hash,
      timestamp: blockOverrides.time,
      baseFeePerGas: blockOverrides.baseFeePerGas,
    };
    if (isSimulationProbe(calls[0])) {
      return { ...block, calls: [makeProbeAnswer()] };
    }
    await this.onSimulate?.();
    const { args } = decodeFunctionData({ abi: RELAY_EXECUTOR_ABI, data: (calls[0].data ?? calls[0].input)! });
    if (args?.length !== 2 || typeof args[0] === 'string') {
      throw new Error('Not an execution');
    }
    const { request, descriptor } = args[0];
    const { app, salt, payloadHash, a, b } = request;
    const core = relayCoreFromFields([app, salt, payloadHash, numberToHex(a), numberToHex(b)].map(Fr.fromHexString));
    const target = deserializeRelayDescriptor(hexToBuffer(descriptor).subarray(2)).target.toString();
    this.simulatedTargets.push(target);
    if (this.failingTargets.has(target)) {
      throw new Error('The simulation failed');
    }
    const requestId = computeRelayRequestId(core, this.deployment).toString();
    const reverts = this.revertingTargets.has(target);
    const log = {
      address: this.executor,
      topics: encodeEventTopics({
        abi: RELAY_EXECUTOR_ABI,
        eventName: 'CallExecuted',
        args: { requestId, app, payee: args[1] },
      }),
      data: encodeAbiParameters(parseAbiParameters('address, uint32, uint96'), [zeroAddress, 100_000, 1000n]),
    };
    return {
      ...block,
      calls: [
        {
          status: reverts ? '0x0' : '0x1',
          gasUsed: numberToHex(100_000),
          returnData: reverts
            ? encodeErrorResult({ abi: RELAY_EXECUTOR_ABI, errorName: 'TargetCallFailed', args: ['0x'] })
            : '0x',
          logs: reverts ? [] : [log],
        },
      ],
    };
  }
}
