import { maxBigint } from '@aztec-labs/foundation/bigint';
import { median } from '@aztec-labs/foundation/collection';
import { type Logger, createLogger } from '@aztec-labs/foundation/log';
import type { PublicClient } from 'viem';

import {
  type RelayPriorityFeeOptions,
  type RelayPriorityFeeSettings,
  resolveRelayPriorityFeeSettings,
} from '../priority_fee.js';

/** What the L1 RPC needs to estimate relay priority fees. A viem public client has it. */
export type PriorityFeeL1Client = Pick<PublicClient, 'estimateMaxPriorityFeePerGas' | 'getFeeHistory'>;

/** Estimated L1 priority fees for relay transactions, in wei per gas. */
export type RelayPriorityFees = {
  /** Priority fee for relay executions: max of the RPC suggestion and the median of recent block rewards. */
  execution: bigint;
  /** Priority fee for settlements and collections: raw L1 RPC suggestion. */
  settlement: bigint;
  /** Fee-history settings used to compute `execution`. */
  settings: RelayPriorityFeeSettings;
};

/** Options for {@link estimateRelayPriorityFees}. */
export type EstimateRelayPriorityFeesOptions = RelayPriorityFeeOptions & {
  /** Optional logger for warnings when `eth_feeHistory` fails or returns unsuitable data. */
  log?: Pick<Logger, 'warn'>;
};

/**
 * Estimates the L1 priority fees for relay executions and settlements/collections.
 * - `settlement` is always the raw `eth_maxPriorityFeePerGas` suggestion.
 * - `execution` is `max(settlement, median(rewards))` where `rewards` are the per-block rewards at the configured
 *   percentile across the last `blockCount` blocks (including zero rewards). If `eth_feeHistory` fails or returns
 *   unsuitable data, `execution` falls back to `settlement` with a warning.
 */
export async function estimateRelayPriorityFees(
  l1: PriorityFeeL1Client,
  options: EstimateRelayPriorityFeesOptions = {},
): Promise<RelayPriorityFees> {
  const settings = resolveRelayPriorityFeeSettings(options);
  const { percentile, blockCount } = settings;
  const [settlement, historicalMedian] = await Promise.all([
    l1.estimateMaxPriorityFeePerGas(),
    readMedianReward(l1, blockCount, percentile),
  ]);
  if (historicalMedian === undefined) {
    const log = options.log ?? createLogger('relay:prices');
    log.warn('L1 fee history unavailable or incomplete. Using the RPC priority fee for execution.', {
      percentile,
      blockCount,
      priorityFee: settlement,
    });
    return { execution: settlement, settlement, settings };
  }
  return { execution: maxBigint(settlement, historicalMedian), settlement, settings };
}

async function readMedianReward(
  l1: PriorityFeeL1Client,
  blockCount: number,
  percentile: number,
): Promise<bigint | undefined> {
  try {
    const { reward } = await l1.getFeeHistory({ blockCount, rewardPercentiles: [percentile], blockTag: 'latest' });
    if (!reward || reward.length !== blockCount) {
      return undefined;
    }
    const tips = reward.map(row => row[0]);
    return tips.every(tip => typeof tip === 'bigint' && tip >= 0n) ? median(tips) : undefined;
  } catch {
    // RPC errors can include the provider URL and credentials.
    return undefined;
  }
}
