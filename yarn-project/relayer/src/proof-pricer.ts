import { maxBigint, minBigint, sumBigint } from '@aztec-labs/foundation/bigint';
import { CheckpointNumber } from '@aztec-labs/foundation/branded-types';
import { compactArray, unique } from '@aztec-labs/foundation/collection';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { ProofSubmissionCost } from '@aztec-labs/stdlib/interfaces/server';

import { computeNetTip } from './call-assembler.js';
import { aztecToWei } from './call-price.js';
import type { ExpectedProof } from './expected-proofs.js';
import type { CanonicalL1State } from './l1-state.js';
import type { LatencyTip } from './latency-tips.js';
import type { RelayPublisherPool } from './publisher-pool.js';

/**
 * Gas of the transactions to the vault that a proof needs later. They are what the most expensive ones take with the gas
 * prices of Amsterdam, so that a proof never looks better than it is. With those of Prague they take less than half.
 */
export const VAULT_GAS = {
  /** To settle a request on its own, whose app and payee are new. */
  settle: 400_000n,
  /** To collect a balance for an address that has no AZTEC. */
  collect: 250_000n,
  /** To record a proof in a transaction of its own, even if it has to count the checkpoints of the epoch. */
  record: 350_000n,
} as const;

/** Most tips to count at a time, since each one can need a read of L1. The highest ones go first. */
const MAX_COUNTED_TIPS = 50;

/** A tip that the operator would collect if its proof won it, with what is left of it. */
export type CollectibleTip = { checkpoint: CheckpointNumber; /** In AZTEC base units. */ netAmount: bigint };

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
};

/** The state of L1 that the price of a proof depends on. */
export type ProofPricingState = Pick<
  CanonicalL1State,
  'nextBlock' | 'ethPerFeeAsset' | 'getVaultFunds' | 'getClaimable' | 'getTipFeeBps'
>;

export type ProofPricerDeps = {
  /** ID of the prover that makes the proofs. */
  proverId: EthAddress;
  /** Whether the relayer records proofs in the vault. */
  recordProofs: boolean;
  /** Most that the relayer pays per gas to settle, collect and record proofs, in wei. */
  maxGasPrice: bigint;
  pool: Pick<RelayPublisherPool, 'getFeeMarket'>;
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
   * @param submission - What the transaction with the proof can cost.
   */
  public async price(
    tips: LatencyTip[],
    provenTip: CheckpointNumber,
    submission: ProofSubmissionCost,
    state: ProofPricingState,
  ): Promise<ProofPrices> {
    const { recordProofs, maxGasPrice, pool } = this.deps;
    const { fees, maxFeePerGas } = await pool.getFeeMarket();
    const gasPrice = state.nextBlock.baseFee + fees.maxPriorityFeePerGas;
    // The relayer waits for this price to settle, however long it takes.
    const settlementGasPrice = minBigint(gasPrice, maxGasPrice);
    // A record cannot wait, so without it the vault never knows about the proof.
    const isRecorded = submission.recordsProof || (recordProofs && gasPrice <= minBigint(maxGasPrice, maxFeePerGas));
    const settlementCost = VAULT_GAS.settle * settlementGasPrice;
    const collectible = isRecorded
      ? await this.findCollectible(
          tips.filter(({ checkpoint }) => checkpoint > provenTip),
          settlementCost,
          state,
        )
      : [];

    const fixedCost =
      submission.gasLimit * submission.maxFeePerGas +
      (submission.recordsProof ? 0n : VAULT_GAS.record * gasPrice) +
      VAULT_GAS.collect * settlementGasPrice;
    const getOffer = (toCheckpoint: CheckpointNumber): ProofOffer => {
      const won = collectible.filter(({ checkpoint }) => checkpoint <= toCheckpoint);
      const income = aztecToWei(sumBigint(won.map(({ netAmount }) => netAmount)), state.ethPerFeeAsset);
      const cost = fixedCost + BigInt(won.length) * settlementCost;
      return Object.freeze({ toCheckpoint, income, cost, profit: income - cost, tips: won });
    };
    const ends = unique(collectible.map(({ checkpoint }) => checkpoint)).sort((a, b) => a - b);
    return { offers: ends.map(getOffer), getOffer };
  }

  /** Returns the tips that are worth more than their settlement and that the vault has the AZTEC for. */
  private async findCollectible(
    tips: LatencyTip[],
    settlementCost: bigint,
    state: ProofPricingState,
  ): Promise<CollectibleTip[]> {
    const { ethPerFeeAsset } = state;
    const isWorthIt = (amount: bigint) => aztecToWei(amount, ethPerFeeAsset) > settlementCost;
    const highest = tips
      .filter(({ amount }) => isWorthIt(amount))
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
      highest.map(({ checkpoint }, i) => {
        const netAmount = netAmounts[i];
        if (!isWorthIt(netAmount) || netAmount > available) {
          return undefined;
        }
        available -= netAmount;
        return { checkpoint, netAmount };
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
