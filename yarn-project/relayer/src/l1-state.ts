import { OutboxContract, RollupContract } from '@aztec-labs/ethereum/contracts';
import { isInsufficientFundsRpcError } from '@aztec-labs/ethereum/l1-tx-utils';
import type { ViemPublicClient } from '@aztec-labs/ethereum/types';
import type { EpochNumber } from '@aztec-labs/foundation/branded-types';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { getErrorCause } from '@aztec-labs/foundation/types';
import { RELAY_EXECUTOR_ABI, RELAY_VAULT_ABI } from '@aztec-labs/relay-lib';
import { type Block, type Hex, type Log, MethodNotFoundRpcError, MethodNotSupportedRpcError, zeroAddress } from 'viem';

import { RelayRejectedError } from './rejection.js';

/** The L1 contracts that a relayer reads. */
export type RelayL1Contracts = { vault: EthAddress; rollup: EthAddress; outbox: EthAddress };

/** An L1 block that is known by its hash, so that a reorg cannot replace it. */
export type L1BlockId = { number: bigint; hash: Hex };

/** The first L1 block that can include a transaction that is sent now. */
export type NextL1Block = {
  number: bigint;
  /** In seconds. Later if slots are missed. */
  timestamp: bigint;
  /** In wei. */
  baseFee: bigint;
};

/** A root of the Outbox, which covers the first checkpoints of an epoch. */
export type OutboxRoot = { epoch: EpochNumber; numCheckpointsInEpoch: number; root: Fr };

/** What a transaction pays per gas, in wei. */
export type L1Fees = { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint };

/** All that a transaction of the relayer does. It never sends ETH. */
export type RelayTransaction = Readonly<L1Fees & { sender: Hex; to: Hex; data: Hex; gasLimit: bigint }>;

/** What a simulated transaction did. */
export type SimulatedTransaction = {
  status: 'success' | 'failure';
  gasUsed: bigint;
  /** What it returned, or its revert data. */
  data: Hex;
  /** Includes those of contracts that strangers chose, so there can be tens of thousands. Do not keep them. */
  logs: Log[];
};

/**
 * The state that a block of the L1 chain left, on which calls are assembled and simulated. Its values are from that
 * block even after a reorg removes it, or the read fails. Remembers what several requests can share, so use one for all
 * the requests of a block and then drop it.
 */
export class CanonicalL1State {
  public readonly type = 'canonical';
  private readonly executors = new Map<number, Promise<Hex | undefined>>();
  private readonly roots = new Map<string, Promise<Fr>>();
  private readonly balances = new Map<Hex, Promise<bigint>>();
  private readonly tipFees = new Map<bigint, Promise<number>>();

  private constructor(
    private readonly client: ViemPublicClient,
    private readonly contracts: RelayL1Contracts,
    public readonly block: Readonly<L1BlockId>,
    public readonly nextBlock: Readonly<NextL1Block>,
    /** Price of the fee asset in ETH that executors use, with 12 decimals. */
    public readonly ethPerFeeAsset: bigint,
  ) {}

  /** Takes the state of the latest L1 block. */
  public static async latest(
    client: ViemPublicClient,
    contracts: RelayL1Contracts,
    ethereumSlotDuration: number,
  ): Promise<CanonicalL1State> {
    const block = await client.getBlock({ blockTag: 'latest', includeTransactions: false });
    const { number, hash, timestamp } = block;
    const nextBlock = {
      number: number + 1n,
      timestamp: timestamp + BigInt(ethereumSlotDuration),
      baseFee: computeNextBaseFee(block),
    };
    const rollup = new RollupContract(client, contracts.rollup.toString());
    const ethPerFeeAsset = await rollup.getEthPerFeeAsset({ blockHash: hash });
    if (ethPerFeeAsset === 0n) {
      throw new Error('The rollup has no price for the fee asset');
    }
    return new CanonicalL1State(
      client,
      contracts,
      Object.freeze({ number, hash }),
      Object.freeze(nextBlock),
      ethPerFeeAsset,
    );
  }

  /** Returns the executor that the vault accepts for an authority ID, or undefined if there is none. */
  public getExecutor(authorityId: number): Promise<Hex | undefined> {
    return remember(this.executors, authorityId, async () => {
      const executor = await this.client.readContract({
        address: this.contracts.vault.toString(),
        abi: RELAY_VAULT_ABI,
        functionName: 'getExecutionAuthority',
        args: [authorityId],
        blockHash: this.block.hash,
      });
      return executor === zeroAddress ? undefined : executor;
    });
  }

  /** Returns whether an executor has executed a request, and whether that can no longer be undone. */
  public async getExecution(executor: Hex, requestId: Fr): Promise<'none' | 'reversible' | 'final'> {
    if ((await this.getGasPayment(executor, requestId)) === undefined) {
      return 'none';
    }
    // Reading the final block also fails if the executor was not deployed yet.
    const payment = await this.readGasPayment(executor, requestId, { blockTag: 'finalized' }).catch(() => undefined);
    return payment === undefined ? 'reversible' : 'final';
  }

  /** Returns the AZTEC that an executor charged for the gas of a request, or undefined if it has not executed it. */
  public getGasPayment(executor: Hex, requestId: Fr): Promise<bigint | undefined> {
    return this.readGasPayment(executor, requestId, { blockHash: this.block.hash });
  }

  /** Returns what the vault takes from a tip with the given deadline, in hundredths of a percent. */
  public getTipFeeBps(deadline: bigint): Promise<number> {
    return remember(this.tipFees, deadline, async () => {
      const [, bps] = await this.client.readContract({
        address: this.contracts.vault.toString(),
        abi: RELAY_VAULT_ABI,
        functionName: 'getFeePolicy',
        args: [Number(deadline)],
        blockHash: this.block.hash,
      });
      return bps;
    });
  }

  /** Returns the root of the Outbox for the first checkpoints of an epoch, or zero if there is none. */
  public getOutboxRoot(epoch: EpochNumber, numCheckpointsInEpoch: number): Promise<Fr> {
    return remember(this.roots, `${epoch}:${numCheckpointsInEpoch}`, async () => {
      const outbox = new OutboxContract(this.client, this.contracts.outbox);
      return Fr.fromString(await outbox.getRootData(epoch, numCheckpointsInEpoch, { blockHash: this.block.hash }));
    });
  }

  /** Returns the ETH of an account, in wei. */
  public getBalance(address: Hex): Promise<bigint> {
    return remember(this.balances, address, () => this.client.getBalance({ address, blockHash: this.block.hash }));
  }

  /** Returns whether the block of this state is still the last one. */
  public async isLatest(): Promise<boolean> {
    const { hash } = await this.client.getBlock({ blockTag: 'latest', includeTransactions: false });
    return hash === this.block.hash;
  }

  /**
   * Runs a transaction in the next block, on top of this state.
   * @throws RelayRejectedError if L1 cannot run it, or ran it in another block.
   */
  public async simulate({ sender, gasLimit, ...tx }: RelayTransaction): Promise<SimulatedTransaction> {
    const { timestamp, baseFee } = this.nextBlock;
    const [block] = await this.client
      .simulateBlocks({
        blockNumber: this.block.number,
        // Validation would also check the nonce, which is not known until the transaction is signed.
        validation: false,
        blocks: [
          {
            blockOverrides: { time: timestamp, baseFeePerGas: baseFee },
            calls: [{ ...tx, account: sender, gas: gasLimit }],
          },
        ],
      })
      .catch(err => {
        throw toSimulationError(err);
      });

    // The request can only name the block by its number, and a reorg can put another one there.
    if (block.parentHash !== this.block.hash) {
      throw new RelayRejectedError('stale', 'new-state', `L1 block ${this.block.number} was replaced`);
    }
    if (block.timestamp !== timestamp || block.baseFeePerGas !== baseFee) {
      throw new RelayRejectedError(
        'simulation-unsupported',
        'after-error',
        'The L1 RPC ignores the time or the base fee of simulated blocks',
      );
    }
    const [{ status, gasUsed, data, logs = [] }] = block.calls;
    return { status, gasUsed, data, logs };
  }

  private async readGasPayment(
    executor: Hex,
    requestId: Fr,
    block: { blockHash: Hex } | { blockTag: 'finalized' },
  ): Promise<bigint | undefined> {
    const [payee, gasPayment] = await this.client.readContract({
      address: executor,
      abi: RELAY_EXECUTOR_ABI,
      functionName: 'getReceipt',
      args: [requestId.toString()],
      ...block,
    });
    return payee === zeroAddress ? undefined : gasPayment;
  }
}

/** Computes the base fee of the block that follows another one, by the rules of EIP-1559. */
export function computeNextBaseFee(block: Pick<Block, 'baseFeePerGas' | 'gasUsed' | 'gasLimit'>): bigint {
  const { baseFeePerGas: baseFee, gasUsed, gasLimit } = block;
  if (baseFee === null) {
    throw new Error('The L1 block has no base fee');
  }
  const gasTarget = gasLimit / 2n;
  if (gasUsed > gasTarget) {
    const increase = (baseFee * (gasUsed - gasTarget)) / gasTarget / 8n;
    return baseFee + (increase || 1n);
  }
  return baseFee - (baseFee * (gasTarget - gasUsed)) / gasTarget / 8n;
}

function toSimulationError(err: unknown): unknown {
  if (getErrorCause(err, MethodNotFoundRpcError) || getErrorCause(err, MethodNotSupportedRpcError)) {
    return new RelayRejectedError('simulation-unsupported', 'after-error', 'The L1 RPC does not have eth_simulateV1');
  }
  if (isInsufficientFundsRpcError(err)) {
    return new RelayRejectedError('insufficient-funds', 'new-state', 'The sender cannot pay for the transaction');
  }
  return err;
}

/** Shares a read between its callers. One that fails is not kept. */
function remember<K, V>(cache: Map<K, Promise<V>>, key: K, read: () => Promise<V>): Promise<V> {
  const cached = cache.get(key);
  if (cached) {
    return cached;
  }
  const value = read().catch(err => {
    cache.delete(key);
    throw err;
  });
  cache.set(key, value);
  return value;
}
