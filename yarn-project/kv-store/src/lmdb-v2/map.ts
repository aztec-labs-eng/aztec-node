import { Encoder } from 'msgpackr';

import type { Key, Range, Value } from '../interfaces/common.js';
import type { AztecAsyncMap } from '../interfaces/map.js';
import type { ReadTransaction } from './read_transaction.js';
import type { AztecLMDBStoreV2 } from './store.js';
import { execInReadTx, execInWriteTx } from './tx-helpers.js';
import { deserializeKey, maxKey, minKey, serializeKey, serializeKeyPrefix, validateKey } from './utils.js';

export class LMDBMap<K extends Key, V extends Value> implements AztecAsyncMap<K, V> {
  private prefix: string;
  private encoder = new Encoder();

  constructor(
    private store: AztecLMDBStoreV2,
    name: string,
  ) {
    this.prefix = `map:${name}`;
  }
  /**
   * Sets the value at the given key.
   * @param key - The key to set the value at
   * @param val - The value to set
   */
  set(key: K, val: V): Promise<void> {
    return execInWriteTx(this.store, async tx => {
      await tx.set(serializeKey(this.prefix, key), this.encoder.pack(val));
    });
  }

  /**
   * Sets the values at the given keys.
   * @param entries - The entries to set
   */
  async setMany(entries: { key: K; value: V }[]): Promise<void> {
    await execInWriteTx(this.store, async tx => {
      for (const { key } of entries) {
        validateKey(key);
      }
      for (const { key, value } of entries) {
        await tx.set(serializeKey(this.prefix, key), this.encoder.pack(value));
      }
    });
  }

  /**
   * Sets the value at the given key if it does not already exist.
   * @param key - The key to set the value at
   * @param val - The value to set
   */
  setIfNotExists(key: K, val: V): Promise<boolean> {
    return execInWriteTx(this.store, async tx => {
      const strKey = serializeKey(this.prefix, key);
      const exists = !!(await tx.get(strKey));
      if (!exists) {
        await tx.set(strKey, this.encoder.pack(val));
        return true;
      }
      return false;
    });
  }

  /**
   * Deletes the value at the given key.
   * @param key - The key to delete the value at
   */
  delete(key: K): Promise<void> {
    return execInWriteTx(this.store, async tx => {
      await tx.remove(serializeKey(this.prefix, key));
    });
  }

  getAsync(key: K): Promise<V | undefined> {
    return execInReadTx(this.store, async tx => {
      const val = await tx.get(serializeKey(this.prefix, key));
      return val ? this.encoder.unpack(val) : undefined;
    });
  }

  /**
   * Reads values in input order. Keys are sent `GET_CHUNK_SIZE` per request. Outside a transaction a call that
   * needs more than one request is not atomic: a commit can land between two requests. Call it inside
   * `readOnlyTransaction` to read every key from one committed state.
   */
  getManyAsync(keys: K[]): Promise<(V | undefined)[]> {
    return execInReadTx(this.store, async tx => {
      const values = await tx.getMany(keys.map(key => serializeKey(this.prefix, key)));
      return values.map(value => (value ? this.encoder.unpack(value) : undefined));
    });
  }

  hasAsync(key: K): Promise<boolean> {
    return execInReadTx(this.store, async tx => !!(await tx.get(serializeKey(this.prefix, key))));
  }

  sizeAsync(): Promise<number> {
    return execInReadTx(this.store, tx => tx.countEntries(minKey(this.prefix), maxKey(this.prefix), false));
  }

  /**
   * Iterates over the map's key-value entries in the key's natural order
   * @param range - The range of keys to iterate over
   */
  async *entriesAsync(range?: Range<K>): AsyncIterableIterator<[K, V]> {
    const reverse = range?.reverse ?? false;

    const startKey = range?.start !== undefined ? serializeKeyPrefix(this.prefix, range.start) : minKey(this.prefix);

    const endKey =
      range?.end !== undefined ? serializeKeyPrefix(this.prefix, range.end) : reverse ? maxKey(this.prefix) : undefined;

    let tx: ReadTransaction | undefined = this.store.getCurrentTx();
    const shouldClose = !tx;
    tx ??= this.store.getReadTx();

    try {
      for await (const [key, val] of tx.iterate(
        reverse ? endKey! : startKey,
        reverse ? startKey : endKey,
        reverse,
        range?.limit,
      )) {
        const deserializedKey = deserializeKey<K>(this.prefix, key);
        if (deserializedKey === false) {
          break;
        }
        yield [deserializedKey, this.encoder.unpack(val)];
      }
    } finally {
      if (shouldClose) {
        tx.close();
      }
    }
  }

  /**
   * Iterates over the map's values in the key's natural order
   * @param range - The range of keys to iterate over
   */
  async *valuesAsync(range?: Range<K>): AsyncIterableIterator<V> {
    for await (const [_, value] of this.entriesAsync(range)) {
      yield value;
    }
  }

  /**
   * Iterates over the map's keys in the key's natural order
   * @param range - The range of keys to iterate over
   */
  async *keysAsync(range?: Range<K>): AsyncIterableIterator<K> {
    for await (const [key, _] of this.entriesAsync(range)) {
      yield key;
    }
  }
}
