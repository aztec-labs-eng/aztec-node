import type { LoggerBindings } from '@aztec-labs/foundation/log';
import type { DataStoreConfig } from '@aztec-labs/stdlib/kv-store';

import { L1AttemptStore } from '../stores/l1_attempt_store.js';
import { createDurableStore } from './durable_store.js';

const L1_ATTEMPT_STORE_NAME = 'l1-attempt-journal';

/**
 * Opens the store of an L1 attempt journal in the data directory. Throws, and leaves the data as it is, if the store has
 * another schema version or its version cannot be read. An empty journal would allow to use accounts that still have
 * transactions on their way. This includes transactions sent for an earlier rollup, which use the same nonces.
 */
export async function createL1AttemptStore(
  config: Omit<DataStoreConfig, 'rollupAddress'>,
  bindings?: LoggerBindings,
): Promise<L1AttemptStore> {
  const store = await createDurableStore(
    L1_ATTEMPT_STORE_NAME,
    L1AttemptStore.SCHEMA_VERSION,
    'The L1 attempt journal',
    config,
    bindings,
  );
  return new L1AttemptStore(store);
}
