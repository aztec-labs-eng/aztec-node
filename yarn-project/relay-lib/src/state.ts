import type { RelayTerms } from './core.js';
import type { SettledRequest } from './settlement.js';

/**
 * What is known about a request. All of it has to be from the same L1 block, and the credit from any later L2 block. Take
 * a final L1 block before doing anything that cannot be undone, such as dropping the record of the request.
 */
export type RelayRequestFacts = {
  /** Time of the L1 block, in seconds. */
  timestamp: bigint;
  /** Whether `getReceipt` returns a payee, in the executor that the vault has for the request. False if it has none. */
  isExecuted: boolean;
  /** When the vault first saw the proof of the request, from `getProofObservation`. Undefined or zero if it has not. */
  proofObservedAt?: bigint;
  /** From `findSettledRequest`, undefined if the vault has not settled the request. It decides over the facts above. */
  settlement?: SettledRequest & {
    /** Whether someone called `pushCredits` for the app after the settlement, which sends all of its credits. */
    isCreditSent: boolean;
    /** Whether that credit was delivered in the ledger. */
    isCreditDelivered: boolean;
  };
};

/** The three parts of a request, which do not wait for each other. */
export type RelayRequestState = {
  /**
   * - `none`: the request has no call.
   * - `pending`: it can still be executed.
   * - `executed`: the relayer earned its tip.
   * - `expired`: nobody can execute it any more. The app gets the gas payment and the relay tip back.
   */
  execution: 'none' | 'pending' | 'executed' | 'expired';
  /**
   * - `none`: the request has no reward for a fast proof.
   * - `pending`: a proof can still earn the tip, or did and the vault has not seen it. The facts do not tell if it is lost
   *   already: nobody can earn it once the rollup has a proof of a later epoch and the vault saw none of this one.
   * - `earned`: the vault saw the proof in time. Until the settlement, this assumes that the proof names a prover that can
   *   collect the tip. If it does not, the app gets it back.
   * - `expired`: nobody earned it, so the app gets it back.
   */
  latency: 'none' | 'pending' | 'earned' | 'expired';
  /**
   * - `open`: the vault still holds what the ledger took. It may accept a settlement now or not: simulate it to know.
   * - `settled`: nothing was left for the app.
   * - `credit-pending`: the credit of the app is in the vault, and `pushCredits` sends it.
   * - `credit-sent`: the credit is on its way to the ledger, where someone has to deliver it.
   * - `credited`: the credit is in the balance of the app.
   */
  settlement: 'open' | 'settled' | 'credit-pending' | 'credit-sent' | 'credited';
};

/** Tells how each part of a request is. */
export function getRelayRequestState(
  terms: Pick<RelayTerms, 'deadline' | 'latencyTip' | 'latencyDeadline'>,
  facts: RelayRequestFacts,
): RelayRequestState {
  return {
    execution: getExecutionState(terms, facts),
    latency: getLatencyState(terms, facts),
    settlement: getSettlementState(facts),
  };
}

/** Tells how the execution of a request is. */
export function getExecutionState(
  { deadline }: Pick<RelayTerms, 'deadline'>,
  {
    timestamp,
    isExecuted,
    settlement,
  }: Pick<RelayRequestFacts, 'timestamp' | 'isExecuted'> & { settlement?: Pick<SettledRequest, 'gasPayment'> },
): RelayRequestState['execution'] {
  if (deadline === 0n) {
    return 'none';
  }
  if (settlement) {
    return settlement.gasPayment === undefined ? 'expired' : 'executed';
  }
  if (isExecuted) {
    return 'executed';
  }
  return timestamp > deadline ? 'expired' : 'pending';
}

/** Tells how the latency tip of a request is. */
export function getLatencyState(
  { latencyTip, latencyDeadline }: Pick<RelayTerms, 'latencyTip' | 'latencyDeadline'>,
  {
    timestamp,
    proofObservedAt,
    settlement,
  }: Pick<RelayRequestFacts, 'timestamp' | 'proofObservedAt'> & {
    settlement?: Pick<SettledRequest, 'isLatencyTipEarned'>;
  },
): RelayRequestState['latency'] {
  if (latencyTip === 0n) {
    return 'none';
  }
  if (settlement) {
    return settlement.isLatencyTipEarned ? 'earned' : 'expired';
  }
  if (proofObservedAt) {
    return proofObservedAt <= latencyDeadline ? 'earned' : 'expired';
  }
  return timestamp > latencyDeadline ? 'expired' : 'pending';
}

function getSettlementState({ settlement }: RelayRequestFacts): RelayRequestState['settlement'] {
  if (!settlement) {
    return 'open';
  }
  if (settlement.credit === 0n) {
    return 'settled';
  }
  if (settlement.isCreditDelivered) {
    return 'credited';
  }
  return settlement.isCreditSent ? 'credit-sent' : 'credit-pending';
}
