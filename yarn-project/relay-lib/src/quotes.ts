import { sum } from '@aztec-labs/foundation/collection';

import { type RelayTerms, computeMaxGasPayment, computeReservation } from './core.js';
import { RelayCodecError } from './errors.js';
import {
  CALLDATA_BYTE_GAS,
  type OverheadParams,
  computeGasPayment,
  computeMaxOverheadGas,
  computeTargetGas,
} from './gas.js';
import { SETTLEMENT_GAS_COEFFICIENTS } from './gas_coefficients.js';
import { assertUint } from './integers.js';
import { MAX_WITNESS_PATH_LENGTH } from './witness.js';

/** What a request takes from the balance of its app, in AZTEC base units. */
export type RelayCost = {
  /** What the relayer gets for the gas of the execution. */
  gasPayment: bigint;
  relayTip: bigint;
  latencyTip: bigint;
  total: bigint;
};

/** How a request ended, which decides what it costs. */
export type RelayOutcome = {
  /** What the executor charged, as in its receipt and its event. Undefined if there was no execution. */
  gasPayment?: bigint;
  /** Whether the vault gave the latency tip to a prover, for which it emits `LatencyTipAccrued`. */
  isLatencyTipEarned: boolean;
};

/** The market and the target of an execution that is yet to happen. */
export type ExpectedExecution = {
  /** Gas that the target is expected to use. */
  targetGas: number;
  /** What the transaction pays per gas, in wei. */
  gasPrice: bigint;
  /** Base fee of its block, in wei. */
  baseFee: bigint;
  /** Price of AZTEC in ETH, with the 12 decimals that the rollup uses. */
  ethPerFeeAsset: bigint;
};

/** Length of the calldata of `settle` besides its items, and of an item without the siblings of its witness. */
const SETTLE_BASE_LENGTH = 68;
const SETTLEMENT_ITEM_LENGTH = 384;
const SIBLING_LENGTH = 32;

/**
 * Returns the most that a request can cost, which is what the ledger takes from the balance of the app when it issues the
 * request. What the request does not use is credited after its settlement. The L2 transaction has its own fee, which is not
 * part of this and never comes back, even if the transaction is included when nobody can execute the request any more.
 */
export function computeMaxCost(terms: RelayTerms): RelayCost {
  const { relayTip, latencyTip } = terms;
  return { gasPayment: computeMaxGasPayment(terms), relayTip, latencyTip, total: computeReservation(terms) };
}

/**
 * Splits what the ledger took for a request as the vault does when it settles it.
 * @returns The cost of the request, and the credit that the app gets back.
 */
export function computeCost(
  terms: RelayTerms,
  { gasPayment, isLatencyTipEarned }: RelayOutcome,
): RelayCost & { credit: bigint } {
  const isExecuted = gasPayment !== undefined;
  if (isExecuted && (terms.deadline === 0n || gasPayment < 0n || gasPayment > computeMaxGasPayment(terms))) {
    throw new RelayCodecError('value_out_of_range', `An execution with these terms cannot charge ${gasPayment}`);
  }
  const cost = {
    gasPayment: gasPayment ?? 0n,
    relayTip: isExecuted ? terms.relayTip : 0n,
    latencyTip: isLatencyTipEarned ? terms.latencyTip : 0n,
  };
  const total = cost.gasPayment + cost.relayTip + cost.latencyTip;
  return { ...cost, total, credit: computeReservation(terms) - total };
}

/**
 * Returns the most that the initial executor charges for an execution, if the target and the market are as expected. It
 * counts the longest witnesses and arguments that the relayer can add, so the actual charge is usually lower.
 * @param params - What the request commits to. For a built request, `getOverheadParams` returns it.
 */
export function computeExpectedGasPayment(
  params: OverheadParams,
  terms: RelayTerms,
  { targetGas, gasPrice, baseFee, ethPerFeeAsset }: ExpectedExecution,
): bigint {
  if (terms.executionAuthorityId !== 0) {
    throw new RelayCodecError(
      'unknown_executor',
      `Nothing is known about the gas of the executor with ID ${terms.executionAuthorityId}`,
    );
  }
  assertUint(targetGas, 32, 'targetGas');
  const mostTargetGas = computeTargetGas(params, terms.maxTotalGasLimit);
  const reimbursableGas = computeMaxOverheadGas(params) + Math.min(targetGas, mostTargetGas);
  const { maxAztecPerGas, maxPriorityAztecPerGas } = terms;
  return computeGasPayment({
    reimbursableGas,
    gasPrice,
    baseFee,
    ethPerFeeAsset,
    maxAztecPerGas,
    maxPriorityAztecPerGas,
  });
}

/**
 * Returns the most gas that a transaction needs to settle requests together. Whoever settles pays for it in ETH, and the
 * vault does not give it back, so an app that nobody settles for has to compare it with its credit. It is usually much less
 * if the app and the relayer have a balance already.
 * @param requests - The terms of each request, and the path length of the witness for its message, if known.
 */
export function computeMaxSettlementGas(
  requests: { terms: Pick<RelayTerms, 'latencyTip'>; pathLength?: number }[],
): number {
  const { baseGas, perRequestGas, perSiblingGas, perLatencyTipGas } = SETTLEMENT_GAS_COEFFICIENTS;
  const siblings = sum(requests.map(({ pathLength = MAX_WITNESS_PATH_LENGTH }) => pathLength));
  const latencyTips = requests.filter(({ terms }) => terms.latencyTip > 0n).length;
  const calldataLength = SETTLE_BASE_LENGTH + SETTLEMENT_ITEM_LENGTH * requests.length + SIBLING_LENGTH * siblings;
  return (
    baseGas +
    CALLDATA_BYTE_GAS * calldataLength +
    perRequestGas * requests.length +
    perSiblingGas * siblings +
    perLatencyTipGas * latencyTips
  );
}
