import { maxBigint, sumBigint } from '@aztec-labs/foundation/bigint';
import { CheckpointNumber } from '@aztec-labs/foundation/branded-types';
import { compactArray, unique } from '@aztec-labs/foundation/collection';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { ProofSubmissionCost } from '@aztec-labs/stdlib/interfaces/server';

import type { BaseFeeHistory } from './base-fee-history.js';
import { computeNetTip } from './call-assembler.js';
import { aztecToWei } from './call-price.js';
import type { ExpectedProof } from './expected-proofs.js';
import type { CanonicalL1State } from './l1-state.js';
import type { LatencyTip } from './latency-tips.js';
import type { RelayPublisherPool } from './publisher-pool.js';
import { VAULT_GAS, computeSettlementGasPrice, estimateSettlementCost } from './vault-costs.js';

/** Most tips to count at a time, since each one can need a read of L1. The highest ones go first. */
const MAX_COUNTED_TIPS = 50;

/** A tip that the operator would collect if its proof won it, with what is left of it. */
export type CollectibleTip = {
  checkpoint: CheckpointNumber;
  /** In AZTEC base units. */
  netAmount: bigint;
  /** What it takes to settle its request, in wei. */
  settlementCost: bigint;
};

/** What a proof up to a checkpoint would pay, in wei. */
export type ProofOffer = Readonly<{
  toCheckpoint: CheckpointNumber;
  /** What the operator gets of the tips. */
  income: bigint;
  /** What the transaction with the proof can cost at most, plus what it takes to collect the tips. */
  cost: bigint;
  profit: bigint;
  tips: readonly CollectibleTip[];
}>;

/** What proofs would pay on an L1 block. */
export type ProofPrices = {
  /** Offers for the checkpoints of the tips. The earlier ones go first. */
  offers: ProofOffer[];
  /** Returns what a proof up to any other checkpoint would pay. */
  getOffer: (toCheckpoint: CheckpointNumber) => ProofOffer;
  /**
   * Returns the fewest checkpoints that a proof has to add to the proven ones to earn a profit, whoever proves the others
   * first and wins their tips. With any more it earns it too. Returns undefined if it does not even with all of them.
   */
  getMinimumNew: (toCheckpoint: CheckpointNumber, minProfit: bigint) => number | undefined;
};

/** The state of L1 that the price of a proof depends on. */
export type ProofPricingState = Pick<
  CanonicalL1State,
  'nextBlock' | 'ethPerFeeAsset' | 'getVaultFunds' | 'getClaimable' | 'getTipFeeBps'
>;

export type ProofPricerDeps = {
  /** ID of the prover that makes the proofs. */
  proverId: EthAddress;
  /** Most that the relayer pays per gas to settle and collect, in wei. */
  maxGasPrice: bigint;
  pool: Pick<RelayPublisherPool, 'getFeeMarket'>;
  baseFees: Pick<BaseFeeHistory, 'peekLowBaseFee'>;
};

/**
 * Computes what the operator would earn with proofs of the first checkpoints of an epoch. Counts each tip and each cost
 * once, and only the tips that the operator can collect. Everything else about a proof is worth nothing here, such as the
 * requests that could be executed after it, the reward of the rollup, and the work of the prover.
 */
export class ProofPricer {
  constructor(private readonly deps: ProofPricerDeps) {}

  /**
   * @param tips - The tips whose deadline leaves enough time for the proof.
   * @param provenTip - Last checkpoint that will be proven before, whose tips others win or are won already.
   * @param submission - What the transaction with the proof can cost. No tip counts unless it also records the proof.
   */
  public async price(
    tips: LatencyTip[],
    provenTip: CheckpointNumber,
    submission: ProofSubmissionCost,
    state: ProofPricingState,
  ): Promise<ProofPrices> {
    const { maxGasPrice, pool, baseFees: history } = this.deps;
    const market = await pool.getFeeMarket();
    const baseFees = { next: state.nextBlock.baseFee, low: history.peekLowBaseFee() };
    // The vault only pays a tip if it learns of the proof in time, and nothing else is sure to tell it.
    const collectible = submission.recordsProof
      ? await this.findCollectible(
          tips.filter(({ checkpoint }) => checkpoint > provenTip),
          estimateSettlementCost(market, baseFees, maxGasPrice).cost,
          state,
        )
      : [];

    const fixedCost =
      submission.gasLimit * submission.maxFeePerGas +
      VAULT_GAS.collect.most * computeSettlementGasPrice(market, baseFees, maxGasPrice);
    const getOfferFrom = (fromCheckpoint: number, toCheckpoint: CheckpointNumber): ProofOffer => {
      const won = collectible.filter(({ checkpoint }) => checkpoint >= fromCheckpoint && checkpoint <= toCheckpoint);
      const income = aztecToWei(sumBigint(won.map(({ netAmount }) => netAmount)), state.ethPerFeeAsset);
      const cost = fixedCost + sumBigint(won.map(({ settlementCost }) => settlementCost));
      return Object.freeze({ toCheckpoint, income, cost, profit: income - cost, tips: won });
    };
    const getOffer = (toCheckpoint: CheckpointNumber) => getOfferFrom(provenTip + 1, toCheckpoint);
    const ends = unique(collectible.map(({ checkpoint }) => checkpoint)).sort((a, b) => a - b);
    const getMinimumNew = (toCheckpoint: CheckpointNumber, minProfit: bigint) => {
      // Each tip is worth more than its settlement, so the profit only grows with more checkpoints.
      const start = ends.findLast(
        checkpoint => checkpoint <= toCheckpoint && getOfferFrom(checkpoint, toCheckpoint).profit >= minProfit,
      );
      return start === undefined ? undefined : toCheckpoint - start + 1;
    };
    return { offers: ends.map(getOffer), getOffer, getMinimumNew };
  }

  /** Returns the tips that are worth more than their settlement and that the vault has the AZTEC for. */
  private async findCollectible(
    tips: LatencyTip[],
    costPerSettlement: bigint,
    state: ProofPricingState,
  ): Promise<CollectibleTip[]> {
    const { ethPerFeeAsset } = state;
    // What the relayer executed already had to earn enough for its settlement too.
    const getSettlementCost = ({ isExecuted }: LatencyTip) => (isExecuted ? 0n : costPerSettlement);
    const isWorthIt = (tip: LatencyTip, amount: bigint) => aztecToWei(amount, ethPerFeeAsset) > getSettlementCost(tip);
    const highest = tips
      .filter(tip => isWorthIt(tip, tip.amount))
      .sort((a, b) => (a.amount === b.amount ? a.checkpoint - b.checkpoint : a.amount > b.amount ? -1 : 1))
      .slice(0, MAX_COUNTED_TIPS);
    if (highest.length === 0) {
      return [];
    }
    const [funds, owed, ...netAmounts] = await Promise.all([
      state.getVaultFunds(),
      state.getClaimable(this.deps.proverId),
      ...highest.map(({ amount, deadline }) => computeNetTip(amount, deadline, state)),
    ]);
    let available = maxBigint(funds - owed, 0n);
    return compactArray(
      highest.map((tip, i) => {
        const netAmount = netAmounts[i];
        if (!isWorthIt(tip, netAmount) || netAmount > available) {
          return undefined;
        }
        available -= netAmount;
        return { checkpoint: tip.checkpoint, netAmount, settlementCost: getSettlementCost(tip) };
      }),
    );
  }
}

/**
 * Returns the last checkpoint that will be proven before a proof, if all the proofs that land before it work. A proof only
 * counts if it follows from the ones before it.
 * @param proven - The last checkpoint that is proven on L1.
 * @param earlier - The proofs of the node that land before. The ones that end at an earlier checkpoint go first.
 */
export function projectProvenTip(
  proven: CheckpointNumber,
  earlier: Pick<ExpectedProof, 'fromCheckpoint' | 'toCheckpoint'>[],
): CheckpointNumber {
  return earlier.reduce(
    (tip, { fromCheckpoint, toCheckpoint }) => (fromCheckpoint <= tip + 1 && toCheckpoint > tip ? toCheckpoint : tip),
    proven,
  );
}
