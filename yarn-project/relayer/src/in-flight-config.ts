import { getEnv } from '@aztec-labs/foundation/config/env';

import type { RelayerConfig } from './config.js';
import { RelayerConfigError } from './errors.js';

/** Settings of earlier versions that a node cannot ignore, since its operator may count on the limit that they set. */
const REMOVED_SETTINGS = ['RELAYER_MAX_EXPOSURE_WEI', 'RELAYER_EXPOSURE_REFILL_ID'];

/**
 * Checks how much the operator accepts to have committed to executions at once.
 * @returns In wei, or undefined if nothing limits it, which is only possible if the relayer waits for checkpoints.
 * @throws RelayerConfigError with the setting to fix.
 */
export function resolveMaxInFlightWei({
  relayerExecutionTiming: timing,
  relayerExecutionRoute: route,
  relayerMaxInFlightWei: maxInFlightWei,
}: Pick<RelayerConfig, 'relayerExecutionTiming' | 'relayerExecutionRoute' | 'relayerMaxInFlightWei'>):
  | bigint
  | undefined {
  assertNoRemovedSettings();
  const isLimitRequired = timing !== 'l1-checkpoint';
  if (route === 'none') {
    if (isLimitRequired) {
      throw new RelayerConfigError(
        `RELAYER_EXECUTION_TIMING is '${timing}', but RELAYER_EXECUTION_ROUTE is 'none', so nothing is executed. ` +
          'Remove the first.',
      );
    }
    if (maxInFlightWei !== undefined) {
      throw new RelayerConfigError("RELAYER_MAX_IN_FLIGHT_WEI has no effect if RELAYER_EXECUTION_ROUTE is 'none'.");
    }
  }
  if (maxInFlightWei === undefined) {
    if (isLimitRequired) {
      throw new RelayerConfigError(
        `RELAYER_EXECUTION_TIMING is '${timing}', with which the relayer pays for executions before their requests are ` +
          'on L1. Set RELAYER_MAX_IN_FLIGHT_WEI to the most that you accept to have committed to them at once, in wei, ' +
          'above 0.',
      );
    }
    return undefined;
  }
  if (maxInFlightWei <= 0n) {
    throw new RelayerConfigError('RELAYER_MAX_IN_FLIGHT_WEI has to be above 0.');
  }
  return maxInFlightWei;
}

function assertNoRemovedSettings(): void {
  const env = getEnv();
  const removed = REMOVED_SETTINGS.filter(name => env[name]);
  if (removed.length > 0) {
    throw new RelayerConfigError(
      `${removed.join(' and ')} ${removed.length > 1 ? 'do' : 'does'} not exist any more. Set RELAYER_MAX_IN_FLIGHT_WEI ` +
        'instead, which limits what is committed to executions at once and never needs a refill, and remove the old ones.',
    );
  }
}
