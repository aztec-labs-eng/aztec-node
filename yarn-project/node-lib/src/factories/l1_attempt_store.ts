import type { LoggerBindings } from '@aztec-labs/foundation/log';
import type { DataStoreConfig } from '@aztec-labs/stdlib/kv-store';

import { L1AttemptStore } from '../stores/l1_attempt_store.js';
import { createDurableStore } from './durable_store.js';

const L1_ATTEMPT_STORE_NAME = 'l1-attempt-journal';

/**
 * Opens the store of an L1 attempt journal in the data directory. Throws, and leaves the data as it is, if the store has
 * another schema version or cannot be read in full. An empty journal would allow to use accounts that still have
 * transactions on their way. This includes transactions sent for an earlier rollup, which use the same nonces.
 */
export function createL1AttemptStore(
  config: Omit<DataStoreConfig, 'rollupAddress'>,
  bindings?: LoggerBindings,
): Promise<L1AttemptStore> {
  return createDurableStore(
    L1_ATTEMPT_STORE_NAME,
    L1AttemptStore.SCHEMA_VERSION,
    'The L1 attempt journal',
    'the node would forget the transactions that it signed, and could pay twice',
    config,
    async kvStore => {
      const store = new L1AttemptStore(kvStore);
      await store.loadAttempts();
      return store;
    },
    bindings,
  );
}
