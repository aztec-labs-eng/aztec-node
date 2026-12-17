import { LruMap } from '@aztec-labs/foundation/collection';
import { Buffer } from 'buffer';
import { createHash } from 'node:crypto';

/** Pair of `[proof, evaluationY]` returned by a KZG opening evaluation. */
export type KzgEvaluation = [Uint8Array, Uint8Array];

const DEFAULT_MAX_ENTRIES = 1024;

/**
 * Bounded LRU promise cache for KZG commitments and evaluations, keyed by SHA-256 content digests.
 *
 * Content bytes are hashed on every lookup (never keyed by buffer identity) and returned buffers are cloned so
 * in-place mutations by callers cannot corrupt cached entries or produce stale results.
 */
export class KzgCache {
  private readonly commitments: LruMap<string, Promise<Buffer>>;
  private readonly evaluations: LruMap<string, Promise<KzgEvaluation>>;

  constructor(maxEntries = DEFAULT_MAX_ENTRIES) {
    this.commitments = new LruMap(maxEntries);
    this.evaluations = new LruMap(maxEntries);
  }

  /** Returns the cached commitment for `data`, computing and storing a defensive copy on miss. */
  public async getOrComputeCommitment(data: Uint8Array, compute: () => Promise<Buffer>): Promise<Buffer> {
    const key = blobDataKey(data);
    const commitment = await remember(this.commitments, key, async () => Buffer.from(await compute()));
    return Buffer.from(commitment);
  }

  /** Returns the cached `[proof, y]` evaluation for `(data, challengeZ)`, cloning outputs for caller isolation. */
  public async getOrComputeEvaluation(
    data: Uint8Array,
    challengeZ: Buffer,
    compute: () => Promise<KzgEvaluation>,
  ): Promise<KzgEvaluation> {
    const key = `${blobDataKey(data)}:${challengeZ.toString('hex')}`;
    const [proof, y] = await remember(this.evaluations, key, async () => {
      const [computedProof, computedY] = await compute();
      return [Uint8Array.from(computedProof), Uint8Array.from(computedY)];
    });
    return [Uint8Array.from(proof), Uint8Array.from(y)];
  }
}

function remember<T>(cache: LruMap<string, Promise<T>>, key: string, compute: () => Promise<T>): Promise<T> {
  const hit = cache.get(key);
  if (hit) {
    return hit;
  }
  const value = (async () => await compute())();
  cache.set(key, value);
  void value.catch(() => {
    if (cache.get(key) === value) {
      cache.delete(key);
    }
  });
  return value;
}

/** Computes a SHA-256 hex digest over the blob's content bytes. */
export function blobDataKey(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

const defaultKzgCache = new KzgCache();

/** Memoizes a KZG commitment computation in the process-wide LRU cache. */
export function cachedCommitment(data: Uint8Array, compute: () => Promise<Buffer>): Promise<Buffer> {
  return defaultKzgCache.getOrComputeCommitment(data, compute);
}

/** Memoizes a KZG evaluation computation in the process-wide LRU cache. */
export function cachedEvaluation(
  data: Uint8Array,
  challengeZ: Buffer,
  compute: () => Promise<KzgEvaluation>,
): Promise<KzgEvaluation> {
  return defaultKzgCache.getOrComputeEvaluation(data, challengeZ, compute);
}
