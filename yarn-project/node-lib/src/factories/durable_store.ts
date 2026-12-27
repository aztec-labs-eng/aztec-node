import type { LoggerBindings } from '@aztec-labs/foundation/log';
import type { AztecAsyncKVStore } from '@aztec-labs/kv-store';
import { createStore } from '@aztec-labs/kv-store/lmdb-v2';
import type { DataStoreConfig } from '@aztec-labs/stdlib/kv-store';
import { existsSync } from 'fs';
import { join } from 'path';

/**
 * Opens a store in the data directory whose contents cannot be recovered from anywhere else. Throws, and leaves the data
 * as it is, if the store has another schema version or its version cannot be read. It is not bound to the rollup address,
 * since a store that is would be erased when that address changes.
 * @param description - What the store is, for errors.
 */
export function createDurableStore(
  name: string,
  schemaVersion: number,
  description: string,
  config: Omit<DataStoreConfig, 'rollupAddress'>,
  bindings?: LoggerBindings,
): Promise<AztecAsyncKVStore> {
  const { dataDirectory, dataStoreMapSizeKb, dataStoreMaxReaders } = config;
  if (!dataDirectory) {
    return Promise.reject(new Error(`${description} needs a data directory, since it has to survive restarts`));
  }

  return createStore(name, schemaVersion, { dataDirectory, dataStoreMapSizeKb, dataStoreMaxReaders }, bindings, {
    schemaVersionMismatchPolicy: 'throw',
    versionFileReadFailurePolicy: 'throw',
    onUpgrade: (_dataDirectory, currentVersion, latestVersion) => {
      // A store without a version file is new, or its file was lost. The data, if any, is kept in both cases.
      if (currentVersion === 0) {
        return Promise.resolve();
      }
      return Promise.reject(new Error(`No migration from version ${currentVersion} to ${latestVersion}`));
    },
  });
}

/**
 * Returns whether a store was ever opened in the data directory with {@link createDurableStore}. Does not create it.
 */
export function hasDurableStore(name: string, { dataDirectory }: Pick<DataStoreConfig, 'dataDirectory'>): boolean {
  return dataDirectory !== undefined && existsSync(join(dataDirectory, name));
}
