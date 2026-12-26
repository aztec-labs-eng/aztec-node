import { RelayerConfigError } from './errors.js';

/** How long to wait for the enclaves of Oxide, in milliseconds. */
export type OxideLookupConfig = {
  /** For the keys of an enclave. */
  attestationTimeoutMs: number;
  /** For the signature that finalizes a withdrawal. */
  finalizationTimeoutMs: number;
};

export const DEFAULT_OXIDE_LOOKUP_CONFIG: OxideLookupConfig = {
  attestationTimeoutMs: 15_000,
  finalizationTimeoutMs: 90_000,
};

/** A request takes a place in the relayer for as long as it lasts. */
export const MAX_OXIDE_LOOKUP_CONFIG: OxideLookupConfig = {
  attestationTimeoutMs: 30_000,
  finalizationTimeoutMs: 180_000,
};

/** @throws RelayerConfigError if a time is not valid. */
export function resolveOxideLookupConfig(config: OxideLookupConfig): OxideLookupConfig {
  const { attestationTimeoutMs, finalizationTimeoutMs } = config;
  checkTimeout(
    'RELAYER_OXIDE_ATTESTATION_TIMEOUT_MS',
    attestationTimeoutMs,
    MAX_OXIDE_LOOKUP_CONFIG.attestationTimeoutMs,
  );
  checkTimeout(
    'RELAYER_OXIDE_FINALIZATION_TIMEOUT_MS',
    finalizationTimeoutMs,
    MAX_OXIDE_LOOKUP_CONFIG.finalizationTimeoutMs,
  );
  return config;
}

function checkTimeout(setting: string, value: number, max: number): void {
  if (!(Number.isInteger(value) && value > 0 && value <= max)) {
    throw new RelayerConfigError(`${setting} has to be an integer between 1 and ${max}.`);
  }
}
