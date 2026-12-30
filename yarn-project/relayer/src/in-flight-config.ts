import type { RelayerConfig } from './config.js';
import { RelayerConfigError } from './errors.js';

/** 0.2 ETH. */
export const DEFAULT_MAX_IN_FLIGHT_WEI = 200_000_000_000_000_000n;

/**
 * Returns the most that the operator accepts to have committed to executions and to partial proofs at once, in wei.
 * @throws RelayerConfigError if it is not an amount.
 */
export function resolveMaxInFlightWei({
  relayerMaxInFlightWei: maxInFlightWei,
}: Pick<RelayerConfig, 'relayerMaxInFlightWei'>): bigint {
  if (maxInFlightWei <= 0n) {
    throw new RelayerConfigError('RELAYER_MAX_IN_FLIGHT_WEI has to be above 0.');
  }
  return maxInFlightWei;
}
