import { maxBigint } from '@aztec-labs/foundation/bigint';
import type { CheckpointNumber } from '@aztec-labs/foundation/branded-types';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { ProofSubmissionCost } from '@aztec-labs/stdlib/interfaces/server';

import type { BaseFeeHistory } from './base-fee-history.js';
import { subtractTipFee } from './call-assembler.js';
import { aztecToWei } from './call-price.js';
import type { CanonicalL1State } from './l1-state.js';
import type { LatencyTip } from './latency-tips.js';
import type { CollectibleTip, TipMarket } from './proof-plan.js';
import type { RelayPublisherPool } from './publisher-pool.js';
import { VAULT_GAS, computeSettlementGasPrice, estimateSettlementCost } from './vault-costs.js';

/** What there is to win with proofs on an L1 block, and what each one costs. */
export type ProofPrices = TipMarket &
  Readonly<{
    /** Returns what a proof costs at most without the settlement of its tips, in wei. */
    getFixedCost: (submission: ProofSubmissionCost) => bigint;
  }>;

/** The state of L1 that the price of a proof depends on. */
export type ProofPricingState = Pick<
  CanonicalL1State,
  'nextBlock' | 'ethPerFeeAsset' | 'getVaultFunds' | 'getClaimable' | 'getTipFeesBps'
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
 * Computes what the operator would get for each latency tip, and what it takes to get it. Everything else about a proof
 * counts as zero, such as the requests that could be executed after it, the reward of the rollup, and the proving itself.
 */
export class ProofPricer {
  constructor(private readonly deps: ProofPricerDeps) {}

  /**
   * Leaves out the tips that are not worth more than their settlement. Reads the same from L1 however many tips there are.
   * @param tips - The tips that a proof could still win.
   * @param proven - Last checkpoint that L1 has proven, whose tips are won already.
   */
  public async price(tips: LatencyTip[], proven: CheckpointNumber, state: ProofPricingState): Promise<ProofPrices> {
    const { proverId, maxGasPrice, pool, baseFees: history } = this.deps;
    const { nextBlock, ethPerFeeAsset } = state;
    const market = await pool.getFeeMarket();
    const baseFees = { next: nextBlock.baseFee, low: history.peekLowBaseFee() };
    const { cost: costPerSettlement } = estimateSettlementCost(market, baseFees, maxGasPrice);
    const collectionCost = VAULT_GAS.collect.most * computeSettlementGasPrice(market, baseFees, maxGasPrice);
    const getFixedCost = ({ gasLimit, maxFeePerGas }: ProofSubmissionCost) => gasLimit * maxFeePerGas + collectionCost;

    const open = tips.filter(({ checkpoint }) => checkpoint > proven);
    if (open.length === 0) {
      return { proven, tips: [], funds: 0n, getFixedCost };
    }
    const [funds, owed, fees] = await Promise.all([
      state.getVaultFunds(),
      state.getClaimable(proverId),
      state.getTipFeesBps(open.map(({ deadline }) => deadline)),
    ]);
    const collectible = open
      .map(({ id, checkpoint, amount, deadline, isExecuted }): CollectibleTip => {
        const netAmount = subtractTipFee(amount, fees.get(deadline)!);
        const income = aztecToWei(netAmount, ethPerFeeAsset);
        // What the relayer executed already had to earn enough for its settlement too.
        return { id, checkpoint, deadline, netAmount, income, settlementCost: isExecuted ? 0n : costPerSettlement };
      })
      .filter(({ income, settlementCost }) => income > settlementCost);
    return { proven, tips: collectible, funds: maxBigint(funds - owed, 0n), getFixedCost };
  }
}
