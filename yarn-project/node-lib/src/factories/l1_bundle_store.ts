import type { LoggerBindings } from '@aztec-labs/foundation/log';
import type { DataStoreConfig } from '@aztec-labs/stdlib/kv-store';

import { L1BundleStore } from '../stores/l1_bundle_store.js';
import { createDurableStore, hasDurableStore } from './durable_store.js';

const L1_BUNDLE_STORE_NAME = 'l1-bundle-journal';

/**
 * Opens the store of an L1 bundle journal in the data directory. Throws, and leaves the data as it is, if the store has
 * another schema version or its version cannot be read. An empty journal would hide transactions that can still be mined.
 */
export async function createL1BundleStore(
  config: Omit<DataStoreConfig, 'rollupAddress'>,
  bindings?: LoggerBindings,
): Promise<L1BundleStore> {
  const store = await createDurableStore(
    L1_BUNDLE_STORE_NAME,
    L1BundleStore.SCHEMA_VERSION,
    'The L1 bundle journal',
    config,
    bindings,
  );
  return new L1BundleStore(store);
}

/** Returns whether the data directory has the store of an L1 bundle journal. */
export function hasL1BundleStore(config: Pick<DataStoreConfig, 'dataDirectory'>): boolean {
  return hasDurableStore(L1_BUNDLE_STORE_NAME, config);
}
