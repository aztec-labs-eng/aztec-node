import type { RelayerConfig } from './config.js';
import { RelayerConfigError } from './errors.js';
import type { ExposureLedgerOptions } from './exposure-ledger.js';

/**
 * Checks what the operator accepts to lose on executions from the mempool.
 * @returns Undefined if the relayer waits for a block with each request.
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
  if (timing !== 'mempool') {
    if (maxExposureWei !== undefined || refillId !== undefined) {
      const setting = maxExposureWei !== undefined ? 'RELAYER_MAX_EXPOSURE_WEI' : 'RELAYER_EXPOSURE_REFILL_ID';
      throw new RelayerConfigError(`${setting} has no effect if RELAYER_EXECUTION_TIMING is not 'mempool'.`);
    }
    return undefined;
  }
  if (route === 'none') {
    throw new RelayerConfigError(
      "RELAYER_EXECUTION_TIMING is 'mempool', but RELAYER_EXECUTION_ROUTE is 'none', so nothing is executed. Remove the first.",
    );
  }
  if (maxExposureWei === undefined || maxExposureWei <= 0n) {
    throw new RelayerConfigError(
      "RELAYER_EXECUTION_TIMING is 'mempool', which can lose what the executions cost. Set RELAYER_MAX_EXPOSURE_WEI to " +
        'the most that you accept to lose, in wei, above 0.',
    );
  }
  return { maxExposureWei, refillId };
}
