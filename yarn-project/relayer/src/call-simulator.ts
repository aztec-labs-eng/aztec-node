import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { Semaphore } from '@aztec-labs/foundation/queue';
import { RELAY_EXECUTOR_ABI } from '@aztec-labs/relay-lib';
import { type Hex, type Log, decodeErrorResult, isAddressEqual, parseAbi, parseEventLogs, size, slice } from 'viem';

import type { AssembledRelayCall, ProjectedRelayCall, RelayCall } from './call-assembler.js';
import { CallParticipants } from './call-participants.js';
import { type RelayPrice, priceRelayCall } from './call-price.js';
import { describeError } from './errors.js';
import type { CanonicalL1State, L1Fees, RelayTransaction } from './l1-state.js';
import { PreparedBundledCall, PreparedRelayCall } from './prepared-call.js';
import { RelayRejectedError, type RelayResult, toRelayResult } from './rejection.js';

/** The answer to a simulation takes some 15 MB if the target fills it with logs, so few can be in memory at once. */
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

export type SimulateOptions = {
  /** Throws a RelayRejectedError if the call earns too little. Called before the screener, which can cost more. */
  assertWorthIt?: (price: RelayPrice, call: AssembledRelayCall) => void;
  /** Stops the screener. */
  signal?: AbortSignal;
};

/** Runs assembled calls as they would be mined, and returns the ones that can be sent. */
export class RelayCallSimulator {
  private readonly slots = new Semaphore(MAX_CONCURRENT_SIMULATIONS);

  constructor(private readonly screener?: RelayCallScreener) {}

  /** Checks that L1 can do all that the calls need, without any of them. Never throws. */
  public check(state: CanonicalL1State, signal?: AbortSignal): Promise<RelayResult<void>> {
    return toRelayResult(async () => {
      await state.checkSimulation({ traceTransfers: this.screener?.maxSimulatedAddresses !== undefined });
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
  public simulate(
    call: AssembledRelayCall,
    sender: EthAddress,
    fees: L1Fees,
    options: SimulateOptions = {},
  ): Promise<RelayResult<PreparedRelayCall>> {
    return toRelayResult(() => this.trySimulate(call, sender, fees, options));
  }

  /**
   * Simulates a call in the next L1 block right after the transaction with the proof that it needs. If the screener looks
   * at calls by itself, it cannot see that state, so this rejects the call. Never throws.
   * @param options.assertWorthIt - Throws a RelayRejectedError if the call earns too little.
   */
  public simulateAfterProof(
    projected: ProjectedRelayCall,
    proof: RelayTransaction,
    sender: EthAddress,
    fees: L1Fees,
    { assertWorthIt, signal }: { assertWorthIt?: (price: RelayPrice) => void; signal?: AbortSignal } = {},
  ): Promise<RelayResult<PreparedBundledCall>> {
    return toRelayResult(async () => {
      if (this.screener && this.screener.maxSimulatedAddresses === undefined) {
        throw new RelayRejectedError('screening-failed', 'new-state', 'Traces cannot show a call after a proof');
      }
      const { tx, price } = await this.simulateAndScreen(projected.call, sender, fees, {
        assertWorthIt,
        signal,
        proof,
      });
      return new PreparedBundledCall(projected, tx, price);
    });
  }

  private async trySimulate(
    call: AssembledRelayCall,
    sender: EthAddress,
    fees: L1Fees,
    { assertWorthIt, signal }: SimulateOptions,
  ): Promise<PreparedRelayCall> {
    const { tx, price, screenedUntilMs } = await this.simulateAndScreen(call, sender, fees, {
      assertWorthIt: price => assertWorthIt?.(price, call),
      signal,
    });
    return new PreparedRelayCall(call, tx, price, screenedUntilMs);
  }

  /** Runs, prices and screens a call. Throws a RelayRejectedError if it cannot be sent. */
  private async simulateAndScreen(
    call: RelayCall,
    sender: EthAddress,
    fees: L1Fees,
    {
      assertWorthIt,
      signal,
      proof,
    }: { assertWorthIt?: (price: RelayPrice) => void; signal?: AbortSignal; proof?: RelayTransaction },
  ): Promise<{ tx: RelayTransaction; price: RelayPrice; screenedUntilMs?: number }> {
    const { executor: to, data, gasLimit, state } = call;
    const { maxFeePerGas, maxPriorityFeePerGas } = fees;
    if (maxFeePerGas < state.nextBlock.baseFee || maxFeePerGas < maxPriorityFeePerGas) {
      throw new RelayRejectedError(
        'fee-cap-too-low',
        'new-state',
        `The fee cap ${maxFeePerGas} is below the base fee ${state.nextBlock.baseFee} or the priority fee`,
      );
    }
    const tx = Object.freeze({ sender: sender.toString(), to, data, gasLimit, maxFeePerGas, maxPriorityFeePerGas });
    const { participants, ...execution } = await this.run(call, tx, proof);
    // Not all clients check this in a simulation. Last, because the simulation is what notices a reorg.
    if ((await state.getBalance(tx.sender)) < gasLimit * maxFeePerGas) {
      throw new RelayRejectedError('insufficient-funds', 'new-state', 'The sender cannot pay for the transaction');
    }
    const price = priceRelayCall(call, fees, execution);
    assertWorthIt?.(price);

    const verdict = await this.screen(call, tx, participants, signal);
    if (verdict?.status === 'refused') {
      throw new RelayRejectedError('screened-out', verdict.isFinal ? 'never' : 'new-state', verdict.reason);
    }
    return { tx, price, screenedUntilMs: verdict?.expiresAtMs };
  }

  private async screen(...params: Parameters<RelayCallScreener['screen']>): Promise<ScreeningVerdict | undefined> {
    try {
      return await this.screener?.screen(...params);
    } catch (err) {
      throw new RelayRejectedError('screening-failed', 'after-error', `Cannot screen the call: ${describeError(err)}`);
    }
  }

  /** Returns numbers and a few addresses, so that nothing else that the target produced stays in memory. */
  private async run(
    call: RelayCall,
    tx: RelayTransaction,
    proof?: RelayTransaction,
  ): Promise<{ gasUsed: bigint; reimbursableGas: number; gasPayment: bigint; participants?: CallParticipants }> {
    const maxAddresses = this.screener?.maxSimulatedAddresses;
    const traceTransfers = maxAddresses !== undefined;
    await this.slots.acquire();
    try {
      const { status, gasUsed, data, logs } = await call.state.simulate(tx, { traceTransfers, proof });
      if (status === 'failure') {
        throw toExecutionError(data);
      }
      const participants = traceTransfers ? new CallParticipants(maxAddresses) : undefined;
      logs.forEach(log => participants?.addLog(log));
      return { gasUsed, ...findGasPayment(call, logs), participants };
    } finally {
      this.slots.release();
    }
  }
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
