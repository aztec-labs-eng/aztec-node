import { times } from '@aztec-labs/foundation/collection';
import { toArray } from '@aztec-labs/foundation/iterable';
import { promiseWithResolvers } from '@aztec-labs/foundation/promise';
import { Buffer } from 'buffer';
import { vi } from 'vitest';

import type { Key } from '../interfaces/common.js';
import { describeAztecMap } from '../interfaces/map_test_suite.js';
import { openTmpStore } from './index.js';
import { GET_CHUNK_SIZE, LMDBMessageType } from './message.js';

describeAztecMap('LMDBMap', () => openTmpStore('test'), true);

describe('LMDBMap tuple keys', () => {
  it('round-trips tuple keys through scans and point operations', async () => {
    const store = await openTmpStore('tuple-keys');
    try {
      const map = store.openMap<[number, number], string>('test');
      const neighbor = store.openMap<[number, number], string>('test-neighbor');
      await map.set([1, 2], 'A');
      await map.set([1, 3], 'B');
      await neighbor.set([1, 2], 'neighbor');

      const keys = await toArray(map.keysAsync());
      expect(keys).toEqual([
        [1, 2],
        [1, 3],
      ]);
      expect(await toArray(map.keysAsync({ start: [], end: [2] }))).toEqual(keys);
      expect(await toArray(map.entriesAsync({ start: [1], end: [2], reverse: true }))).toEqual([
        [[1, 3], 'B'],
        [[1, 2], 'A'],
      ]);

      expect(await map.getAsync(keys[0])).toBe('A');
      await map.delete(keys[0]);
      expect(await toArray(map.entriesAsync())).toEqual([[[1, 3], 'B']]);
    } finally {
      await store.delete();
    }
  });

  it.each([{ key: [] }, { key: [1] }])('rejects $key as a whole key', async ({ key }) => {
    const store = await openTmpStore('short-keys');
    try {
      const map = store.openMap<Key, string>('test');
      await map.set(1, 'scalar');

      await expect(map.set(key, 'invalid')).rejects.toThrow(RangeError);
      await expect(map.getAsync(key)).rejects.toThrow(RangeError);
      await expect(map.delete(key)).rejects.toThrow(RangeError);
      await store.transactionAsync(async () => {
        await expect(
          map.setMany([
            { key: [1, 2], value: 'tuple' },
            { key, value: 'invalid' },
          ]),
        ).rejects.toThrow(RangeError);
      });
      expect(await toArray(map.entriesAsync())).toEqual([[1, 'scalar']]);
    } finally {
      await store.delete();
    }
  });

  it('continues to return binary scalar keys', async () => {
    const store = await openTmpStore('binary-keys');
    try {
      const map = store.openMap<Uint8Array, string>('test');
      const key = Buffer.from([1, 2, 3]);
      await map.set(key, 'value');
      const keys = await toArray(map.keysAsync());
      expect(keys).toEqual([key]);
      expect(await map.getAsync(keys[0])).toBe('value');
    } finally {
      await store.delete();
    }
  });
});

describe('LMDBMap bulk reads', () => {
  it('does not retain uncommitted values after rollback', async () => {
    const store = await openTmpStore('bulk-rollback');
    try {
      const map = store.openMap<string, string>('test');
      await map.set('a', 'old');
      await map.set('b', 'deleted');
      await expect(
        store.transactionAsync(async () => {
          await map.set('a', 'new');
          await map.delete('b');
          expect(await map.getManyAsync(['a', 'b'])).toEqual(['new', undefined]);
          throw new Error('Rollback');
        }),
      ).rejects.toThrow('Rollback');
      expect(await map.getManyAsync(['a', 'b'])).toEqual(['old', 'deleted']);
    } finally {
      await store.delete();
    }
  });

  it('reads every chunk of a multi-request call inside a read-only transaction from the same committed state', async () => {
    const store = await openTmpStore('bulk-snapshot');
    try {
      const map = store.openMap<number, string>('test');
      const keys = times(GET_CHUNK_SIZE + 1, i => i);
      await store.transactionAsync(async () => {
        for (const key of keys) {
          await map.set(key, 'old');
        }
      });

      // Hold the call after its first GET, commit a write to a key of the second chunk, then let it continue.
      const firstChunkRead = promiseWithResolvers<void>();
      const resume = promiseWithResolvers<void>();
      const sendMessage = store.sendMessage.bind(store);
      let gets = 0;
      vi.spyOn(store, 'sendMessage').mockImplementation(async (msgType, body) => {
        const response = await sendMessage(msgType, body);
        if (msgType === LMDBMessageType.GET && ++gets === 1) {
          firstChunkRead.resolve();
          await resume.promise;
        }
        return response;
      });

      const read = store.readOnlyTransaction(() => map.getManyAsync(keys));
      await firstChunkRead.promise;
      await map.set(GET_CHUNK_SIZE, 'new');
      resume.resolve();

      expect(await read).toEqual(keys.map(() => 'old'));
      expect(await map.getAsync(GET_CHUNK_SIZE)).toBe('new');
    } finally {
      vi.restoreAllMocks();
      await store.delete();
    }
  });

  it('reads more than one request worth of keys inside a scan that holds the only reader slot', async () => {
    const store = await openTmpStore('bulk-inside-scan', true, 10 * 1024 * 1024, 2);
    try {
      const map = store.openMap<number, string>('test');
      const keys = times(GET_CHUNK_SIZE + 1, i => i);
      await store.transactionAsync(async () => {
        for (const key of keys) {
          await map.set(key, 'v');
        }
      });

      const bulkReads: (string | undefined)[][] = [];
      for await (const [key] of map.entriesAsync()) {
        if (key === 0) {
          bulkReads.push(await map.getManyAsync(keys));
        }
      }

      expect(bulkReads).toEqual([keys.map(() => 'v')]);
    } finally {
      await store.delete();
    }
  });
});
