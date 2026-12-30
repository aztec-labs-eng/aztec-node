import type { RelayTiming } from '@aztec-labs/stdlib/interfaces/server';

import { RelayerConfigError } from './errors.js';

/**
 * When the relayer can execute a request:
 * - `mempool`: before any block has it, or after. Anyone can make the relayer lose what an execution costs.
 * - `l2-block`: once an L2 block has it, even if the block is not on L1. A proposer can make the relayer lose the same.
 * - `l1-checkpoint`: once its block is in a checkpoint that was mined on L1.
 *
 * Whatever the timing, a request that needs a proof waits for it. The others are only paid once their block is proven.
 */
export { type AppTiming, RELAY_TIMINGS, type RelayTiming } from '@aztec-labs/stdlib/interfaces/server';

export const DEFAULT_RELAY_TIMING: RelayTiming = 'l1-checkpoint';

/** How much work the relayer puts into the requests that it executes, and for how long. */
export type RelayWorkerConfig = {
  /** How long to try to execute a request, in seconds since the L2 block that its transaction was built on. */
  monitoringWindowS: number;
  /** Time to wait after a failure of L1 or of the node, in milliseconds. Doubles with each one in a row. */
  initialRetryDelayMs: number;
  maxRetryDelayMs: number;
  /** IDs of the executors in the vault that the relayer uses. Requests for others are ignored. */
  executionAuthorityIds: number[];
  /** Whether to opt eligible `REQUIRE_PROVEN` requests into atomic `executeAndSettle` on verified executors. */
  atomicExecutionEnabled: boolean;
  /**
   * Most work per L1 block. Trying a request that pays enough counts as one, and as one more for each message to prove.
   * The last request that starts can go over it.
   */
  maxWorkPerL1Block: number;
};

/** The ledger does not accept execution deadlines later than this after the block that the transaction was built on. */
const MAX_MONITORING_WINDOW_S = 7 * 24 * 3600;

const MAX_EXECUTION_AUTHORITY_ID = 0xffff;

export const DEFAULT_RELAY_WORKER_CONFIG: RelayWorkerConfig = {
  monitoringWindowS: 24 * 3600,
  initialRetryDelayMs: 1000,
  maxRetryDelayMs: 15 * 60 * 1000,
  executionAuthorityIds: [0],
  atomicExecutionEnabled: false,
  maxWorkPerL1Block: 32,
};

/**
 * Fills in the settings that are not set.
 * @throws RelayerConfigError if one is not valid.
 */
export function resolveRelayWorkerConfig(overrides: Partial<RelayWorkerConfig> = {}): RelayWorkerConfig {
  const config = { ...DEFAULT_RELAY_WORKER_CONFIG, ...overrides };
  const { monitoringWindowS, initialRetryDelayMs, maxRetryDelayMs, executionAuthorityIds, maxWorkPerL1Block } = config;
  if (!(monitoringWindowS > 0 && monitoringWindowS <= MAX_MONITORING_WINDOW_S)) {
    throw new RelayerConfigError(
      `the monitoring window has to be between 1 and ${MAX_MONITORING_WINDOW_S} seconds, the longest that a request can last.`,
    );
  }
  if (!(initialRetryDelayMs > 0 && initialRetryDelayMs <= maxRetryDelayMs && Number.isFinite(maxRetryDelayMs))) {
    throw new RelayerConfigError('the first retry delay has to be above 0, and not above the longest one.');
  }
  checkExecutionAuthorityIds(executionAuthorityIds);
  if (!(maxWorkPerL1Block >= 1)) {
    throw new RelayerConfigError('the work per L1 block has to be at least 1.');
  }
  return config;
}

/**
 * Returns the IDs of the executors that the relayer uses, once checked.
 * @throws RelayerConfigError if one is not valid, or if there are none.
 */
export function checkExecutionAuthorityIds(ids: number[]): number[] {
  if (ids.length === 0 || !ids.every(isExecutionAuthorityId)) {
    throw new RelayerConfigError(
      `the execution authority IDs have to be one or more integers between 0 and ${MAX_EXECUTION_AUTHORITY_ID}.`,
    );
  }
  return ids;
}

function isExecutionAuthorityId(id: number): boolean {
  return Number.isInteger(id) && id >= 0 && id <= MAX_EXECUTION_AUTHORITY_ID;
}
