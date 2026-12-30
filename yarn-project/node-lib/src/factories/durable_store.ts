import type { LoggerBindings } from '@aztec-labs/foundation/log';
import type { AztecAsyncKVStore } from '@aztec-labs/kv-store';
import { createStore } from '@aztec-labs/kv-store/lmdb-v2';
import { DATABASE_VERSION_FILE_NAME } from '@aztec-labs/stdlib/database-version/manager';
import type { DataStoreConfig } from '@aztec-labs/stdlib/kv-store';
import { existsSync, lstatSync, statSync } from 'fs';
import { join } from 'path';

/**
 * Opens a store in the data directory whose contents cannot be recovered from anywhere else. If it cannot be opened or
 * loaded, or has another schema version, it throws, closes the store and leaves the data as it is. It is not bound to the
 * rollup address, since a store that is would be erased when that address changes.
 * @param description - What the store is, for errors.
 * @param loss - What happens if the operator deletes it, for errors.
 * @param load - Returns what to use the store with. Has to read whatever the node cannot start without.
 */
export async function createDurableStore<T>(
  name: string,
  schemaVersion: number,
  description: string,
  loss: string,
  config: Omit<DataStoreConfig, 'rollupAddress'>,
  load: (store: AztecAsyncKVStore) => T | Promise<T>,
  bindings?: LoggerBindings,
): Promise<T> {
  const { dataDirectory, dataStoreMapSizeKb, dataStoreMaxReaders } = config;
  if (!dataDirectory) {
    throw new Error(`${description} needs a data directory, since it has to survive restarts`);
  }

  const path = join(dataDirectory, name);
  const storeConfig = { dataDirectory, dataStoreMapSizeKb, dataStoreMaxReaders };
  let store: AztecAsyncKVStore | undefined;
  try {
    // The version is written after the database. If the database was lost, LMDB would create an empty one in its place.
    const wasOpened = existsSync(join(path, DATABASE_VERSION_FILE_NAME));
    if (wasOpened && !statSync(join(path, 'data.mdb'), { throwIfNoEntry: false })?.size) {
      throw new Error('Its data.mdb is missing or empty');
    }
    store = await createStore(name, schemaVersion, storeConfig, bindings, {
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
    return await load(store);
  } catch (err) {
    await store?.close();
    throw new Error(
      `${description} in ${path} cannot be read. Its data is as it was. Fix its permissions or its disk, use the version ` +
        `of the node that wrote it, or restore all the stores of what the node signed from one backup, made after the ` +
        `last transaction that it signed. Do not delete it, since ${loss}. The error is: ` +
        `${err instanceof Error ? err.message : err}`,
      { cause: err },
    );
  }
}

/**
 * Returns whether a store was ever opened in the data directory with {@link createDurableStore}. Does not create it. Also
 * returns true if the directory does not let it know, so that whoever opens the store then gets the error.
 */
export function hasDurableStore(name: string, { dataDirectory }: Pick<DataStoreConfig, 'dataDirectory'>): boolean {
  try {
    return dataDirectory !== undefined && lstatSync(join(dataDirectory, name), { throwIfNoEntry: false }) !== undefined;
  } catch {
    return true;
  }
}
