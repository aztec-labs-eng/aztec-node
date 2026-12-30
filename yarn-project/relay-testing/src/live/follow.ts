import { describeErrorWithoutUrls } from '@aztec-labs/ethereum/utils';
import { sleep } from '@aztec-labs/foundation/sleep';
import { Timer } from '@aztec-labs/foundation/timer';
import {
  type RelayRequestState,
  createRelayRequestRecord,
  getExecutionState,
  getLatencyState,
  unpackRelayTerms,
} from '@aztec-labs/relay-lib';

import { recoverCredits } from './actions.js';
import { LiveTestError } from './errors.js';
import { type RunFacts, readRunFacts } from './facts.js';
import { poll } from './poll.js';
import { depositForSweep } from './requests.js';
import type { LiveRun } from './run.js';
import type { LiveSession } from './session.js';

/** Returns how each part of a run is, from what the chains say. */
export function getRunState(run: LiveRun, facts: RunFacts): Pick<RelayRequestState, 'execution' | 'latency'> {
  const terms = unpackRelayTerms(run.core);
  const { settlement } = facts;
  return {
    execution: getExecutionState(terms, {
      timestamp: facts.timestamp,
      isExecuted: facts.executions.length > 0,
      settlement: settlement && {
        gasPayment: BigInt(settlement.payee) === 0n ? undefined : settlement.gasPayment,
      },
    }),
    latency: getLatencyState(terms, {
      timestamp: facts.timestamp,
      proofObservedAt: facts.observation && BigInt(facts.observation.observedAt),
      settlement: settlement && {
        isLatencyTipEarned: settlement.latencyTip !== undefined,
      },
    }),
  };
}

/** Says in one line how far a run is, for the person who waits for it. */
export function describeRun(run: LiveRun, facts: RunFacts): string {
  const { request, checkpoint, provenCheckpoint, settlement } = facts;
  if (!request) {
    return 'L2 does not have the request';
  }
  if (!checkpoint) {
    return `included in L2 block ${request.blockNumber}, which is in no checkpoint yet`;
  }
  const { execution, latency } = getRunState(run, facts);
  return (
    `included in checkpoint ${checkpoint.number}, L1 has proven ${provenCheckpoint}, call: ${execution}, tip for the ` +
    `proof: ${latency}, ${settlement ? 'settled' : 'not settled'}`
  );
}

/**
 * Waits until the vault settles the request of a run, and does what is left of the run: its deposit, if it has a delay,
 * and the refund if nobody executed it in time. It sends nothing that a relayer should.
 * @param timeoutS - How long to wait. Then it fails, and says how far the run is. Call this again to go on.
 * @param onProgress - Gets the facts each time that they are read.
 * @returns The last facts.
 */
export async function followRun(
  session: LiveSession,
  run: LiveRun,
  timeoutS: number,
  onProgress: (facts: RunFacts) => void = () => {},
): Promise<RunFacts> {
  const { polling } = session;
  const timer = new Timer();
  while (true) {
    const facts = await poll(`the state of run ${run.id}`, polling, () => readRunFacts(session, run));
    onProgress(facts);
    if (facts.settlement) {
      if (getRunState(run, facts).execution === 'expired') {
        await recoverCredits(session, run.core.app, run.fromBlock);
      }
      return facts;
    }
    if (timer.s() > timeoutS) {
      throw new LiveTestError(
        'not_included',
        `Run ${run.id} is not settled after ${timeoutS}s: ${describeRun(run, facts)}. Run this again to go on.`,
      );
    }
    if (isDepositDue(session, run, facts)) {
      await depositForSweep(session, run);
    } else {
      await settleUnexecuted(session, run, facts);
    }
    await sleep(polling.pollingIntervalS * 1000);
  }
}

function isDepositDue({ journal }: LiveSession, { id, action }: LiveRun, { checkpoint, timestamp }: RunFacts): boolean {
  return (
    action.type === 'sweep' &&
    typeof action.deposit === 'object' &&
    checkpoint !== undefined &&
    timestamp >= checkpoint.timestamp + BigInt(action.deposit.delayS) &&
    !journal.getL1Operation(`sweep:${id}`)?.included
  );
}

/** Settles a request that can earn nothing any more, so that its app gets the funds back. Does nothing before that. */
export async function settleUnexecuted(session: LiveSession, run: LiveRun, facts: RunFacts): Promise<void> {
  const { execution, latency } = getRunState(run, facts);
  const isUnexecuted = execution === 'expired' || (execution === 'none' && latency === 'expired');
  if (!isUnexecuted || latency === 'earned' || !facts.request) {
    return;
  }
  const { deployment, relay, log } = session;
  const record = createRelayRequestRecord(deployment, run, facts.request.txHash);
  const [result] = await relay.settle([record]);
  if (result.status === 'failed' && result.cause instanceof LiveTestError && result.cause.reason !== 'reverted') {
    throw result.cause;
  }
  // A relayer can settle it first, and the vault can need the proof of a later epoch.
  const error = 'cause' in result && result.cause ? describeErrorWithoutUrls(result.cause) : undefined;
  log.verbose(`The settlement of run ${run.id} is ${result.status}`, { status: result.status, error });
}
