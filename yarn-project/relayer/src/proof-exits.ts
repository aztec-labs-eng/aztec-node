import type { BaseFeeHistory } from '@aztec-labs/ethereum/base-fee-history';
import { maxBigint, sumBigint } from '@aztec-labs/foundation/bigint';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';

import { type RelayPayment, computeProfit } from './call-price.js';
import { type ExitIncome, FEE_NOTICE_S, GUARD_GAS, type GuardedTerms, sumWeights, weighExits } from './guarded-plan.js';
import { type PlannedProof, landAfter } from './proof-plan.js';
import type { ProofPrices, ProofPricingState } from './proof-pricer.js';
import type { RelayPublisherPool } from './publisher-pool.js';
import { computeExecutionFees } from './relay-fees.js';
import { estimateSettlementCost } from './vault-costs.js';
import { type WaitingExits, estimateExitPrice } from './waiting-exits.js';

export type ProofExitsDeps = {
  waiting: Pick<WaitingExits, 'getAll'>;
  pool: Pick<RelayPublisherPool, 'getFeeMarket'>;
  baseFees: Pick<BaseFeeHistory, 'peekLowBaseFee'>;
  /** ID of the prover of the node. */
  proverId: EthAddress;
  /** Least that a proof and an execution have to earn, in wei. */
  minProfitWei: bigint;
  minExitProfitWei: bigint;
  /** Most that the relayer pays per gas to settle, in wei. */
  maxSettlementGasPrice: bigint;
  /** How many L1 accounts the relayer has, since each exit of a bundle needs its own. */
  accountCount: number;
  /** The part of what the exits are worth that counts to start a proof, above 0 and at most 1. */
  share: number;
};

const SHARE_PRECISION = 1_000_000;

/** Works out what the exits that a proof makes possible can pay for it. Signs and reserves nothing. */
export class ProofExits {
  constructor(private readonly deps: ProofExitsDeps) {}

  /**
   * Returns the exits that wait for a proof, with what they would earn in the next block if they use all the gas that their
   * requests pay for. There are none if the operator does not accept the price of gas.
   * @param includesBusy - Whether to have those that are in an offer now too.
   */
  public async getExits(
    state: ProofPricingState & RelayPayment['state'],
    includesBusy: boolean,
  ): Promise<ExitIncome[]> {
    const { waiting, pool } = this.deps;
    const [exits, market] = await Promise.all([waiting.getAll({ includesBusy }), pool.getFeeMarket()]);
    const { nextBlock } = state;
    if (exits.length === 0 || nextBlock.baseFee > market.maxFeePerGas) {
      return [];
    }
    const fees = computeExecutionFees(market, nextBlock.baseFee, []);
    const tipFees = await state.getTipFeesBps(exits.map(({ terms }) => terms.deadline));
    return exits.map(exit => {
      const { id, checkpoint, terms } = exit;
      const price = estimateExitPrice(exit, tipFees.get(terms.deadline)!, state, fees);
      const owed = price.gasPayment.aztec + terms.relayTip;
      const earnings = computeProfit(price, { cost: 0n });
      return { id: id.toString(), checkpoint, deadline: terms.deadline, owed, earnings };
    });
  }

  /**
   * Returns what decides whether some exits pay for a proof once others have landed, or undefined if it adds nothing then.
   * @param earlier - The proofs that can land before it.
   */
  public async getTerms(
    proof: PlannedProof,
    earlier: readonly PlannedProof[],
    prices: ProofPrices,
    state: ProofPricingState,
  ): Promise<GuardedTerms | undefined> {
    const { pool, baseFees, proverId, minProfitWei, minExitProfitWei, maxSettlementGasPrice } = this.deps;
    const { nextBlock } = state;
    const lastDeadline = nextBlock.timestamp + FEE_NOTICE_S;
    const tips = prices.tips.filter(({ deadline }) => deadline <= lastDeadline);
    const landing = landAfter({ ...proof, cost: 0n }, earlier, { ...prices, tips });
    if (!landing) {
      return undefined;
    }
    const { offer, provenBefore } = landing;
    const [market, vaultFunds, claimable] = await Promise.all([
      pool.getFeeMarket(),
      state.getVaultFunds(),
      state.getClaimable(proverId),
    ]);
    const spent = claimable + sumBigint(offer.tips.map(({ netAmount }) => netAmount));
    const settlement = { next: nextBlock.baseFee, low: baseFees.peekLowBaseFee() };
    return {
      provenBefore,
      offer,
      funds: maxBigint(vaultFunds - spent, 0n),
      collectionCost: prices.getFixedCost({ gasLimit: 0n, maxFeePerGas: 0n, recordsProof: true }),
      settlementCost: estimateSettlementCost(market, settlement, maxSettlementGasPrice).cost,
      minProfit: minProfitWei,
      minExitProfit: minExitProfitWei,
      lastDeadline,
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
}
