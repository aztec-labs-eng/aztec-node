import type { BaseFeeHistory } from '@aztec-labs/ethereum/base-fee-history';
import { maxBigint } from '@aztec-labs/foundation/bigint';
import type { CheckpointNumber } from '@aztec-labs/foundation/branded-types';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { subtractTipFee } from '@aztec-labs/relay-lib';
import type { ProofSubmissionCost } from '@aztec-labs/stdlib/interfaces/server';

import { aztecToWei } from './call-price.js';
import { readExecutionPayment } from './execution-payment.js';
import { type CanonicalL1State, getPriceBehindProposal } from './l1-state.js';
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
  | 'nextBlock'
  | 'ethPerFeeAsset'
  | 'getVaultFunds'
  | 'getClaimable'
  | 'getTipFeeBps'
  | 'getTipFeesBps'
  | 'getExecutor'
  | 'getReceipt'
>;

export type ProofPricerDeps = {
  /** ID of the prover that makes the proofs. */
  proverId: EthAddress;
  /** Whether what the vault pays to an address is for the operator. */
  isOurs: (address: EthAddress) => boolean;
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
   * Leaves out the tips that are not worth more than their settlement. Apart from the executions of the relayer, reads
   * the same from L1 however many tips there are.
   * @param tips - The tips that a proof could still win.
   * @param proven - Last checkpoint that L1 has proven, whose tips are won already.
   * @param feeAssetPriceModifier - What the checkpoint proposal in front of the proof changes the price of the fee asset
   *   by, in hundredths of a percent. Unset if the proof does not go behind one.
   */
  public async price(
    tips: LatencyTip[],
    proven: CheckpointNumber,
    state: ProofPricingState,
    feeAssetPriceModifier?: bigint,
  ): Promise<ProofPrices> {
    const { proverId, isOurs, maxGasPrice, pool, baseFees: history } = this.deps;
    const { nextBlock } = state;
    const ethPerFeeAsset = getPriceBehindProposal(state.ethPerFeeAsset, feeAssetPriceModifier);
    const market = await pool.getFeeMarket();
    const baseFees = { next: nextBlock.baseFee, low: history.peekLowBaseFee() };
    const { cost: costPerSettlement } = estimateSettlementCost(market, baseFees, maxGasPrice);
    const collectionCost = VAULT_GAS.collect.most * computeSettlementGasPrice(market, baseFees, maxGasPrice);
    const getFixedCost = ({ gasLimit, maxFeePerGas }: ProofSubmissionCost) => gasLimit * maxFeePerGas + collectionCost;

    const open = tips.filter(({ checkpoint }) => checkpoint > proven);
    if (open.length === 0) {
      return { proven, tips: [], funds: 0n, getFixedCost };
    }
    const [funds, owed, fees, payments] = await Promise.all([
      state.getVaultFunds(),
      state.getClaimable(proverId),
      state.getTipFeesBps(open.map(({ deadline }) => deadline)),
      Promise.all(
        open.map(
          ({ id, execution }) =>
            execution && readExecutionPayment(Fr.fromHexString(id), execution, state, ethPerFeeAsset),
        ),
      ),
    ]);
    const collectible = open
      .map(({ id, checkpoint, amount, deadline }, i): CollectibleTip => {
        const netAmount = subtractTipFee(amount, fees.get(deadline)!);
        const income = aztecToWei(netAmount, ethPerFeeAsset);
        const payment = payments[i];
        // The relayer settles those in any case, for what it earned with the execution.
        const isPaidAnyway = payment !== undefined && isOurs(payment.payee) && payment.amount > costPerSettlement;
        return { id, checkpoint, deadline, netAmount, income, settlementCost: isPaidAnyway ? 0n : costPerSettlement };
      })
      .filter(({ income, settlementCost }) => income > settlementCost);
    return { proven, tips: collectible, funds: maxBigint(funds - owed, 0n), getFixedCost };
  }
}
