import { type IL1AttemptStore, type L1Attempt, L1AttemptSchema } from '@aztec-labs/ethereum/l1-attempts';
import { jsonParseWithSchema, jsonStringify } from '@aztec-labs/foundation/json-rpc';
import type { AztecAsyncKVStore, AztecAsyncMap } from '@aztec-labs/kv-store';
import type { Hex } from 'viem';

/** Keeps the attempts of an L1AttemptJournal in a key-value store. */
export class L1AttemptStore implements IL1AttemptStore {
  public static readonly SCHEMA_VERSION = 1;

  private readonly attempts: AztecAsyncMap<string, string>; // key: transaction hash, value: L1Attempt as JSON

  constructor(private readonly store: AztecAsyncKVStore) {
    this.attempts = store.openMap<string, string>('l1_attempts');
  }

  public async saveAttempts(attempts: L1Attempt[]): Promise<void> {
    // One that cannot be read back would make the whole journal unusable, so check them before writing any. Parsing also
    // drops fields that are not part of an attempt, which must not reach the disk if they have signed bytes.
    const entries = attempts.map(attempt => {
      const parsed = jsonParseWithSchema(jsonStringify(attempt), L1AttemptSchema);
      return { key: attempt.hash, value: jsonStringify(parsed) };
    });
    await this.store.transactionAsync(async () => {
      for (const { key, value } of entries) {
        await this.attempts.set(key, value);
      }
    });
  }

  public async loadAttempts(): Promise<L1Attempt[]> {
    const attempts: L1Attempt[] = [];
    for await (const [hash, value] of this.attempts.entriesAsync()) {
      try {
        attempts.push(jsonParseWithSchema(value, L1AttemptSchema));
      } catch (err) {
        throw new Error(`Cannot read L1 attempt ${hash} from the journal`, { cause: err });
      }
    }
    return attempts;
  }

  public async deleteAttempts(hashes: Hex[]): Promise<void> {
    await this.store.transactionAsync(async () => {
      for (const hash of hashes) {
        await this.attempts.delete(hash);
      }
    });
  }

  public async close(): Promise<void> {
    await this.store.close();
  }
}
