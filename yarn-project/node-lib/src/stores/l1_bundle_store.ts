import { type IL1BundleStore, type L1Bundle, L1BundleSchema } from '@aztec-labs/ethereum/private-bundles';
import type { AztecAsyncKVStore } from '@aztec-labs/kv-store';

import { JsonRecords } from './json_records.js';

/** Keeps the bundles of an L1BundleJournal in a key-value store. */
export class L1BundleStore implements IL1BundleStore {
  public static readonly SCHEMA_VERSION = 2;

  private readonly bundles: JsonRecords<L1Bundle>;

  constructor(private readonly store: AztecAsyncKVStore) {
    this.bundles = new JsonRecords(store, 'l1_bundles', L1BundleSchema, ({ id }) => id, 'L1 bundle');
  }

  public saveBundles(bundles: L1Bundle[]): Promise<void> {
    return this.bundles.save(bundles);
  }

  public loadBundles(): Promise<L1Bundle[]> {
    return this.bundles.load();
  }

  public deleteBundles(ids: string[]): Promise<void> {
    return this.bundles.delete(ids);
  }

  public async close(): Promise<void> {
    await this.store.close();
  }
}
