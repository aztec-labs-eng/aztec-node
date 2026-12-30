import { jsonParseWithSchema, jsonStringify } from '@aztec-labs/foundation/json-rpc';
import type { ZodFor } from '@aztec-labs/foundation/schemas';
import type { AztecAsyncKVStore, AztecAsyncMap } from '@aztec-labs/kv-store';

/** Records of one type in a key-value store, as JSON. Never skips one that it cannot write or read. */
export class JsonRecords<T> {
  private readonly records: AztecAsyncMap<string, string>;

  /** @param description - What each record is, for errors. */
  constructor(
    private readonly store: AztecAsyncKVStore,
    mapName: string,
    private readonly schema: ZodFor<T>,
    private readonly getKey: (record: T) => string,
    private readonly description: string,
  ) {
    this.records = store.openMap<string, string>(mapName);
  }

  /** Writes all the records or none of them, replacing those with the same key. */
  public async save(records: T[]): Promise<void> {
    // One that cannot be read back would make the whole store unusable, so check them before writing any. Parsing also
    // drops fields that are not part of the record, which must not reach the disk if they have signed bytes.
    const entries = records.map(record => {
      const parsed = jsonParseWithSchema(jsonStringify(record), this.schema);
      return { key: this.getKey(record), value: jsonStringify(parsed) };
    });
    await this.store.transactionAsync(async () => {
      for (const { key, value } of entries) {
        await this.records.set(key, value);
      }
    });
  }

  /** Returns all the records. Throws if any of them cannot be read. */
  public async load(): Promise<T[]> {
    const records: T[] = [];
    for await (const [key, value] of this.records.entriesAsync()) {
      try {
        records.push(jsonParseWithSchema(value, this.schema));
      } catch (err) {
        throw new Error(`Cannot read ${this.description} ${key} from the journal`, { cause: err });
      }
    }
    return records;
  }

  /** Deletes the records with the given keys, all or none. */
  public async delete(keys: string[]): Promise<void> {
    await this.store.transactionAsync(async () => {
      for (const key of keys) {
        await this.records.delete(key);
      }
    });
  }
}
