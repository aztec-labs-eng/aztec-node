import { maxBigint, minBigint, sumBigint } from '@aztec-labs/foundation/bigint';
import type { EpochNumber } from '@aztec-labs/foundation/branded-types';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { computeGasPayment } from '@aztec-labs/relay-lib';
import type { L2BlockSource } from '@aztec-labs/stdlib/block';
import { getTimestampRangeForEpoch } from '@aztec-labs/stdlib/epoch-helpers';

import type { BaseFeeHistory } from './base-fee-history.js';
import { subtractTipFee } from './call-assembler.js';
import { aztecToWei } from './call-price.js';
import {
  type ExitIncome,
  FEE_NOTICE_S,
  GUARD_GAS,
  type GuardedTerms,
  computeLowestPrice,
  computeMinGasPayment,
  sumWeights,
  weighExits,
} from './guarded-plan.js';
import { type PlannedProof, type ProofSchedule, landAfter } from './proof-plan.js';
import type { ProofPrices, ProofPricingState } from './proof-pricer.js';
import type { RelayPublisherPool } from './publisher-pool.js';
import { computeRelayFees } from './relay-fees.js';
import { estimateSettlementCost } from './vault-costs.js';
import type { WaitingExits } from './waiting-exits.js';

export type ProofExitsDeps = {
  waiting: Pick<WaitingExits, 'getAll'>;
  pool: Pick<RelayPublisherPool, 'getFeeMarket'>;
  baseFees: Pick<BaseFeeHistory, 'peekLowBaseFee'>;
  blockSource: Pick<L2BlockSource, 'getL1Constants'>;
  /** ID of the prover of the node. */
  proverId: EthAddress;
  /** Least that a proof and an execution have to earn, in wei. */
  minProfitWei: bigint;
  minExitProfitWei: bigint;
  /** Most that the relayer pays per gas to settle, in wei. */
  maxSettlementGasPrice: bigint;
  /** The time that the prover needs for a proof, in seconds. */
  provingTimeS: number;
  /** How many L1 accounts the relayer has, since each exit of a bundle needs its own. */
  accountCount: number;
  /** The part of what the exits are worth that counts to start a proof, above 0 and at most 1. */
  share: number;
};

type Proof = PlannedProof & { epoch: EpochNumber };

const SHARE_PRECISION = 1_000_000;

/** Works out what the exits that a proof makes possible can pay for it. Signs and reserves nothing. */
export class ProofExits {
  constructor(private readonly deps: ProofExitsDeps) {}

  /**
   * Returns the exits that wait for a proof, with what they would earn in the next block according to what their requests
   * say. Those that nobody would execute at these prices are left out.
   * @param includesBusy - Whether to have those that are in an offer now too.
   */
  public async getExits(state: ProofPricingState, includesBusy: boolean): Promise<ExitIncome[]> {
    const { waiting, pool } = this.deps;
    const [exits, market] = await Promise.all([waiting.getAll({ includesBusy }), pool.getFeeMarket()]);
    const { nextBlock, ethPerFeeAsset } = state;
    if (exits.length === 0 || nextBlock.baseFee > market.maxFeePerGas) {
      return [];
    }
    const { maxFeePerGas, maxPriorityFeePerGas } = computeRelayFees(market, nextBlock.baseFee, []);
    const gasPrice = minBigint(maxFeePerGas, nextBlock.baseFee + maxPriorityFeePerGas);
    const tipFees = await state.getTipFeesBps(exits.map(({ terms }) => terms.deadline));
    return exits.map(({ id, terms, gasLimit, checkpoint }) => {
      const gasPayment = computeGasPayment({
        ...terms,
        ...{ reimbursableGas: terms.maxTotalGasLimit, gasPrice, baseFee: nextBlock.baseFee, ethPerFeeAsset },
      });
      return {
        id: id.toString(),
        checkpoint,
        deadline: terms.deadline,
        owed: gasPayment + terms.relayTip,
        minGasPayment: computeMinGasPayment(gasPayment),
        netRelayTip: subtractTipFee(terms.relayTip, tipFees.get(terms.deadline)!),
        maxCost: gasLimit * maxFeePerGas,
      };
    });
  }

  /**
   * Returns what decides whether some exits pay for a proof once others have landed, or undefined if it adds nothing then.
   * @param earlier - The proofs that can land before it.
   */
  public async getTerms(
    proof: Proof,
    earlier: readonly PlannedProof[],
    schedule: ProofSchedule,
    prices: ProofPrices,
    state: ProofPricingState,
  ): Promise<GuardedTerms | undefined> {
    const { pool, baseFees, proverId, minProfitWei, minExitProfitWei, maxSettlementGasPrice } = this.deps;
    const { nextBlock } = state;
    const lastDeadline = nextBlock.timestamp + FEE_NOTICE_S;
    const ethPerFeeAsset = computeLowestPrice(state.ethPerFeeAsset);
    const tips = prices.tips
      .filter(({ deadline }) => deadline <= lastDeadline)
      .map(tip => ({ ...tip, income: aztecToWei(tip.netAmount, ethPerFeeAsset) }))
      .filter(({ income, settlementCost }) => income > settlementCost);
    const landing = landAfter({ ...proof, cost: 0n }, earlier, { ...prices, tips });
    if (!landing) {
      return undefined;
    }
    const { offer, provenBefore } = landing;
    const [market, vaultFunds, claimable, getOtherProofTime] = await Promise.all([
      pool.getFeeMarket(),
      state.getVaultFunds(),
      state.getClaimable(proverId),
      this.getProofTimes(proof, schedule, state),
    ]);
    const spent = claimable + sumBigint(offer.tips.map(({ netAmount }) => netAmount));
    const settlement = { next: nextBlock.baseFee, low: baseFees.peekLowBaseFee() };
    return {
      provenBefore,
      ethPerFeeAsset,
      offer,
      funds: maxBigint(vaultFunds - spent, 0n),
      collectionCost: prices.getFixedCost({ gasLimit: 0n, maxFeePerGas: 0n, recordsProof: true }),
      settlementCost: estimateSettlementCost(market, settlement, maxSettlementGasPrice).cost,
      minProfit: minProfitWei,
      minExitProfit: minExitProfitWei,
      lastDeadline,
      getOtherProofTime,
    };
  }

  /** Returns how much the exits lower the cost of a proof, in wei, with the gas that it takes to depend on them. */
  public getContribution(
    exits: readonly ExitIncome[],
    { landsAt }: PlannedProof,
    terms: GuardedTerms,
    maxFeePerGas: bigint,
  ): bigint {
    const inTime = exits.filter(({ deadline }) => deadline >= landsAt);
    const paying = weighExits(inTime, terms).slice(0, this.deps.accountCount);
    return sumWeights(paying) - GUARD_GAS * maxFeePerGas;
  }

  /** Returns the part of what exits contribute that counts to start a proof, since others can win them until it is done. */
  public discount(contribution: bigint, maxFeePerGas: bigint): bigint {
    const guardCost = GUARD_GAS * maxFeePerGas;
    const share = BigInt(Math.floor(this.deps.share * SHARE_PRECISION));
    return ((contribution + guardCost) * share) / BigInt(SHARE_PRECISION) - guardCost;
  }

  /**
   * Returns when the checkpoints of the epoch of a proof are expected to be proven without it. That is by the proof of the
   * whole epoch, if none that was sent, that the prover has to make or that pays by itself is before.
   */
  private async getProofTimes(proof: Proof, schedule: ProofSchedule, { nextBlock }: ProofPricingState) {
    const constants = await this.deps.blockSource.getL1Constants();
    const [, epochEnd] = getTimestampRangeForEpoch(proof.epoch, constants);
    const now = nextBlock.timestamp;
    const epochTime = maxBigint(now, epochEnd + BigInt(Math.ceil(this.deps.provingTimeS)));
    const others = [
      ...schedule.first.map(other => ({ other, time: now })),
      // One that the prover makes before the epoch is over is not of the whole epoch, and nobody knows when it is done.
      ...schedule.mandatory.map(other => ({ other, time: epochEnd < now ? epochTime : now })),
      ...schedule.optional
        .filter(({ key }) => key !== proof.key)
        .map(other => ({ other, time: maxBigint(now, other.landsAt) })),
    ];
    return (checkpoint: number): bigint =>
      minBigint(
        epochTime,
        ...others
          .filter(({ other }) => other.fromCheckpoint <= checkpoint && checkpoint <= other.toCheckpoint)
          .map(({ time }) => time),
      );
  }
}
