import { RelayCodecError } from './errors.js';

/** Maximum number of recent L1 blocks queried in a single `eth_feeHistory` request. */
export const MAX_EXECUTION_PRIORITY_FEE_BLOCK_COUNT = 1024;

/** Settings controlling how execution priority fees are estimated from recent L1 fee history. */
export type RelayPriorityFeeSettings = {
  /** Percentile of per-block priority fee rewards to sample from `eth_feeHistory`, from 0 to 100. */
  percentile: number;
  /** Number of recent L1 blocks to inspect via `eth_feeHistory`, from 1 to 1024. */
  blockCount: number;
};

/** Optional overrides for {@link RelayPriorityFeeSettings}. */
export type RelayPriorityFeeOptions = Partial<RelayPriorityFeeSettings>;

/** Default fee-history settings shared by nodes, relayers, and SDK callers. */
export const DEFAULT_RELAY_PRIORITY_FEE_SETTINGS: Readonly<RelayPriorityFeeSettings> = Object.freeze({
  percentile: 25,
  blockCount: 8,
});

/** Validates and fills in defaults for execution priority fee estimation settings. */
export function resolveRelayPriorityFeeSettings(options: RelayPriorityFeeOptions = {}): RelayPriorityFeeSettings {
  const percentile = options.percentile ?? DEFAULT_RELAY_PRIORITY_FEE_SETTINGS.percentile;
  const blockCount = options.blockCount ?? DEFAULT_RELAY_PRIORITY_FEE_SETTINGS.blockCount;
  if (!Number.isFinite(percentile) || percentile < 0 || percentile > 100) {
    throw new RelayCodecError(
      'value_out_of_range',
      `Priority fee percentile must be a number between 0 and 100, got ${percentile}`,
    );
  }
  if (!Number.isInteger(blockCount) || blockCount < 1 || blockCount > MAX_EXECUTION_PRIORITY_FEE_BLOCK_COUNT) {
    throw new RelayCodecError(
      'value_out_of_range',
      `Priority fee block count must be an integer between 1 and ${MAX_EXECUTION_PRIORITY_FEE_BLOCK_COUNT}, got ${blockCount}`,
    );
  }
  return { percentile, blockCount };
}
