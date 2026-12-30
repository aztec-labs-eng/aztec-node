import type { L1Bundle } from './bundle.js';

/** Durable storage for the bundles of an `L1BundleJournal`. It must never lose or skip a bundle silently. */
export interface IL1BundleStore {
  /** Writes all the bundles or none of them, replacing those with the same ID. Resolves once they are on disk. */
  saveBundles(bundles: L1Bundle[]): Promise<void>;

  /** Returns all the bundles. Throws if any of them cannot be read. */
  loadBundles(): Promise<L1Bundle[]>;

  /** Deletes the bundles with the given IDs, all or none. */
  deleteBundles(ids: string[]): Promise<void>;

  /** Closes the store. */
  close(): Promise<void>;
}
