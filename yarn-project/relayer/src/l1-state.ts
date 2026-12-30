import { isTransientL1RpcError } from '@aztec-labs/ethereum/client';
import { OutboxContract, RollupContract } from '@aztec-labs/ethereum/contracts';
import { isInsufficientFundsRpcError } from '@aztec-labs/ethereum/l1-tx-utils';
import type { BundleTarget, PlannedProposal } from '@aztec-labs/ethereum/private-bundles';
import type { ViemPublicClient } from '@aztec-labs/ethereum/types';
import { maxBigint } from '@aztec-labs/foundation/bigint';
import { CheckpointNumber, EpochNumber } from '@aztec-labs/foundation/branded-types';
import { unique } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { getErrorCause } from '@aztec-labs/foundation/types';
import { isAtomicExecutorCode } from '@aztec-labs/relay-deployment';
import {
  type AtomicExecutionEvents,
  type CanonicalEventMatch,
  type CanonicalSettlementEvent,
  type OutboxWitness,
  RELAY_EXECUTOR_ABI,
  RELAY_EXECUTOR_METADATA_ABI,
  RELAY_VAULT_ABI,
  decodeAtomicExecution,
  decodeCanonicalSettlement,
} from '@aztec-labs/relay-lib';
import { readInRanges } from '@aztec-labs/relay-lib/client';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import {
  type Block,
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
  type Hex,
  type Log,
  MethodNotFoundRpcError,
  MethodNotSupportedRpcError,
  RpcRequestError,
  type StateOverride,
  TransactionReceiptNotFoundError,
  erc20Abi,
  isAddressEqual,
  isHex,
  numberToHex,
  zeroAddress,
} from 'viem';

import { CallParticipants } from './call-participants.js';
import { RelayRejectedError } from './rejection.js';
import { SIMULATION_PROBE } from './simulation-probe.js';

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

/** A call that is only simulated, so nobody has to pay for it. */
export type SimulatedCall = Readonly<{ to: Hex; data: Hex; gasLimit: bigint }>;

type SimulatedBlockCall = {
  to: Hex;
  data?: Hex;
  gas: bigint;
  account?: Hex;
  value?: bigint;
  blobVersionedHashes?: Hex[];
} & Partial<L1Fees>;

/** Gas of the transfer of ETH that a simulation with `traceTransfers` adds, whatever the rules of the L1 fork say. */
export const ETH_TRANSFER_GAS = 100_000n;

/** What a simulated transaction did. */
export type SimulatedTransaction = {
  status: 'success' | 'failure';
  gasUsed: bigint;
  /** What it returned, or its revert data. */
  data: Hex;
  /** Includes those of contracts that strangers chose, so there can be tens of thousands. Do not keep them. */
  logs: Log[];
};

/** Who executed a request, and what it charges for its gas, in AZTEC base units. */
export type ExecutionReceipt = { payee: EthAddress; gasPayment: bigint };

/** What a call that only reads returned, or its revert data. */
export type CallResult = Pick<SimulatedTransaction, 'status' | 'data'>;

/**
 * Returns the price of the fee asset in ETH for what goes in a bundle, with 12 decimals. A checkpoint proposal changes it
 * at once, and it goes first.
 * @param feeAssetPriceModifier - What the proposal changes it by, or undefined if the bundle has none.
 */
export function getPriceBehindProposal(ethPerFeeAsset: bigint, feeAssetPriceModifier: bigint | undefined): bigint {
  return feeAssetPriceModifier === undefined
    ? ethPerFeeAsset
    : RollupContract.computeChildEthPerFeeAsset(ethPerFeeAsset, feeAssetPriceModifier);
}

/**
 * The state that a block of the L1 chain left, on which calls are assembled and simulated. Its values are from that
 * block even after a reorg removes it, or the read fails. Remembers what several requests can share, so use one for all
 * the requests of a block and then drop it.
 */
export class CanonicalL1State {
  public readonly type = 'canonical';

  private constructor(
    private readonly client: ViemPublicClient,
    private readonly contracts: RelayL1Contracts,
    public readonly block: Readonly<L1BlockId>,
    /** The block that transactions are assembled and simulated for. */
    public readonly nextBlock: Readonly<NextL1Block>,
    /** Price of the fee asset in ETH that executors use, with 12 decimals. */
    public readonly ethPerFeeAsset: bigint,
    /** Of the block of this state. That of the next one is almost the same. */
    public readonly blockGasLimit: bigint,
    private readonly cache = createCache(),
  ) {}

  /** Takes the state of the latest L1 block. */
  public static latest(
    client: ViemPublicClient,
    contracts: RelayL1Contracts,
    ethereumSlotDuration: number,
  ): Promise<CanonicalL1State> {
    return CanonicalL1State.at('latest', client, contracts, ethereumSlotDuration);
  }

  /** Takes the state of the last final L1 block, which no reorg can undo. */
  public static finalized(
    client: ViemPublicClient,
    contracts: RelayL1Contracts,
    ethereumSlotDuration: number,
  ): Promise<CanonicalL1State> {
    return CanonicalL1State.at('finalized', client, contracts, ethereumSlotDuration);
  }

  private static async at(
    blockTag: 'latest' | 'finalized',
    client: ViemPublicClient,
    contracts: RelayL1Contracts,
    ethereumSlotDuration: number,
  ): Promise<CanonicalL1State> {
    const block = await client.getBlock({ blockTag, includeTransactions: false });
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
      block.gasLimit,
    );
  }

  /**
   * Returns this same state, with what was read of it, for the block of a bundle, which can be later than the next slot if
   * L1 missed some.
   * @param feeAssetPriceModifier - What the checkpoint proposal in front changes the price of the fee asset by, in
   *   hundredths of a percent. Unset if the bundle has none.
   * @throws RelayRejectedError if the block of this state is not the parent of that one.
   */
  public forTarget({ number, timestamp, parent }: BundleTarget, feeAssetPriceModifier?: bigint): CanonicalL1State {
    const { block, nextBlock } = this;
    if (block.number !== parent.number || block.hash !== parent.hash || number !== nextBlock.number) {
      throw new RelayRejectedError(
        'stale',
        'new-state',
        `L1 block ${number} cannot follow block ${block.number} with hash ${block.hash}`,
      );
    }
    return new CanonicalL1State(
      this.client,
      this.contracts,
      block,
      Object.freeze({ ...nextBlock, timestamp: maxBigint(timestamp, nextBlock.timestamp) }),
      getPriceBehindProposal(this.ethPerFeeAsset, feeAssetPriceModifier),
      this.blockGasLimit,
      this.cache,
    );
  }

  /** The pinned relay vault address. */
  public get vault(): EthAddress {
    return this.contracts.vault;
  }

  /** The pinned rollup address. */
  public get rollup(): EthAddress {
    return this.contracts.rollup;
  }

  /** The pinned outbox address. */
  public get outbox(): EthAddress {
    return this.contracts.outbox;
  }

  /** Returns the executor that the vault accepts for an authority ID, or undefined if there is none. */
  public getExecutor(authorityId: number): Promise<Hex | undefined> {
    return remember(this.cache.executors, authorityId, async () => {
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

  /**
   * Returns whether the registered executor for `authorityId` is verified on this block to have this release's atomic
   * `RelayExecutor` bytecode and matching vault/rollup/authority metadata. Never probes an unverified selector.
   */
  public supportsAtomicExecution(authorityId: number): Promise<boolean> {
    return remember(this.cache.atomicAuthorities, authorityId, async () => {
      const executor = await this.getExecutor(authorityId);
      if (!executor) {
        return false;
      }
      const code = await this.client.getCode({ address: executor, blockNumber: this.block.number });
      await this.assertCanonicalTip();
      if (!isAtomicExecutorCode(code)) {
        return false;
      }
      try {
        const [id, vault, rollup] = await Promise.all([
          this.client.readContract({
            address: executor,
            abi: RELAY_EXECUTOR_METADATA_ABI,
            functionName: 'AUTHORITY_ID',
            blockHash: this.block.hash,
          }),
          this.client.readContract({
            address: executor,
            abi: RELAY_EXECUTOR_METADATA_ABI,
            functionName: 'VAULT',
            blockHash: this.block.hash,
          }),
          this.client.readContract({
            address: executor,
            abi: RELAY_EXECUTOR_METADATA_ABI,
            functionName: 'ROLLUP',
            blockHash: this.block.hash,
          }),
        ]);
        return (
          id === authorityId &&
          isAddressEqual(vault, this.contracts.vault.toString()) &&
          isAddressEqual(rollup, this.contracts.rollup.toString())
        );
      } catch (err) {
        if (isContractAbsentError(err)) {
          return false;
        }
        throw err;
      }
    });
  }

  /** Returns whether an executor has a stored receipt for a request, and whether that receipt is final. */
  public async getExecution(executor: Hex, requestId: Fr): Promise<'none' | 'reversible' | 'final'> {
    if (!(await this.getReceipt(executor, requestId))) {
      return 'none';
    }
    try {
      const receipt = await this.readReceipt(executor, requestId, { blockTag: 'finalized' });
      return receipt ? 'final' : 'reversible';
    } catch {
      // An RPC without a finalized block cannot establish irreversible execution yet.
      return 'reversible';
    }
  }

  /** Returns who an executor charged for the gas of a request, and how much AZTEC, or undefined if it has no stored receipt. */
  public getReceipt(executor: Hex, requestId: Fr): Promise<ExecutionReceipt | undefined> {
    return this.readReceipt(executor, requestId, { blockHash: this.block.hash });
  }

  /**
   * Returns the requests that the vault settled from `fromBlock` through this block, anchored to `this.block.hash` so
   * replacement-chain logs are rejected.
   */
  public async getSettledRequests(fromBlock: bigint): Promise<Fr[]> {
    if (fromBlock > this.block.number) {
      return [];
    }
    const events = await this.client.getContractEvents({
      address: this.contracts.vault.toString(),
      abi: RELAY_VAULT_ABI,
      eventName: 'RequestSettled',
      fromBlock,
      toBlock: this.block.number,
      strict: true,
    });
    await this.assertCanonicalTip();
    return events.filter(event => !event.removed).map(({ args }) => Fr.fromString(args.requestId));
  }

  /**
   * Reads canonical `RequestSettled` logs for a request from `fromBlock` through
   * `toBlock` (defaulting to `this.block.number`), verifying every matched log's block hash against the canonical chain
   * anchored at `this.block.hash`.
   */
  public async getCanonicalSettlement(
    id: Fr,
    app: AztecAddress,
    fromBlock: bigint,
    toBlock: bigint = this.block.number,
  ): Promise<CanonicalEventMatch<CanonicalSettlementEvent>> {
    if (fromBlock > toBlock || toBlock > this.block.number) {
      return { status: 'missing' };
    }
    const settledLogs = await readInRanges(fromBlock, toBlock, range =>
      this.client.getContractEvents({
        address: this.contracts.vault.toString(),
        abi: RELAY_VAULT_ABI,
        eventName: 'RequestSettled',
        args: { requestId: id.toString() },
        ...range,
        strict: true,
      }),
    );
    await this.assertCanonicalTip();
    if (settledLogs.length === 0) {
      return { status: 'missing' };
    }
    await this.assertCanonicalLogBlocks(settledLogs, fromBlock, toBlock);
    await this.assertCanonicalTip();
    return decodeCanonicalSettlement(settledLogs, { id, app, vault: this.contracts.vault });
  }

  /**
   * Verifies that a mined transaction at `(blockNumber, blockHash)` is canonical for this state and emitted matching
   * `CallExecuted` and `RequestSettled` events for an atomic execution.
   */
  public async getAtomicExecutionAtTx(
    id: Fr,
    app: AztecAddress,
    executor: Hex,
    txHash: Hex,
    blockNumber: bigint,
    blockHash: Hex,
  ): Promise<CanonicalEventMatch<AtomicExecutionEvents>> {
    if (blockNumber > this.block.number) {
      return { status: 'missing' };
    }
    if ((await this.getCanonicalBlockHash(blockNumber)).toLowerCase() !== blockHash.toLowerCase()) {
      return { status: 'missing' };
    }
    await this.assertCanonicalTip();
    let receipt;
    try {
      receipt = await this.client.getTransactionReceipt({ hash: txHash });
    } catch (err) {
      if (getErrorCause(err, TransactionReceiptNotFoundError)) {
        return { status: 'missing' };
      }
      throw err;
    }
    if (
      receipt.status !== 'success' ||
      receipt.transactionHash !== txHash ||
      receipt.blockNumber !== blockNumber ||
      receipt.blockHash.toLowerCase() !== blockHash.toLowerCase()
    ) {
      return { status: 'missing' };
    }
    await this.assertCanonicalTip();
    return decodeAtomicExecution(
      receipt.logs.filter(
        log => log.transactionHash === txHash && log.blockHash === blockHash && log.blockNumber === blockNumber,
      ),
      {
        id,
        app,
        executor: EthAddress.fromString(executor),
        vault: this.contracts.vault,
      },
    );
  }

  /** Returns the actual L1 fee paid by a canonical transaction, or undefined if not found at the expected block. */
  public async getTransactionCost(txHash: Hex, blockNumber: bigint, blockHash: Hex): Promise<bigint | undefined> {
    if (blockNumber > this.block.number) {
      return undefined;
    }
    if ((await this.getCanonicalBlockHash(blockNumber)).toLowerCase() !== blockHash.toLowerCase()) {
      return undefined;
    }
    try {
      const receipt = await this.client.getTransactionReceipt({ hash: txHash });
      if (receipt.blockNumber !== blockNumber || receipt.blockHash.toLowerCase() !== blockHash.toLowerCase()) {
        return undefined;
      }
      return receipt.gasUsed * receipt.effectiveGasPrice;
    } catch (err) {
      if (getErrorCause(err, TransactionReceiptNotFoundError)) {
        return undefined;
      }
      throw err;
    }
  }

  /** Returns what the vault takes from a tip with the given deadline, in hundredths of a percent. */
  public async getTipFeeBps(deadline: bigint): Promise<number> {
    return (await this.getFeePolicy(deadline)).bps;
  }

  /** Returns the same for each of many deadlines. */
  public getTipFeesBps(deadlines: bigint[]): Promise<Map<bigint, number>> {
    return findTipFees(deadlines, deadline => this.getFeePolicy(deadline));
  }

  private getFeePolicy(deadline: bigint): Promise<FeePolicy> {
    return remember(this.cache.feePolicies, deadline, async () => {
      const [effectiveAt, bps] = await this.client.readContract({
        address: this.contracts.vault.toString(),
        abi: RELAY_VAULT_ABI,
        functionName: 'getFeePolicy',
        args: [Number(deadline)],
        blockHash: this.block.hash,
      });
      return { effectiveAt, bps };
    });
  }

  /** Returns the root of the Outbox for the first checkpoints of an epoch, or zero if there is none. */
  public getOutboxRoot(epoch: EpochNumber, numCheckpointsInEpoch: number): Promise<Fr> {
    return remember(this.cache.roots, `${epoch}:${numCheckpointsInEpoch}`, () =>
      readOutboxRoot(this.client, this.contracts.outbox, this.block.hash, epoch, numCheckpointsInEpoch),
    );
  }

  /** Returns the ID of the prover that first proved a checkpoint, or undefined if it is not proven. */
  public getFirstProver(checkpoint: CheckpointNumber): Promise<EthAddress | undefined> {
    return remember(this.cache.provers, checkpoint, () =>
      new RollupContract(this.client, this.contracts.rollup.toString()).getFirstProvenBy(checkpoint, this.block.hash),
    );
  }

  /** Returns the last proven checkpoint. */
  public getProvenCheckpoint(): Promise<CheckpointNumber> {
    const rollup = new RollupContract(this.client, this.contracts.rollup.toString());
    return rollup.getProvenCheckpointNumber({ blockHash: this.block.hash });
  }

  /** Returns the epoch of a checkpoint that the rollup has, on the last L1 block. */
  public getEpoch(checkpoint: CheckpointNumber): Promise<EpochNumber> {
    return new RollupContract(this.client, this.contracts.rollup.toString()).getEpochNumberForCheckpoint(checkpoint);
  }

  /** Returns the root of the archive after a checkpoint, or zero if the rollup does not have it. */
  public getArchiveRoot(checkpoint: CheckpointNumber): Promise<Fr> {
    return remember(this.cache.archives, checkpoint, () =>
      new RollupContract(this.client, this.contracts.rollup.toString()).archiveAt(checkpoint, {
        blockHash: this.block.hash,
      }),
    );
  }

  /** Returns whether the message of a witness was consumed, which for the payment of a request means that it is settled. */
  public isConsumed({ epoch, leafIndex, path }: OutboxWitness, blockHash = this.block.hash): Promise<boolean> {
    const outbox = new OutboxContract(this.client, this.contracts.outbox);
    const leafId = (1n << BigInt(path.length)) + leafIndex;
    return outbox.hasMessageBeenConsumedAtEpoch(EpochNumber.fromBigInt(epoch), leafId, { blockHash });
  }

  /** Returns whether the message of a witness is already consumed in the finalized L1 block. */
  public async isConsumedFinalized(witness: OutboxWitness): Promise<boolean> {
    try {
      const finalized = await this.client.getBlock({ blockTag: 'finalized', includeTransactions: false });
      const consumed = await this.isConsumed(witness, finalized.hash);
      await this.assertCanonicalTip();
      return consumed;
    } catch {
      // An unavailable finalized block or a changed head leaves consumption tentative.
      return false;
    }
  }

  /** Returns the AZTEC that an address can collect from the vault. */
  public getClaimable(beneficiary: EthAddress): Promise<bigint> {
    return this.client.readContract({
      address: this.contracts.vault.toString(),
      abi: RELAY_VAULT_ABI,
      functionName: 'claimable',
      args: [beneficiary.toString()],
      blockHash: this.block.hash,
    });
  }

  /** Returns all the AZTEC in the vault, whoever it is for. */
  public getVaultFunds(): Promise<bigint> {
    return remember(this.cache.balances, 'vault-funds', async () => {
      const options = { blockHash: this.block.hash };
      const token = await this.client.readContract({
        address: this.contracts.vault.toString(),
        abi: RELAY_VAULT_ABI,
        functionName: 'AZTEC',
        ...options,
      });
      return this.client.readContract({
        address: token,
        abi: erc20Abi,
        functionName: 'balanceOf',
        args: [this.contracts.vault.toString()],
        ...options,
      });
    });
  }

  /** Returns the ETH of an account, in wei. */
  public getBalance(address: Hex): Promise<bigint> {
    return remember(this.cache.balances, address, () =>
      this.client.getBalance({ address, blockHash: this.block.hash }),
    );
  }

  /** Returns whether the block of this state is still the last one. */
  public async isLatest(): Promise<boolean> {
    const { hash } = await this.client.getBlock({ blockTag: 'latest', includeTransactions: false });
    return hash === this.block.hash;
  }

  /**
   * Runs a call that only reads, in the block of this state. Unlike the calls of viem, never follows the lookups of
   * ERC-3668, which would send requests to servers that the contract chooses.
   */
  public async call({ to, data, gasLimit }: SimulatedCall): Promise<CallResult> {
    try {
      const result = await this.client.request({
        method: 'eth_call',
        params: [{ to, data, gas: numberToHex(gasLimit) }, { blockHash: this.block.hash }],
      });
      return { status: 'success', data: result };
    } catch (err) {
      const answer = getErrorCause(err, RpcRequestError);
      if (!answer || isTransientL1RpcError(err)) {
        throw err;
      }
      if (isHex(answer.data) && answer.data !== '0x') {
        return { status: 'failure', data: answer.data };
      }
      // L1 nodes do not agree on the code of a call that runs out of gas, nor on the one of a block that they do not have.
      if (!(await this.canCall())) {
        throw err;
      }
      return { status: 'failure', data: '0x' };
    }
  }

  /** Returns whether L1 can run calls in the block of this state, with one to an address without code. */
  private async canCall(): Promise<boolean> {
    try {
      await this.client.request({
        method: 'eth_call',
        params: [{ to: zeroAddress, data: '0x' }, { blockHash: this.block.hash }],
      });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Runs a transaction in the block that this state is for.
   * @param traceTransfers - Whether to include logs for the transfers of ETH.
   * @throws RelayRejectedError if L1 cannot run it, or ran it in another block.
   */
  public async simulate(tx: RelayTransaction, opts?: { traceTransfers?: boolean }): Promise<SimulatedTransaction> {
    const [result] = await this.simulateInOrder([tx], opts);
    return result;
  }

  /**
   * Runs some transactions in the block that this state is for, one after the other. Each one sees what the ones before it
   * did. One that fails does not stop the others.
   * @param traceTransfers - Whether to include logs for the transfers of ETH. Needs the first sender to have ETH left.
   * @param proposal - A checkpoint proposal that goes before all of them. It is not in the results.
   * @throws RelayRejectedError if L1 cannot run them, or ran them in another block, or if the proposal fails.
   */
  public async simulateInOrder(
    txs: RelayTransaction[],
    { traceTransfers = false, proposal }: { traceTransfers?: boolean; proposal?: PlannedProposal } = {},
  ): Promise<SimulatedTransaction[]> {
    const calls = txs.map(({ sender, gasLimit, ...rest }) => ({ ...rest, account: sender, gas: gasLimit }));
    const simulate = async (calls: SimulatedBlockCall[], traceTransfers = false) => {
      if (!proposal) {
        return this.simulateBlock(calls, { traceTransfers });
      }
      const { sender, gasLimit: gas, ...rest } = proposal;
      const before = { ...rest, account: sender.toString(), gas };
      const [first, ...results] = await this.simulateBlock([before, ...calls], { traceTransfers });
      if (first.status === 'failure') {
        throw new RelayRejectedError('stale', 'new-state', 'The checkpoint proposal that goes first would fail');
      }
      return results;
    };
    if (!traceTransfers) {
      return simulate(calls);
    }
    // An RPC can ignore the option, and then the answer is the one of calls without transfers. So another transaction
    // that has one goes after them, where they cannot see it.
    const { account: sender } = calls[0];
    const transfer = { account: sender, to: zeroAddress, value: 1n, gas: ETH_TRANSFER_GAS };
    const results = await simulate([...calls, transfer], true);
    const { status, logs } = results[calls.length];
    if (status === 'failure') {
      throw new RelayRejectedError(
        'insufficient-funds',
        'new-state',
        'The sender has no ETH left after the transaction',
      );
    }
    const participants = new CallParticipants(2);
    logs.forEach(log => participants.addLog(log));
    if (!participants.has(sender) || !participants.has(zeroAddress)) {
      throw withoutTransfers();
    }
    return results.slice(0, calls.length);
  }

  /**
   * Checks that L1 can simulate transactions, with one that is only for that.
   * @param traceTransfers - Whether it also has to show the transfers of ETH between contracts.
   * @throws RelayRejectedError if it cannot.
   */
  public async checkSimulation({ traceTransfers }: { traceTransfers: boolean }): Promise<void> {
    const { sender, contract, value, gasLimit, stateOverrides } = SIMULATION_PROBE;
    const [{ status, logs }] = await this.simulateBlock([{ account: sender, to: contract, value, gas: gasLimit }], {
      traceTransfers,
      stateOverrides,
    });
    const participants = new CallParticipants(logs.length * 3);
    logs.forEach(log => participants.addLog(log));
    if (status === 'failure' || !participants.has(SIMULATION_PROBE.tokenRecipient)) {
      throw new RelayRejectedError(
        'simulation-unsupported',
        'after-error',
        'The L1 RPC does not return the logs of a simulation',
      );
    }
    if (traceTransfers && !participants.has(SIMULATION_PROBE.ethRecipient)) {
      throw withoutTransfers();
    }
  }

  /**
   * Runs calls that nobody pays for, one after the other in the block that this state is for. Each one sees what the
   * ones before it did.
   * @throws RelayRejectedError if L1 cannot run them, or ran them in another block.
   */
  public simulateCalls(calls: SimulatedCall[]): Promise<SimulatedTransaction[]> {
    return this.simulateBlock(calls.map(({ to, data, gasLimit }) => ({ to, data, gas: gasLimit })));
  }

  private async simulateBlock(
    calls: SimulatedBlockCall[],
    { traceTransfers = false, stateOverrides }: { traceTransfers?: boolean; stateOverrides?: StateOverride } = {},
  ): Promise<SimulatedTransaction[]> {
    const { number, timestamp, baseFee } = this.nextBlock;
    const [block] = await this.client
      .simulateBlocks({
        blockNumber: this.block.number,
        // Validation would also check the nonce, which is not known until the transaction is signed.
        validation: false,
        ...(traceTransfers ? { traceTransfers } : {}),
        blocks: [{ blockOverrides: { time: timestamp, baseFeePerGas: baseFee }, stateOverrides, calls }],
      })
      .catch(err => {
        throw toSimulationError(err);
      });

    // The request can only name the block by its number, and a reorg can put another one there.
    if (block?.parentHash !== this.block.hash) {
      throw new RelayRejectedError('stale', 'new-state', `L1 block ${this.block.number} was replaced`);
    }
    if (block.number !== number || block.timestamp !== timestamp || block.baseFeePerGas !== baseFee) {
      throw new RelayRejectedError(
        'simulation-unsupported',
        'after-error',
        'The L1 RPC ignores the number, the time or the base fee of simulated blocks',
      );
    }
    if (block.calls.length !== calls.length) {
      throw new Error(`The L1 RPC simulated ${block.calls.length} calls out of ${calls.length}`);
    }
    if (traceTransfers && block.calls.some(({ status, logs }) => status === 'success' && !logs)) {
      throw withoutTransfers();
    }
    return block.calls.map(({ status, gasUsed, data, logs = [] }) => ({ status, gasUsed, data, logs }));
  }

  private async assertCanonicalTip(): Promise<void> {
    const tip = await this.client.getBlock({ blockNumber: this.block.number, includeTransactions: false });
    if (tip.hash.toLowerCase() !== this.block.hash.toLowerCase()) {
      throw new RelayRejectedError('stale', 'new-state', `L1 block ${this.block.number} was replaced`);
    }
  }

  private getCanonicalBlockHash(blockNumber: bigint): Promise<Hex> {
    if (blockNumber === this.block.number) {
      return Promise.resolve(this.block.hash);
    }
    return remember(this.cache.blockHashes, blockNumber, async () => {
      const block = await this.client.getBlock({ blockNumber, includeTransactions: false });
      return block.hash;
    });
  }

  private async assertCanonicalLogBlocks(logs: readonly Log[], fromBlock: bigint, toBlock: bigint): Promise<void> {
    for (const log of logs) {
      if (
        log.removed ||
        log.blockNumber === null ||
        log.blockHash === null ||
        log.blockNumber < fromBlock ||
        log.blockNumber > toBlock
      ) {
        throw new RelayRejectedError('stale', 'new-state', 'L1 returned a removed or out-of-range log');
      }
      const canonicalHash = await this.getCanonicalBlockHash(log.blockNumber);
      if (canonicalHash.toLowerCase() !== log.blockHash.toLowerCase()) {
        throw new RelayRejectedError('stale', 'new-state', `L1 log block ${log.blockNumber} was replaced`);
      }
    }
  }

  private async readReceipt(
    executor: Hex,
    requestId: Fr,
    block: { blockHash: Hex } | { blockTag: 'finalized' },
  ): Promise<ExecutionReceipt | undefined> {
    const [payee, gasPayment] = await this.client.readContract({
      address: executor,
      abi: RELAY_EXECUTOR_ABI,
      functionName: 'getReceipt',
      args: [requestId.toString()],
      ...block,
    });
    return payee === zeroAddress ? undefined : { payee: EthAddress.fromString(payee), gasPayment };
  }
}

/**
 * What a block of the L1 chain says about proofs and nonces. Creating one reads nothing, so it can be for any block that
 * is known. Remembers what it read.
 */
export class L1BlockView {
  private readonly roots = new Map<string, Promise<Fr>>();

  constructor(
    private readonly client: ViemPublicClient,
    private readonly outbox: EthAddress,
    public readonly block: Readonly<L1BlockId>,
  ) {}

  /** Takes the last L1 block. */
  public static latest(client: ViemPublicClient, outbox: EthAddress): Promise<L1BlockView> {
    return L1BlockView.at(client, outbox, 'latest');
  }

  /** Takes the last final L1 block, which no reorg can undo. */
  public static finalized(client: ViemPublicClient, outbox: EthAddress): Promise<L1BlockView> {
    return L1BlockView.at(client, outbox, 'finalized');
  }

  private static async at(
    client: ViemPublicClient,
    outbox: EthAddress,
    blockTag: 'latest' | 'finalized',
  ): Promise<L1BlockView> {
    const { number, hash } = await client.getBlock({ blockTag, includeTransactions: false });
    return new L1BlockView(client, outbox, { number, hash });
  }

  /** Returns the root of the Outbox for the first checkpoints of an epoch, or zero if there is none. */
  public getOutboxRoot(epoch: EpochNumber, numCheckpointsInEpoch: number): Promise<Fr> {
    return remember(this.roots, `${epoch}:${numCheckpointsInEpoch}`, () =>
      readOutboxRoot(this.client, this.outbox, this.block.hash, epoch, numCheckpointsInEpoch),
    );
  }

  /**
   * Returns the first nonce of an account that is not used. It is read by number, as not every RPC takes a hash here. So
   * after a reorg it is that of the block that has the number now.
   */
  public getTransactionCount(address: EthAddress): Promise<number> {
    return this.client.getTransactionCount({ address: address.toString(), blockNumber: this.block.number });
  }
}

async function readOutboxRoot(
  client: ViemPublicClient,
  outbox: EthAddress,
  blockHash: Hex,
  epoch: EpochNumber,
  numCheckpointsInEpoch: number,
): Promise<Fr> {
  const contract = new OutboxContract(client, outbox);
  return Fr.fromString(await contract.getRootData(epoch, numCheckpointsInEpoch, { blockHash }));
}

/** What several requests can share of the state of a block. */
function createCache() {
  return {
    executors: new Map<number, Promise<Hex | undefined>>(),
    atomicAuthorities: new Map<number, Promise<boolean>>(),
    blockHashes: new Map<bigint, Promise<Hex>>(),
    roots: new Map<string, Promise<Fr>>(),
    balances: new Map<Hex | 'vault-funds', Promise<bigint>>(),
    feePolicies: new Map<bigint, Promise<FeePolicy>>(),
    provers: new Map<CheckpointNumber, Promise<EthAddress | undefined>>(),
    archives: new Map<CheckpointNumber, Promise<Fr>>(),
  };
}

function isContractAbsentError(err: unknown): boolean {
  return (
    getErrorCause(err, ContractFunctionZeroDataError) !== undefined ||
    getErrorCause(err, ContractFunctionRevertedError) !== undefined
  );
}

/** What the vault takes from the tips whose deadline is at some time or later, until the next policy. */
type FeePolicy = { effectiveAt: number; bps: number };

/**
 * Returns the fee of the vault for each deadline. Two deadlines with the same policy have no other one between them, so
 * this takes a few reads for each policy instead of one for each deadline.
 */
export async function findTipFees(
  deadlines: bigint[],
  getPolicy: (deadline: bigint) => Promise<FeePolicy>,
): Promise<Map<bigint, number>> {
  const sorted = unique(deadlines).sort((a, b) => (a < b ? -1 : 1));
  const fees = new Map<bigint, number>();
  const find = async (from: number, to: number): Promise<void> => {
    const [first, last] = await Promise.all([getPolicy(sorted[from]), getPolicy(sorted[to])]);
    if (first.effectiveAt === last.effectiveAt) {
      sorted.slice(from, to + 1).forEach(deadline => fees.set(deadline, first.bps));
    } else if (to - from === 1) {
      fees.set(sorted[from], first.bps).set(sorted[to], last.bps);
    } else {
      const middle = Math.floor((from + to) / 2);
      await Promise.all([find(from, middle), find(middle, to)]);
    }
  };
  if (sorted.length > 0) {
    await find(0, sorted.length - 1);
  }
  return fees;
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

function withoutTransfers(): RelayRejectedError {
  return new RelayRejectedError(
    'simulation-unsupported',
    'after-error',
    'The L1 RPC does not show the transfers of ETH of a simulation, so its calls cannot be screened with it',
  );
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
