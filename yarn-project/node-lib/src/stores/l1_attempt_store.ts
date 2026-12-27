import { type IL1AttemptStore, type L1Attempt, L1AttemptSchema } from '@aztec-labs/ethereum/l1-attempts';
import type { AztecAsyncKVStore } from '@aztec-labs/kv-store';
import type { Hex } from 'viem';

import { JsonRecords } from './json_records.js';

/** Keeps the attempts of an L1AttemptJournal in a key-value store. */
export class L1AttemptStore implements IL1AttemptStore {
  public static readonly SCHEMA_VERSION = 1;

  private readonly attempts: JsonRecords<L1Attempt>;

  constructor(private readonly store: AztecAsyncKVStore) {
    this.attempts = new JsonRecords(store, 'l1_attempts', L1AttemptSchema, ({ hash }) => hash, 'L1 attempt');
  }

  public saveAttempts(attempts: L1Attempt[]): Promise<void> {
    return this.attempts.save(attempts);
  }

  public loadAttempts(): Promise<L1Attempt[]> {
    return this.attempts.load();
  }

  public deleteAttempts(hashes: Hex[]): Promise<void> {
    return this.attempts.delete(hashes);
  }

  public async close(): Promise<void> {
    await this.store.close();
  }
}
