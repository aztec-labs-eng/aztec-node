import type { LoggerBindings } from '@aztec-labs/foundation/log';
import type { DataStoreConfig } from '@aztec-labs/stdlib/kv-store';

import { L1BundleStore } from '../stores/l1_bundle_store.js';
import { createDurableStore, hasDurableStore } from './durable_store.js';

const L1_BUNDLE_STORE_NAME = 'l1-bundle-journal';

/**
 * Opens the store of an L1 bundle journal in the data directory. Throws, and leaves the data as it is, if the store has
 * another schema version or cannot be read in full. An empty journal would hide transactions that can still be mined.
 */
export function createL1BundleStore(
  config: Omit<DataStoreConfig, 'rollupAddress'>,
  bindings?: LoggerBindings,
): Promise<L1BundleStore> {
  return createDurableStore(
    L1_BUNDLE_STORE_NAME,
    L1BundleStore.SCHEMA_VERSION,
    'The L1 bundle journal',
    'the node would forget the bundles that can still be mined',
    config,
    async kvStore => {
      const store = new L1BundleStore(kvStore);
      await store.loadBundles();
      return store;
    },
    bindings,
  );
}

/** Returns whether the data directory has the store of an L1 bundle journal. */
export function hasL1BundleStore(config: Pick<DataStoreConfig, 'dataDirectory'>): boolean {
  return hasDurableStore(L1_BUNDLE_STORE_NAME, config);
}
