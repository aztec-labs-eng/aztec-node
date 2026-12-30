import { minBigint } from '@aztec-labs/foundation/bigint';

import { MARGINAL_SETTLEMENT_GAS } from './gas_coefficients.js';

/** The gas prices of L1 that decide what a settlement is likely to cost, in wei per gas. */
export type SettlementPrices = {
  /** The base fee of now. Only matters without the historical one. */
  baseFee: bigint;
  /** Priority fee for settlement and collection, in wei per gas, as suggested by the L1 RPC. */
  settlementPriorityFee: bigint;
  /**
   * The low base fee that relayers wait for to settle: the 10th percentile of those of about a day. Undefined if it is not
   * known.
   */
  historicalBaseFee?: bigint;
};

/** Most that a relayer pays per gas to settle by default, in wei, with the priority fee. */
export const DEFAULT_MAX_SETTLEMENT_GAS_PRICE = 20n * 10n ** 9n;

/**
 * Returns what a relayer is likely to pay per gas to settle, in wei: the low base fee that it waits for, or the one of now
 * if that is not known, plus the settlement priority fee. This is an estimate. Relayers do not settle until they know the
 * low base fee.
 * @param maxGasPrice - Most that the relayer pays per gas to settle.
 */
export function computeSettlementGasPrice(
  { baseFee, settlementPriorityFee, historicalBaseFee }: SettlementPrices,
  maxGasPrice: bigint = DEFAULT_MAX_SETTLEMENT_GAS_PRICE,
): bigint {
  return minBigint((historicalBaseFee ?? baseFee) + settlementPriorityFee, maxGasPrice);
}

/** Returns what a request is likely to cost to settle, in wei. It is no limit: `computeMaxSettlementGas` gives one. */
export function computeSettlementCost(prices: SettlementPrices, maxGasPrice?: bigint): bigint {
  return MARGINAL_SETTLEMENT_GAS * computeSettlementGasPrice(prices, maxGasPrice);
}
