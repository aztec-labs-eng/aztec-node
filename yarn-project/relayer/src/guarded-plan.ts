import { MAX_FEE_ASSET_PRICE_MODIFIER_BPS, type SUBMISSION_GUARD_ABI } from '@aztec-labs/ethereum/contracts';
import { MAX_BUNDLE_EXITS } from '@aztec-labs/ethereum/private-bundles';
import { maxBigint, sumBigint } from '@aztec-labs/foundation/bigint';
import type { CheckpointNumber } from '@aztec-labs/foundation/branded-types';
import { maxBy } from '@aztec-labs/foundation/collection';
import { MIN_ETH_PER_FEE_ASSET } from '@aztec-labs/stdlib/gas';
import type { ContractFunctionArgs } from 'viem';

import { aztecToWei } from './call-price.js';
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

/** The executor can pay a little less in the block than in the simulation, if the price of AZTEC goes up in between. */
const PAYMENT_MARGIN_BPS = 1000n;

const BPS = 10_000n;

/** What an execution earns at least, and costs at most. */
export type ExitIncome = Readonly<{
  /** ID of its request. */
  id: string;
  checkpoint: CheckpointNumber;
  /** In seconds. */
  deadline: bigint;
  /** What the vault pays for it at most, in AZTEC base units. */
  owed: bigint;
  /** What the executor has to charge for the gas at least, in AZTEC base units. */
  minGasPayment: bigint;
  /** What is left of the relay tip after the fee of the protocol, in AZTEC base units. */
  netRelayTip: bigint;
  /** All the gas of its transaction, at the highest price that it can have, in wei. */
  maxCost: bigint;
}>;

/** What decides whether some exits pay for a proof, as of an L1 block. Amounts are in wei unless they say otherwise. */
export type GuardedTerms = Readonly<{
  /** Last checkpoint that is proven before this proof. */
  provenBefore: CheckpointNumber;
  /** The lowest price of AZTEC that the block can have, with which all is priced. */
  ethPerFeeAsset: bigint;
  /** The latency tips that the proof wins without any exit, at that price. */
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
  /** Returns when the earliest other proof that covers a checkpoint is expected on L1, in seconds. */
  getOtherProofTime: (checkpoint: CheckpointNumber) => bigint;
}>;

/** The gas limits and the price of the two transactions of the prover. */
export type GuardedProofGas = { proof: bigint; check: bigint; maxFeePerGas: bigint };

/** An execution, and how much of what it earns can pay for the proof, in wei. */
export type WeighedExit<T extends ExitIncome = ExitIncome> = {
  exit: T;
  /** What it earns at least, once it is settled. */
  income: bigint;
  weight: bigint;
};

/** Returns the lowest price of AZTEC that an L1 block can have after another, which takes one checkpoint proposal. */
export function computeLowestPrice(ethPerFeeAsset: bigint): bigint {
  return maxBigint((ethPerFeeAsset * (BPS - MAX_FEE_ASSET_PRICE_MODIFIER_BPS)) / BPS, MIN_ETH_PER_FEE_ASSET);
}

/** Returns the least that an execution has to be paid in the block for some payment in a simulation. */
export function computeMinGasPayment(gasPayment: bigint): bigint {
  return (gasPayment * (BPS - PAYMENT_MARGIN_BPS)) / BPS;
}

/**
 * Returns the exits that can pay for a proof, the ones with the highest weights first, and no more than fit in a plan. Those
 * are the ones that earn enough by themselves, and that would be lost without this proof: their deadlines are before any
 * other proof of their checkpoint. What the operator wants to earn with each one does not count for the proof.
 */
export function weighExits<T extends ExitIncome>(exits: readonly T[], terms: GuardedTerms): WeighedExit<T>[] {
  const { provenBefore, offer, ethPerFeeAsset, settlementCost, minExitProfit, lastDeadline, getOtherProofTime } = terms;
  // Their settlement is in the offer.
  const settled = new Set(offer.tips.map(({ id }) => id));
  let { funds } = terms;
  return exits
    .filter(({ checkpoint, deadline }) => {
      const isNew = checkpoint > provenBefore && checkpoint <= offer.toCheckpoint;
      return isNew && deadline <= lastDeadline && deadline < getOtherProofTime(checkpoint);
    })
    .map(exit => {
      const { id, minGasPayment, netRelayTip, maxCost } = exit;
      const paid = aztecToWei(minGasPayment, ethPerFeeAsset) + aztecToWei(netRelayTip, ethPerFeeAsset);
      const income = paid - maxCost - (settled.has(id) ? 0n : settlementCost);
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
