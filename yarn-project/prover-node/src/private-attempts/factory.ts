import type { LoggerBindings } from '@aztec-labs/foundation/log';
import { createL1BundleStore, hasL1BundleStore } from '@aztec-labs/node-lib/factories';
import type { DataStoreConfig } from '@aztec-labs/stdlib/kv-store';

import { PrivateProofAttempts, type PrivateProofAttemptsDeps } from './private-proof-attempts.js';
import { createPrivateProofAttemptStore, hasPrivateProofAttemptStore } from './store.js';

type StoreOpeners = 'openAttemptStore' | 'openBundleStore';

/**
 * Creates the private attempts of a prover node over its data directory. Without offers, they are only created if the
 * directory has journals of earlier ones, whose transactions can still be mined. Otherwise returns undefined, and leaves the
 * directory as it is.
 */
export function createPrivateProofAttempts(
  storeConfig: Omit<DataStoreConfig, 'rollupAddress'>,
  deps: Omit<PrivateProofAttemptsDeps, StoreOpeners> & Partial<Pick<PrivateProofAttemptsDeps, StoreOpeners>>,
  bindings?: LoggerBindings,
): PrivateProofAttempts | undefined {
  if (!deps.offers && !hasPrivateProofAttemptStore(storeConfig) && !hasL1BundleStore(storeConfig)) {
    return undefined;
  }
  return new PrivateProofAttempts({
    openAttemptStore: () => createPrivateProofAttemptStore(storeConfig, bindings),
    openBundleStore: () => createL1BundleStore(storeConfig, bindings),
    ...deps,
  });
}
