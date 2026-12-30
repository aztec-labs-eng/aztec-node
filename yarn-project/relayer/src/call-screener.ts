import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { RELAY_EXECUTOR_ABI } from '@aztec-labs/relay-lib';
import { type Hex, encodeEventTopics, isAddressEqual } from 'viem';

import type { RelayCall } from './call-assembler.js';
import type { CallParticipants } from './call-participants.js';
import type { RelayCallScreener, ScreeningVerdict } from './call-simulator.js';
import {
  type CallTrace,
  type CallTracer,
  TraceError,
  TraceGasLimitError,
  UntraceableCallError,
} from './call-tracer.js';
import type { CanonicalL1State, RelayTransaction } from './l1-state.js';
import type { ScreeningService } from './screening-service.js';

export type CallScreenerDeps = {
  /** Most addresses that a call can have. */
  maxAddresses: number;
  /** Addresses that no call can have, in lower case. */
  denylist?: ReadonlySet<string>;
  /** Has to clear all the addresses of a call. */
  service?: Pick<ScreeningService, 'screen'>;
  /** Finds the addresses. If it is not set, they come from the simulation. */
  tracer?: Pick<CallTracer, 'check' | 'trace'>;
};

/**
 * Refuses the calls in which an address takes part that the operator does not want, by a list, by a service or by both.
 * If the list refuses a call, the service is not asked about any of its addresses.
 *
 * All that it is told to do has to work. If something does not, it throws, and never does with less.
 */
export class CallScreener implements RelayCallScreener {
  /** Unset if it finds the addresses by itself. */
  public readonly maxSimulatedAddresses: number | undefined;

  constructor(private readonly deps: CallScreenerDeps) {
    this.maxSimulatedAddresses = deps.tracer ? undefined : deps.maxAddresses;
  }

  /** Returns whether the list has the target of a call, so that nothing has to be done for it. */
  public isRefused(target: EthAddress): boolean {
    return this.deps.denylist?.has(target.toString()) ?? false;
  }

  /** Does not ask the service, which can only say something about an address. */
  public async check(state: CanonicalL1State, signal?: AbortSignal): Promise<void> {
    await this.deps.tracer?.check(state, signal);
  }

  public async screen(
    call: RelayCall,
    tx: RelayTransaction,
    simulated: CallParticipants | undefined,
    signal?: AbortSignal,
  ): Promise<ScreeningVerdict> {
    const { denylist, service, maxAddresses } = this.deps;
    const target: Hex = call.payload.target.toString();
    if (this.isRefused(call.payload.target)) {
      return refuseAddress(target, target, 'the list');
    }

    const participants = this.deps.tracer ? await this.trace(call, tx, signal) : simulated;
    if (!participants) {
      throw new Error('The simulation did not look for the addresses of the call');
    } else if ('status' in participants) {
      return participants;
    }
    // The simulation only shows the target if it does something that leaves a log.
    participants.add(target);
    if (participants.isOverLimit) {
      return { status: 'refused', reason: `More than ${maxAddresses} addresses take part in the call`, isFinal: false };
    }

    const addresses = participants.toArray();
    const listed = addresses.find(address => denylist?.has(address));
    if (listed) {
      return refuseAddress(listed, target, 'the list');
    }
    const verdict = await service?.screen(call.request.id.toString(), addresses, signal);
    if (verdict?.status === 'refused') {
      return refuseAddress(verdict.address, target, 'the service');
    } else if (verdict?.status === 'too-many') {
      return { status: 'refused', reason: 'The request has needed too many answers of the service', isFinal: true };
    }
    return { status: 'accepted', expiresAtMs: verdict?.expiresAtMs };
  }

  private async trace(
    call: RelayCall,
    tx: RelayTransaction,
    signal?: AbortSignal,
  ): Promise<CallParticipants | ScreeningVerdict> {
    try {
      const trace = await this.deps.tracer!.trace(tx, call.state, this.deps.maxAddresses, signal);
      assertIsExecution(trace, call);
      return trace.participants;
    } catch (err) {
      if (err instanceof UntraceableCallError) {
        // An atomic call carries extra settlement gas; exceeding the trace gas cap does not permanently exclude legacy execute.
        const isFinal = err instanceof TraceGasLimitError && call.mode !== 'execute-and-settle';
        return { status: 'refused', reason: err.message, isFinal };
      }
      throw err;
    }
  }
}

function refuseAddress(address: Hex, target: Hex, by: string): ScreeningVerdict {
  const isTarget = address === target;
  return {
    status: 'refused',
    reason: `The ${isTarget ? 'target' : 'address'} ${address} ${isTarget ? '' : 'takes part in the call and '}is refused by ${by}`,
    // The others depend on what the target does in each state of L1.
    isFinal: isTarget,
  };
}

/** Checks that a trace shows the execution (and vault settlement when atomic) of the request. */
function assertIsExecution({ logs, callees }: CallTrace, { executor, payload, request, mode, state }: RelayCall): void {
  const args = { requestId: request.id.toString() };
  const [event, requestId] = encodeEventTopics({ abi: RELAY_EXECUTOR_ABI, eventName: 'CallExecuted', args });
  const wasExecuted = logs.some(
    ({ address, topics }) => isAddressEqual(address, executor) && topics[0] === event && topics[1] === requestId,
  );
  const settledInVault = mode !== 'execute-and-settle' || callees.includes(state.vault.toString().toLowerCase());
  if (!wasExecuted || !callees.includes(payload.target.toString()) || !settledInVault) {
    throw new TraceError('The trace does not show the execution of the request');
  }
}
