import type { RelayerConfig } from './config.js';
import { RelayerConfigError } from './errors.js';
import type { ExposureLedgerOptions } from './exposure-ledger.js';

/**
 * Checks what the operator accepts to lose on executions that are not paid.
 * @returns Undefined if nothing limits it, which is only possible if the relayer waits for the checkpoint of each request.
 * @throws RelayerConfigError with the setting to fix.
 */
export function resolveExposureConfig({
  relayerExecutionTiming: timing,
  relayerExecutionRoute: route,
  relayerMaxExposureWei: maxExposureWei,
  relayerExposureRefillId: refillId,
}: Pick<
  RelayerConfig,
  'relayerExecutionTiming' | 'relayerExecutionRoute' | 'relayerMaxExposureWei' | 'relayerExposureRefillId'
>): ExposureLedgerOptions | undefined {
  const isLimitRequired = timing !== 'l1-checkpoint';
  if (route === 'none') {
    if (isLimitRequired) {
      throw new RelayerConfigError(
        `RELAYER_EXECUTION_TIMING is '${timing}', but RELAYER_EXECUTION_ROUTE is 'none', so nothing is executed. ` +
          'Remove the first.',
      );
    }
    if (maxExposureWei !== undefined) {
      throw new RelayerConfigError("RELAYER_MAX_EXPOSURE_WEI has no effect if RELAYER_EXECUTION_ROUTE is 'none'.");
    }
  }
  if (maxExposureWei === undefined) {
    if (isLimitRequired) {
      throw new RelayerConfigError(
        `RELAYER_EXECUTION_TIMING is '${timing}', with which others can make the relayer lose what the executions cost. ` +
          'Set RELAYER_MAX_EXPOSURE_WEI to the most that you accept to lose, in wei, above 0.',
      );
    }
    if (refillId !== undefined) {
      throw new RelayerConfigError('RELAYER_EXPOSURE_REFILL_ID has no effect without RELAYER_MAX_EXPOSURE_WEI.');
    }
    return undefined;
  }
  if (maxExposureWei <= 0n) {
    throw new RelayerConfigError('RELAYER_MAX_EXPOSURE_WEI has to be above 0.');
  }
  return { maxExposureWei, refillId };
}
