import type { SUBMISSION_GUARD_ABI } from '@aztec-labs/ethereum/contracts';
import { MAX_BUNDLE_EXITS } from '@aztec-labs/ethereum/private-bundles';
import { sumBigint } from '@aztec-labs/foundation/bigint';
import type { CheckpointNumber } from '@aztec-labs/foundation/branded-types';
import { maxBy } from '@aztec-labs/foundation/collection';
import type { ContractFunctionArgs } from 'viem';

import type { ProofOffer } from './proof-plan.js';

/** What the submission guard takes, for the proof and for its check. */
export type SubmissionPlan = ContractFunctionArgs<typeof SUBMISSION_GUARD_ABI, 'view', 'assertTips'>[0];

/**
 * Time before a deadline from which the vault does not change the fee that it takes from tips with that deadline. What is
 * priced for the block of a plan has to end before that, since the guard does not look at the fee.
 */
export const FEE_NOTICE_S = 7n * 24n * 3600n;

/** Gas that a plan adds to a proof, for the guard and for the check, before a simulation says how much it is. */
export const GUARD_GAS = 350_000n;

/**
 * The executor can charge a little less in the block than in the simulation, if the price of AZTEC goes up or the call
 * takes less gas. The execution then earns the same in ETH.
 */
const PAYMENT_MARGIN_BPS = 1000n;

const BPS = 10_000n;

/** What an execution would earn. */
export type ExitIncome = Readonly<{
  /** ID of its request. */
  id: string;
  checkpoint: CheckpointNumber;
  /** In seconds. */
  deadline: bigint;
  /** What the vault pays for it, with the fee of the protocol, in AZTEC base units. */
  owed: bigint;
  /** What it earns before its settlement, in wei. The payment for the gas and the cost are for the same gas. */
  earnings: bigint;
}>;

/** What decides whether some exits pay for a proof, as of an L1 block. Amounts are in wei unless they say otherwise. */
export type GuardedTerms = Readonly<{
  /** Last checkpoint that is proven before this proof. */
  provenBefore: CheckpointNumber;
  /** The latency tips that the proof wins without any exit. */
  offer: ProofOffer;
  /** What the vault has for the exits, in AZTEC base units. */
  funds: bigint;
  /** What it costs to collect the tips. */
  collectionCost: bigint;
  /** What it costs to settle a request. */
  settlementCost: bigint;
  /** What the operator wants to earn with the proof. */
  minProfit: bigint;
  /** What the operator wants to earn with each execution. */
  minExitProfit: bigint;
  /** The last deadline that an exit or a tip can have. */
  lastDeadline: bigint;
}>;

/** The gas limits and the price of the two transactions of the prover. */
export type GuardedProofGas = { proof: bigint; check: bigint; maxFeePerGas: bigint };

/** An execution, and how much of what it earns can pay for the proof, in wei. */
export type WeighedExit<T extends ExitIncome = ExitIncome> = {
  exit: T;
  /** What it earns once it is settled. */
  income: bigint;
  weight: bigint;
};

/** Returns the least that an execution has to be paid in the block for some payment in a simulation. */
export function computeMinGasPayment(gasPayment: bigint): bigint {
  return (gasPayment * (BPS - PAYMENT_MARGIN_BPS)) / BPS;
}

/** Returns whether a proof makes an exit possible that was not before, and the fee of its tip is known. */
export function canPayForProof(
  { checkpoint, deadline }: Pick<ExitIncome, 'checkpoint' | 'deadline'>,
  { provenBefore, offer, lastDeadline }: GuardedTerms,
): boolean {
  return checkpoint > provenBefore && checkpoint <= offer.toCheckpoint && deadline <= lastDeadline;
}

/**
 * Returns the exits that can pay for a proof, the ones with the highest weights first, and no more than fit in a plan. Those
 * are the ones that this proof is the first to make possible and that earn enough by themselves, also if they could wait
 * for a later proof. What the operator wants to earn with each one does not count for the proof.
 */
export function weighExits<T extends ExitIncome>(exits: readonly T[], terms: GuardedTerms): WeighedExit<T>[] {
  const { offer, settlementCost, minExitProfit } = terms;
  // Their settlement is in the offer.
  const settled = new Set(offer.tips.map(({ id }) => id));
  let { funds } = terms;
  return exits
    .filter(exit => canPayForProof(exit, terms))
    .map(exit => {
      const income = exit.earnings - (settled.has(exit.id) ? 0n : settlementCost);
      return { exit, income, weight: income - minExitProfit };
    })
    .filter(({ weight }) => weight > 0n)
    .sort((a, b) => (a.weight === b.weight ? 0 : a.weight > b.weight ? -1 : 1))
    .filter(({ exit: { owed } }) => {
      const isFunded = owed <= funds;
      funds -= isFunded ? owed : 0n;
      return isFunded;
    })
    .slice(0, MAX_BUNDLE_EXITS);
}

/** Returns what the exits have to add to the latency tips for a proof to pay, in wei. */
export function computeNeeded(
  { offer, collectionCost, minProfit }: GuardedTerms,
  { proof, check, maxFeePerGas }: GuardedProofGas,
): bigint {
  const settlements = sumBigint(offer.tips.map(({ settlementCost }) => settlementCost));
  return (proof + check) * maxFeePerGas + collectionCost + minProfit - (offer.income - settlements);
}

export function sumWeights(exits: readonly WeighedExit[]): bigint {
  return sumBigint(exits.map(({ weight }) => weight));
}

/**
 * Leaves out exits until the others fit, those that earn the least first, as long as the others are enough.
 * @param tryToFit - Returns undefined for exits that do not fit.
 */
export async function fitExits<E extends WeighedExit, T>(
  exits: readonly E[],
  needed: bigint,
  tryToFit: (exits: readonly E[]) => Promise<T | undefined>,
): Promise<{ exits: readonly E[]; result: T } | undefined> {
  if (sumWeights(exits) < needed) {
    return undefined;
  }
  const result = await tryToFit(exits);
  if (result !== undefined) {
    return { exits, result };
  }
  const spare = sumWeights(exits) - needed;
  const least = maxBy(
    exits.filter(({ weight }) => weight <= spare),
    ({ income }) => -income,
  );
  return (
    least &&
    (await fitExits(
      exits.filter(exit => exit !== least),
      needed,
      tryToFit,
    ))
  );
}
