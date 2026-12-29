import type { LoggerBindings } from '@aztec-labs/foundation/log';
import type { AztecAsyncKVStore } from '@aztec-labs/kv-store';
import { createDurableStore, hasDurableStore } from '@aztec-labs/node-lib/factories';
import { JsonRecords } from '@aztec-labs/node-lib/stores';
import type { DataStoreConfig } from '@aztec-labs/stdlib/kv-store';

import {
  type GuardedProofSplit,
  GuardedProofSplitSchema,
  type IPrivateProofAttemptStore,
  type PrivateProofAttempt,
  PrivateProofAttemptSchema,
  type PrivateProofProgress,
  PrivateProofProgressSchema,
} from './attempt.js';

const STORE_NAME = 'private-proof-attempts';

/** Keeps the private attempts of a prover node in a key-value store. */
export class PrivateProofAttemptStore implements IPrivateProofAttemptStore {
  public static readonly SCHEMA_VERSION = 2;

  private readonly attempts: JsonRecords<PrivateProofAttempt>;
  private readonly progress: JsonRecords<PrivateProofProgress>;
  private readonly splits: JsonRecords<GuardedProofSplit>;

  constructor(private readonly store: AztecAsyncKVStore) {
    this.attempts = new JsonRecords(
      store,
      'private_proof_attempts',
      PrivateProofAttemptSchema,
      ({ id }) => id,
      'private proof attempt',
    );
    this.progress = new JsonRecords(
      store,
      'private_proof_progress',
      PrivateProofProgressSchema,
      getProgressKey,
      'progress of a private proof',
    );
    this.splits = new JsonRecords(
      store,
      'guarded_proof_splits',
      GuardedProofSplitSchema,
      ({ id }) => id,
      'proof without its exits',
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

  public saveProgress(progress: PrivateProofProgress): Promise<void> {
    return this.progress.save([progress]);
  }

  public loadProgress(): Promise<PrivateProofProgress[]> {
    return this.progress.load();
  }

  public deleteProgress(progress: PrivateProofProgress[]): Promise<void> {
    return this.progress.delete(progress.map(getProgressKey));
  }

  public saveSplits(splits: GuardedProofSplit[]): Promise<void> {
    return this.splits.save(splits);
  }

  public loadSplits(): Promise<GuardedProofSplit[]> {
    return this.splits.load();
  }

  public deleteSplits(ids: string[]): Promise<void> {
    return this.splits.delete(ids);
  }

  public async close(): Promise<void> {
    await this.store.close();
  }
}

function getProgressKey({ l1ChainId, rollup, proofId }: PrivateProofProgress): string {
  return `${l1ChainId}:${rollup}:${proofId}`;
}

/** Opens the store in the data directory. Throws, and leaves the data as it is, if it cannot be read. */
export function createPrivateProofAttemptStore(
  config: Omit<DataStoreConfig, 'rollupAddress'>,
  bindings?: LoggerBindings,
): Promise<PrivateProofAttemptStore> {
  return createDurableStore(
    STORE_NAME,
    PrivateProofAttemptStore.SCHEMA_VERSION,
    'The journal of private proof attempts',
    'the prover would forget the proofs that it signed, and could pay twice',
    config,
    async kvStore => {
      const store = new PrivateProofAttemptStore(kvStore);
      await store.load();
      await store.loadProgress();
      await store.loadSplits();
      return store;
    },
    bindings,
  );
}

/** Returns whether the data directory has the store. */
export function hasPrivateProofAttemptStore(config: Pick<DataStoreConfig, 'dataDirectory'>): boolean {
  return hasDurableStore(STORE_NAME, config);
}
