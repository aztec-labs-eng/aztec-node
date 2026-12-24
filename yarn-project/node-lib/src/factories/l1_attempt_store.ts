import type { LoggerBindings } from '@aztec-labs/foundation/log';
import { createStore } from '@aztec-labs/kv-store/lmdb-v2';
import type { DataStoreConfig } from '@aztec-labs/stdlib/kv-store';

import { L1AttemptStore } from '../stores/l1_attempt_store.js';

const L1_ATTEMPT_STORE_NAME = 'l1-attempt-journal';

/**
 * Opens the store of an L1 attempt journal in the data directory. Throws, and leaves the data as it is, if the store has
 * another schema version or its version cannot be read. An empty journal would allow to use accounts that still have
 * transactions on their way.
 */
export async function createL1AttemptStore(
  config: Omit<DataStoreConfig, 'rollupAddress'>,
  bindings?: LoggerBindings,
): Promise<L1AttemptStore> {
  const { dataDirectory, dataStoreMapSizeKb, dataStoreMaxReaders } = config;
  if (!dataDirectory) {
    throw new Error('The L1 attempt journal needs a data directory, since it has to survive restarts');
  }

  // Not bound to the rollup address: transactions sent for an earlier rollup still use the nonces of the accounts.
  const store = await createStore(
    L1_ATTEMPT_STORE_NAME,
    L1AttemptStore.SCHEMA_VERSION,
    { dataDirectory, dataStoreMapSizeKb, dataStoreMaxReaders },
    bindings,
    {
      schemaVersionMismatchPolicy: 'throw',
      versionFileReadFailurePolicy: 'throw',
      onUpgrade: (_dataDirectory, currentVersion, latestVersion) => {
        // A store without a version file is new, or its file was lost. The data, if any, is kept in both cases.
        if (currentVersion === 0) {
          return Promise.resolve();
        }
        return Promise.reject(new Error(`No migration from version ${currentVersion} to ${latestVersion}`));
      },
    },
  );
  return new L1AttemptStore(store);
}
