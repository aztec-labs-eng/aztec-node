import type { Hex } from 'viem';

import type { L1Attempt } from './attempt.js';

/**
 * Durable storage for the attempts of an {@link L1AttemptJournal}. It must never lose or skip an attempt silently,
 * since the account that signed it would then be used as if nothing had been sent.
 */
export interface IL1AttemptStore {
  /**
   * Writes all the attempts or none of them, replacing those with the same hash. Resolves once they are on disk.
   */
  saveAttempts(attempts: L1Attempt[]): Promise<void>;

  /** Returns all the attempts. Throws if any of them cannot be read. */
  loadAttempts(): Promise<L1Attempt[]>;

  /** Deletes the attempts with the given hashes, all or none. */
  deleteAttempts(hashes: Hex[]): Promise<void>;

  /** Closes the store. */
  close(): Promise<void>;
}
