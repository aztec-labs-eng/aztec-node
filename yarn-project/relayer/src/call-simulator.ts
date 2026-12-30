import type { PlannedProposal } from '@aztec-labs/ethereum/private-bundles';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { Semaphore } from '@aztec-labs/foundation/queue';
import { RELAY_EXECUTOR_ABI } from '@aztec-labs/relay-lib';
import { type Hex, type Log, decodeErrorResult, isAddressEqual, parseAbi, parseEventLogs, size, slice } from 'viem';

import type { AssembledRelayCall, ProjectedRelayCall, RelayCall } from './call-assembler.js';
import { CallParticipants } from './call-participants.js';
import { type RelayPrice, priceRelayCall } from './call-price.js';
import { describeError } from './errors.js';
import {
  type CanonicalL1State,
  ETH_TRANSFER_GAS,
  type L1Fees,
  type RelayTransaction,
  type SimulatedTransaction,
} from './l1-state.js';
import { PreparedBundledCall, PreparedRelayCall } from './prepared-call.js';
import { RelayRejectedError, type RelayResult, toRelayResult, unwrapRelayResult } from './rejection.js';

/**
 * The answer to a simulation takes some 15 MB if the target fills it with logs, and that of a bundle up to three times
 * that, so few can be in memory at once.
 */
const MAX_CONCURRENT_SIMULATIONS = 4;

/** Errors of the executor that depend on the state of L1. */
const EXECUTOR_ERRORS_ABI = parseAbi([
  'error TargetCallFailed(bytes revertData)',
  'error RelayExecutor__InvalidTarget(address target)',
  'error RelayExecutor__InsufficientGas(uint256 available, uint256 required)',
]);

/** What a screener thinks of a call. The rejection of a request has the start of `reason`. */
export type ScreeningVerdict =
  | { status: 'accepted'; /** Until when this holds. Unset if it does not get old. */ expiresAtMs?: number }
  | { status: 'refused'; reason: string; /** Whether it would refuse any call of the request. */ isFinal: boolean };

/** Decides whether a call that can be executed is safe to send. */
export interface RelayCallScreener {
  /** Most addresses that it needs from the simulation. Unset if it does not need any. */
  readonly maxSimulatedAddresses?: number;

  /** Checks that it can look at the calls that are simulated on some state. Throws if not. */
  check?(state: CanonicalL1State, signal?: AbortSignal): Promise<void>;

  /**
   * Looks at a call whose simulation succeeded. If it throws, the call is not used.
   * @param tx - The transaction that will be signed. It has no nonce yet.
   * @param participants - The addresses in the simulation, if it needs them.
   */
  screen(
    call: RelayCall,
    tx: RelayTransaction,
    participants: CallParticipants | undefined,
    signal?: AbortSignal,
  ): Promise<ScreeningVerdict>;
}

export type SimulateOptions<Retry = never> = {
  /** Returns a retry before screening if the call needs to be simulated again with shorter-window fees. */
  checkPrice?: (price: RelayPrice) => Retry | undefined;
  /** Stops the screener. */
  signal?: AbortSignal;
};

/** A call to simulate after a proof, with the transaction that it will be in. */
export type CallAfterProof = {
  projected: ProjectedRelayCall;
  /** The account that will sign it. */
  sender: EthAddress;
  fees: L1Fees;
  /** Throws a RelayRejectedError if the call earns too little. */
  assertWorthIt: (price: RelayPrice) => void;
};

/** What a call did, as numbers and a few addresses, so that nothing else that its target produced stays in memory. */
type Execution = { gasUsed: bigint; reimbursableGas: number; gasPayment: bigint; participants?: CallParticipants };

/** What a proof, the calls after it and the check that goes last did in a simulation. */
export type GuardedSimulation = {
  /** Gas that the transactions with the proof and with the check used. */
  proofGasUsed: bigint;
  checkGasUsed: bigint;
  /** What each call paid and cost, with the gas that it used. Unset for those that failed. */
  prices: (RelayPrice | undefined)[];
};

/** Runs assembled calls as they would be mined, and returns the ones that can be sent. */
export class RelayCallSimulator {
  private readonly slots = new Semaphore(MAX_CONCURRENT_SIMULATIONS);

  constructor(private readonly screener?: RelayCallScreener) {}

  /** The gas that a simulation needs besides that of its transactions. */
  public get overheadGas(): bigint {
    return this.tracesTransfers ? ETH_TRANSFER_GAS : 0n;
  }

  private get tracesTransfers(): boolean {
    return this.screener?.maxSimulatedAddresses !== undefined;
  }

  /** Checks that L1 can do all that the calls need, without any of them. Never throws. */
  public check(state: CanonicalL1State, signal?: AbortSignal): Promise<RelayResult<void>> {
    return toRelayResult(async () => {
      await state.checkSimulation({ traceTransfers: this.tracesTransfers });
      try {
        await this.screener?.check?.(state, signal);
      } catch (err) {
        throw new RelayRejectedError('screening-failed', 'after-error', `Cannot screen calls: ${describeError(err)}`);
      }
    });
  }

  /**
   * Simulates a call in the next L1 block, with all that its transaction will have except for the nonce. Never throws.
   * @param sender - The account that will sign it.
   */
  public async simulate<Retry = never>(
    call: AssembledRelayCall,
    sender: EthAddress,
    fees: L1Fees,
    { checkPrice, signal }: SimulateOptions<Retry> = {},
  ): Promise<RelayResult<PreparedRelayCall> | Retry> {
    const result = await toRelayResult(async () => {
      const tx = makeTransaction(call, sender, fees);
      const execution = await this.run(call.state, [tx], ([result]) => this.readExecution(call, result));
      const price = await this.priceExecution(call, tx, fees, execution);
      const retry = checkPrice?.(price);
      if (retry !== undefined) {
        return retry;
      }
      const screenedUntilMs = await this.screenExecution(call, tx, execution.participants, signal);
      return { status: 'ok' as const, value: new PreparedRelayCall(call, tx, price, screenedUntilMs) };
    });
    return result.status === 'ok' ? result.value : result;
  }

  /**
   * Simulates a proof and then some calls that need it, in the next L1 block and in a single request. Each call runs after
   * the ones before it, also after those that turn out not to be worth it. If the screener looks at calls by itself, it
   * cannot see that state, so this rejects them all. Never throws.
   * @param calls - All on the same state.
   * @param proposal - A checkpoint proposal that goes before the proof, if the proof needs it.
   * @returns What became of each call, or a rejection if nothing is known of any of them, as when the proof would fail.
   */
  public simulateAfterProof(
    calls: CallAfterProof[],
    proof: RelayTransaction,
    signal?: AbortSignal,
    proposal?: PlannedProposal,
  ): Promise<RelayResult<RelayResult<PreparedBundledCall>[]>> {
    return toRelayResult(async () => {
      const { txs, executions } = await this.runAfterProof(calls, proof, { proposal });
      return await this.prepareBundled(calls, txs, executions, signal);
    });
  }

  /**
   * Does the same for a proof that needs the calls, with the check that goes last and fails if they did not pay enough. It
   * rejects them all if the check fails too. Never throws.
   */
  public simulateGuarded(
    calls: CallAfterProof[],
    proof: RelayTransaction,
    check: RelayTransaction,
    signal?: AbortSignal,
  ): Promise<RelayResult<RelayResult<PreparedBundledCall>[]>> {
    return toRelayResult(async () => {
      const { txs, executions } = await this.runAfterProof(calls, proof, { check });
      return await this.prepareBundled(calls, txs, executions, signal);
    });
  }

  /** Finds out what the same transactions use and pay. Screens nothing, so nothing of it can be signed. Never throws. */
  public estimateGuarded(
    calls: CallAfterProof[],
    proof: RelayTransaction,
    check: RelayTransaction,
  ): Promise<RelayResult<GuardedSimulation>> {
    return toRelayResult(async () => {
      const { executions, gasUsed } = await this.runAfterProof(calls, proof, { check });
      const prices = executions.map((result, i) =>
        result.status === 'ok' ? priceRelayCall(calls[i].projected.call, calls[i].fees, result.value) : undefined,
      );
      return { proofGasUsed: gasUsed.proof, checkGasUsed: gasUsed.check, prices };
    });
  }

  /** Runs calls after a proof. Throws a RelayRejectedError if the proof fails, or the check if there is one. */
  private async runAfterProof(
    calls: CallAfterProof[],
    proof: RelayTransaction,
    { proposal, check }: { proposal?: PlannedProposal; check?: RelayTransaction },
  ) {
    if (this.screener && !this.tracesTransfers) {
      throw new RelayRejectedError('screening-failed', 'new-state', 'Traces cannot show a call after a proof');
    }
    const txs = calls.map(({ projected: { call }, sender, fees }) => makeTransaction(call, sender, fees));
    const { state } = calls[0].projected.call;
    const read = async ([proofResult, ...others]: SimulatedTransaction[]) => {
      const checkResult = check && others[calls.length];
      if (proofResult.status === 'failure') {
        throw new RelayRejectedError('not-proven', 'new-state', 'The proof that goes before the calls would fail');
      }
      if (checkResult?.status === 'failure') {
        throw new RelayRejectedError('unprofitable', 'new-state', 'The calls would not pay enough for the proof');
      }
      const executions = await Promise.all(
        calls.map(({ projected: { call } }, i) =>
          toRelayResult(() => Promise.resolve(this.readExecution(call, others[i]))),
        ),
      );
      return { executions, gasUsed: { proof: proofResult.gasUsed, check: checkResult?.gasUsed ?? 0n } };
    };
    return { txs, ...(await this.run(state, [proof, ...txs, ...(check ? [check] : [])], read, proposal)) };
  }

  private prepareBundled(
    calls: CallAfterProof[],
    txs: RelayTransaction[],
    executions: RelayResult<Execution>[],
    signal: AbortSignal | undefined,
  ): Promise<RelayResult<PreparedBundledCall>[]> {
    signal?.throwIfAborted();
    return Promise.all(
      calls.map(({ projected, fees, assertWorthIt }, i) =>
        toRelayResult(async () => {
          const execution = unwrapRelayResult(executions[i]);
          const { price, screenedUntilMs } = await this.priceAndScreen(projected.call, txs[i], fees, execution, {
            assertWorthIt,
            signal,
          });
          return new PreparedBundledCall(projected, txs[i], price, screenedUntilMs);
        }),
      ),
    );
  }

  /** Prices and screens a call that succeeded. Throws a RelayRejectedError if it cannot be sent. */
  private async priceAndScreen(
    call: RelayCall,
    tx: RelayTransaction,
    fees: L1Fees,
    execution: Execution,
    { assertWorthIt, signal }: { assertWorthIt: (price: RelayPrice) => void; signal?: AbortSignal },
  ): Promise<{ price: RelayPrice; screenedUntilMs?: number }> {
    const price = await this.priceExecution(call, tx, fees, execution);
    assertWorthIt(price);
    const screenedUntilMs = await this.screenExecution(call, tx, execution.participants, signal);
    return { price, screenedUntilMs };
  }

  private async priceExecution(
    call: RelayCall,
    tx: RelayTransaction,
    fees: L1Fees,
    execution: Execution,
  ): Promise<RelayPrice> {
    // Not all clients check this in a simulation. Last, because the simulation is what notices a reorg.
    if ((await call.state.getBalance(tx.sender)) < tx.gasLimit * tx.maxFeePerGas) {
      throw new RelayRejectedError('insufficient-funds', 'new-state', 'The sender cannot pay for the transaction');
    }
    return priceRelayCall(call, fees, execution);
  }

  private async screenExecution(
    call: RelayCall,
    tx: RelayTransaction,
    participants: CallParticipants | undefined,
    signal?: AbortSignal,
  ): Promise<number | undefined> {
    const verdict = await this.screen(call, tx, participants, signal);
    if (verdict?.status === 'refused') {
      throw new RelayRejectedError('screened-out', verdict.isFinal ? 'never' : 'new-state', verdict.reason);
    }
    return verdict?.expiresAtMs;
  }

  private async screen(...params: Parameters<RelayCallScreener['screen']>): Promise<ScreeningVerdict | undefined> {
    try {
      return await this.screener?.screen(...params);
    } catch (err) {
      throw new RelayRejectedError('screening-failed', 'after-error', `Cannot screen the call: ${describeError(err)}`);
    }
  }

  /** Runs transactions in order. The whole answer is only in memory until `read` is done. */
  private async run<T>(
    state: CanonicalL1State,
    txs: RelayTransaction[],
    read: (results: SimulatedTransaction[]) => T | Promise<T>,
    proposal?: PlannedProposal,
  ): Promise<T> {
    await this.slots.acquire();
    try {
      return await read(await state.simulateInOrder(txs, { traceTransfers: this.tracesTransfers, proposal }));
    } finally {
      this.slots.release();
    }
  }

  private readExecution(call: RelayCall, { status, gasUsed, data, logs }: SimulatedTransaction): Execution {
    if (status === 'failure') {
      throw toExecutionError(data);
    }
    const maxAddresses = this.screener?.maxSimulatedAddresses;
    const participants = maxAddresses === undefined ? undefined : new CallParticipants(maxAddresses);
    logs.forEach(log => participants?.addLog(log));
    return { gasUsed, ...findGasPayment(call, logs), participants };
  }
}

/** Returns the transaction with a call, without its nonce. Throws a RelayRejectedError if its fees are too low. */
function makeTransaction(
  { executor: to, data, gasLimit, state }: RelayCall,
  sender: EthAddress,
  { maxFeePerGas, maxPriorityFeePerGas }: L1Fees,
): RelayTransaction {
  if (maxFeePerGas < state.nextBlock.baseFee || maxFeePerGas < maxPriorityFeePerGas) {
    throw new RelayRejectedError(
      'fee-cap-too-low',
      'new-state',
      `The fee cap ${maxFeePerGas} is below the base fee ${state.nextBlock.baseFee} or the priority fee`,
    );
  }
  return Object.freeze({ sender: sender.toString(), to, data, gasLimit, maxFeePerGas, maxPriorityFeePerGas });
}

/** Finds what the executor charged. The target can emit the same event, but not from the address of the executor. */
function findGasPayment(
  { executor, request }: RelayCall,
  logs: Log[],
): { reimbursableGas: number; gasPayment: bigint } {
  const [event] = parseEventLogs({
    abi: RELAY_EXECUTOR_ABI,
    eventName: 'CallExecuted',
    args: { requestId: request.id.toString() },
    logs: logs.filter(log => isAddressEqual(log.address, executor)),
  });
  if (!event) {
    throw new Error('The simulated call succeeded without an event of the executor');
  }
  const { reimbursableGas, gasPayment } = event.args;
  return { reimbursableGas, gasPayment };
}

function toExecutionError(data: Hex): RelayRejectedError {
  const error = decodeExecutorError(data);
  if (error?.errorName === 'TargetCallFailed') {
    const [revertData] = error.args;
    return new RelayRejectedError('target-reverted', 'new-state', 'The target rejected the call', { revertData });
  }
  const name = error?.errorName ?? (size(data) >= 4 ? `error ${slice(data, 0, 4)}` : 'no data');
  return new RelayRejectedError('executor-reverted', 'new-state', `The executor reverted with ${name}`);
}

function decodeExecutorError(data: Hex) {
  try {
    return decodeErrorResult({ abi: EXECUTOR_ERRORS_ABI, data });
  } catch {
    return undefined;
  }
}
