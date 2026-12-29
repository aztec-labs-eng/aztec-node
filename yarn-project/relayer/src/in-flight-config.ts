import type { RelayerConfig } from './config.js';
import { RelayerConfigError } from './errors.js';

/**
 * Checks how much the operator accepts to have committed to executions at once, for a relayer that executes requests.
 * @returns In wei, or undefined if nothing limits it, which is only possible if the relayer waits for checkpoints.
 * @throws RelayerConfigError with the setting to fix.
 */
export function resolveMaxInFlightWei({
  relayerExecutionTiming: timing,
  relayerMaxInFlightWei: maxInFlightWei,
}: Pick<RelayerConfig, 'relayerExecutionTiming' | 'relayerMaxInFlightWei'>): bigint | undefined {
  if (maxInFlightWei === undefined) {
    if (timing !== 'l1-checkpoint') {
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
