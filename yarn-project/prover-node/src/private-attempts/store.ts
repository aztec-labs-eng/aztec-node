import type { LoggerBindings } from '@aztec-labs/foundation/log';
import { createDurableStore, hasDurableStore } from '@aztec-labs/node-lib/factories';
import { JsonRecords } from '@aztec-labs/node-lib/stores';
import type { DataStoreConfig } from '@aztec-labs/stdlib/kv-store';

import { type IPrivateProofAttemptStore, type PrivateProofAttempt, PrivateProofAttemptSchema } from './attempt.js';

const STORE_NAME = 'private-proof-attempts';

type DurableStore = Awaited<ReturnType<typeof createDurableStore>>;

/** Keeps the private attempts of a prover node in a key-value store. */
export class PrivateProofAttemptStore implements IPrivateProofAttemptStore {
  public static readonly SCHEMA_VERSION = 1;

  private readonly attempts: JsonRecords<PrivateProofAttempt>;

  constructor(private readonly store: DurableStore) {
    this.attempts = new JsonRecords(
      store,
      'private_proof_attempts',
      PrivateProofAttemptSchema,
      ({ id }) => id,
      'private proof attempt',
    );
  }

  public save(attempt: PrivateProofAttempt): Promise<void> {
    return this.attempts.save([attempt]);
  }

  public load(): Promise<PrivateProofAttempt[]> {
    return this.attempts.load();
  }

  public delete(ids: string[]): Promise<void> {
    return this.attempts.delete(ids);
  }

  public async close(): Promise<void> {
    await this.store.close();
  }
}

/** Opens the store in the data directory. Throws, and leaves the data as it is, if it cannot be read. */
export async function createPrivateProofAttemptStore(
  config: Omit<DataStoreConfig, 'rollupAddress'>,
  bindings?: LoggerBindings,
): Promise<PrivateProofAttemptStore> {
  const store = await createDurableStore(
    STORE_NAME,
    PrivateProofAttemptStore.SCHEMA_VERSION,
    'The journal of private proof attempts',
    config,
    bindings,
  );
  return new PrivateProofAttemptStore(store);
}

/** Returns whether the data directory has the store. */
export function hasPrivateProofAttemptStore(config: Pick<DataStoreConfig, 'dataDirectory'>): boolean {
  return hasDurableStore(STORE_NAME, config);
}
