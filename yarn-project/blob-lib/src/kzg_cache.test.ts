import { promiseWithResolvers } from '@aztec-labs/foundation/promise';
import { Buffer } from 'buffer';

import { KzgCache, type KzgEvaluation } from './kzg_cache.js';

describe('KzgCache', () => {
  it('memoizes commitment computations across concurrent and sequential calls', async () => {
    const cache = new KzgCache(8);
    const data = new Uint8Array([1, 2, 3, 4]);
    let calls = 0;
    const compute = () => {
      calls++;
      return Promise.resolve(Buffer.from([10, 20, 30]));
    };

    const [a, b] = await Promise.all([
      cache.getOrComputeCommitment(data, compute),
      cache.getOrComputeCommitment(data, compute),
    ]);
    const c = await cache.getOrComputeCommitment(data, compute);

    expect(calls).toBe(1);
    expect(a).toEqual(Buffer.from([10, 20, 30]));
    expect(b).toEqual(a);
    expect(c).toEqual(a);
  });

  it('recomputes when input blob buffer is mutated in place', async () => {
    const cache = new KzgCache(8);
    const data = new Uint8Array([1, 2, 3, 4]);
    let calls = 0;

    const first = await cache.getOrComputeCommitment(data, () => {
      calls++;
      return Promise.resolve(Buffer.from([data[0]]));
    });
    expect(first).toEqual(Buffer.from([1]));

    // Mutate the same Uint8Array instance in place; cache must not return the stale commitment.
    data[0] = 99;
    const second = await cache.getOrComputeCommitment(data, () => {
      calls++;
      return Promise.resolve(Buffer.from([data[0]]));
    });

    expect(calls).toBe(2);
    expect(second).toEqual(Buffer.from([99]));
  });

  it('isolates cached commitment buffers from caller mutations', async () => {
    const cache = new KzgCache(8);
    const data = new Uint8Array([7, 8, 9]);

    const first = await cache.getOrComputeCommitment(data, () => Promise.resolve(Buffer.from([1, 2, 3])));
    first[0] = 0xff;

    const second = await cache.getOrComputeCommitment(data, () => Promise.resolve(Buffer.from([9, 9, 9])));
    expect(second).toEqual(Buffer.from([1, 2, 3]));
    second[1] = 0xee;

    const third = await cache.getOrComputeCommitment(data, () => Promise.resolve(Buffer.from([9, 9, 9])));
    expect(third).toEqual(Buffer.from([1, 2, 3]));
  });

  it('memoizes evaluations by content and challenge, and isolates returned pairs from mutation', async () => {
    const cache = new KzgCache(8);
    const data = new Uint8Array([5, 6, 7]);
    const challengeA = Buffer.from([0xaa]);
    const challengeB = Buffer.from([0xbb]);
    let calls = 0;

    const first = await cache.getOrComputeEvaluation(data, challengeA, () => {
      calls++;
      return Promise.resolve([new Uint8Array([1, 2]), new Uint8Array([3, 4])]);
    });
    first[0][0] = 0xff;
    first[1][0] = 0xee;

    // Cache hit returns uncorrupted clones.
    const second = await cache.getOrComputeEvaluation(data, challengeA, () => {
      calls++;
      return Promise.resolve([new Uint8Array([9, 9]), new Uint8Array([9, 9])]);
    });
    expect(calls).toBe(1);
    expect(second).toEqual([new Uint8Array([1, 2]), new Uint8Array([3, 4])]);

    // Different challenge misses cache.
    const third = await cache.getOrComputeEvaluation(data, challengeB, () => {
      calls++;
      return Promise.resolve([new Uint8Array([5, 6]), new Uint8Array([7, 8])]);
    });
    expect(calls).toBe(2);
    expect(third).toEqual([new Uint8Array([5, 6]), new Uint8Array([7, 8])]);

    // In-place mutation of data or challenge misses cache.
    data[0] = 42;
    await cache.getOrComputeEvaluation(data, challengeA, () => {
      calls++;
      return Promise.resolve([new Uint8Array([8, 8]), new Uint8Array([8, 8])]);
    });
    expect(calls).toBe(3);
  });

  it('enforces LRU eviction with recency refresh', async () => {
    const cache = new KzgCache(2);
    const a = new Uint8Array([1]);
    const b = new Uint8Array([2]);
    const c = new Uint8Array([3]);
    let calls = 0;
    const compute = (tag: number) => () => {
      calls++;
      return Promise.resolve(Buffer.from([tag]));
    };

    await cache.getOrComputeCommitment(a, compute(1));
    await cache.getOrComputeCommitment(b, compute(2));
    // Refresh `a`, making `b` least recently used.
    await cache.getOrComputeCommitment(a, compute(1));
    await cache.getOrComputeCommitment(c, compute(3));
    expect(calls).toBe(3);

    // `a` remains cached, while `b` was evicted.
    await cache.getOrComputeCommitment(a, compute(1));
    expect(calls).toBe(3);
    await cache.getOrComputeCommitment(b, compute(2));
    expect(calls).toBe(4);
  });

  it('evicts failed computations without removing a newer entry for the same key', async () => {
    const cache = new KzgCache(1);
    const dataA = new Uint8Array([1]);
    const dataB = new Uint8Array([2]);
    const challenge = Buffer.from([0x01]);

    // Failure is evicted so subsequent calls retry.
    await expect(cache.getOrComputeCommitment(dataA, () => Promise.reject(new Error('kzg failed')))).rejects.toThrow(
      'kzg failed',
    );
    await expect(cache.getOrComputeCommitment(dataA, () => Promise.resolve(Buffer.from([42])))).resolves.toEqual(
      Buffer.from([42]),
    );

    // Stale evaluation rejection after eviction and re-insertion must not evict the newer entry.
    const stale = promiseWithResolvers<KzgEvaluation>();
    const stalePromise = cache.getOrComputeEvaluation(dataA, challenge, () => stale.promise);
    // Evict dataA with dataB (capacity 1), then insert fresh entry for dataA.
    await cache.getOrComputeEvaluation(dataB, challenge, () =>
      Promise.resolve([new Uint8Array([2]), new Uint8Array([2])]),
    );
    const freshExpected: KzgEvaluation = [new Uint8Array([7]), new Uint8Array([8])];
    await expect(cache.getOrComputeEvaluation(dataA, challenge, () => Promise.resolve(freshExpected))).resolves.toEqual(
      freshExpected,
    );

    stale.reject(new Error('late kzg error'));
    await expect(stalePromise).rejects.toThrow('late kzg error');

    let recomputed = false;
    const cached = await cache.getOrComputeEvaluation(dataA, challenge, () => {
      recomputed = true;
      return Promise.resolve([new Uint8Array([0]), new Uint8Array([0])]);
    });
    expect(recomputed).toBe(false);
    expect(cached).toEqual(freshExpected);
  });
});
