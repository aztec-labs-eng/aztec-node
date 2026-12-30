import { minBigint } from '@aztec-labs/foundation/bigint';
import {
  MARGINAL_SETTLEMENT_GAS,
  MAX_OUTER_GAS_LIMIT,
  computeSettlementGasPrice as computeGasPrice,
} from '@aztec-labs/relay-lib';

import type { L1FeeMarket } from './publisher-pool.js';

/**
 * Gas of the transactions to the vault, to decide what is worth it before one can be simulated.
 * - `most` is what the most expensive ones take with the gas prices of Amsterdam, so that nothing looks better than it is.
 *   With those of Prague they take less than half.
 * - `marginal` is a bit more than what a request alone takes with those prices, if its app and its payee were paid before.
 *   Each one of many takes less. A new payee or a latency tip takes more, and the simulation of the batch then decides if
 *   it is worth it.
 * - `least` is less than what any of them takes, so whoever does not pay for it is not worth a simulation.
 */
export const VAULT_GAS = {
  /** What a request adds to a batch. */
  settle: { least: 40_000n, marginal: MARGINAL_SETTLEMENT_GAS },
  /** To collect a balance, up to one for an address that has no AZTEC. */
  collect: { least: 30_000n, most: 250_000n },
} as const;

/**
 * The vault looks for a cheaper way to record a proof only if it has this much gas left, and transactions need more gas
 * than what they are charged for, since the refunds come at the end.
 */
const SPARE_GAS = 350_000n;

/** What it will cost to settle a request once its payment is proven. */
export type SettlementCost = Readonly<{
  gas: bigint;
  /** In wei. */
  cost: bigint;
  /** Current base fee above which the cost does not go up, since the relayer waits for cheaper gas. */
  maxBaseFee: bigint;
}>;

/** Separate settlement cost for an atomic execution, which settles in the same transaction. */
export const ZERO_SETTLEMENT_COST: SettlementCost = Object.freeze({ gas: 0n, cost: 0n, maxBaseFee: 0n });

/** The base fees that say what the relayer will pay to settle and collect, in wei. */
export type SettlementBaseFees = {
  /** The one of the next L1 block. */
  next: bigint;
  /** The most that the relayer waits for, or undefined if it does not know it now. */
  low: bigint | undefined;
};

/**
 * Returns what the relayer expects to pay per gas to settle and collect, in wei. That is with the base fee that it waits
 * for, however long that takes, or with the one of the next L1 block if it does not know it. Never more than what the
 * operator accepts.
 * @param maxGasPrice - Most that the operator pays per gas for transactions to the vault, in wei.
 */
export function computeSettlementGasPrice(
  market: Pick<L1FeeMarket, 'settlementPriorityFee' | 'maxFeePerGas'>,
  { next, low }: SettlementBaseFees,
  maxGasPrice: bigint,
): bigint {
  return computeGasPrice(
    {
      baseFee: next,
      settlementPriorityFee: market.settlementPriorityFee,
      historicalBaseFee: low,
    },
    minBigint(market.maxFeePerGas, maxGasPrice),
  );
}

/** Estimates what one more request adds to what the relayer pays to settle. */
export function estimateSettlementCost(
  market: Pick<L1FeeMarket, 'settlementPriorityFee' | 'maxFeePerGas'>,
  baseFees: SettlementBaseFees,
  maxGasPrice: bigint,
): SettlementCost {
  const gas = VAULT_GAS.settle.marginal;
  const highest = minBigint(market.maxFeePerGas, maxGasPrice) - market.settlementPriorityFee;
  return Object.freeze({
    gas,
    cost: gas * computeSettlementGasPrice(market, baseFees, maxGasPrice),
    maxBaseFee: baseFees.low === undefined ? highest : 0n,
  });
}

/**
 * Returns the least gas that a request can take in a batch.
 * @param gasUsed - What it takes in a transaction of its own.
 */
export function computeLeastBatchShare(gasUsed: bigint): bigint {
  return gasUsed / 2n;
}

/** Returns the gas limit for a transaction to the vault that used some gas in a simulation. */
export function computeVaultGasLimit(gasUsed: bigint): bigint {
  return minBigint((gasUsed * 13n) / 10n + SPARE_GAS, MAX_OUTER_GAS_LIMIT);
}
