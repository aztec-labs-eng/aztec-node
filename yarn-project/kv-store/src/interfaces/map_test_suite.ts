import { times } from '@aztec-labs/foundation/collection';
import { toArray } from '@aztec-labs/foundation/iterable';

import type { Key, Range } from './common.js';
import type { AztecAsyncMap, AztecMap } from './map.js';
import type { AztecAsyncKVStore, AztecKVStore } from './store.js';
import { isSyncStore } from './utils.js';

export function describeAztecMap(
  testName: string,
  getStore: () => AztecKVStore | Promise<AztecAsyncKVStore>,
  forceAsync: boolean = false,
) {
  describe(testName, () => {
    let store: AztecKVStore | AztecAsyncKVStore;
    let map: AztecMap<Key, string> | AztecAsyncMap<Key, string>;

    beforeEach(async () => {
      store = await getStore();
      map = store.openMap<string, string>('test');
    });

    afterEach(async () => {
      await store.delete();
    });

    it('bulk reads preserve order, missing values, duplicates and map isolation', async () => {
      if (!('getManyAsync' in map)) {
        throw new Error('Map does not implement bulk reads');
      }
      await map.set('a', 'A');
      await map.set('b', 'B');
      await store.openMap<string, string>('other').set('a', 'other');
      expect(await map.getManyAsync(['b', 'missing', 'a', 'b'])).toEqual(['B', undefined, 'A', 'B']);
      expect(await map.getManyAsync([])).toEqual([]);
    });

    it('bulk reads preserve positions across large key lists', async () => {
      if (!('getManyAsync' in map)) {
        throw new Error('Map does not implement bulk reads');
      }
      await map.set('first', 'A');
      await map.set('last', 'B');
      const missing = times(901, index => `missing-${index}`);
      expect(await map.getManyAsync(['first', ...missing, 'last', 'first'])).toEqual([
        'A',
        ...missing.map(() => undefined),
        'B',
        'A',
      ]);
    });

    it('bulk reads observe transaction writes and deletions', async () => {
      if (!('transactionAsync' in store) || !('getManyAsync' in map)) {
        throw new Error('Store does not implement async bulk reads');
      }
      const bulkMap = map;
      await map.set('a', 'old');
      await map.set('b', 'deleted');
      await map.set('c', 'unchanged');
      await store.transactionAsync(async () => {
        await bulkMap.set('a', 'new');
        await bulkMap.delete('b');
        expect(await bulkMap.getManyAsync(['a', 'b', 'c', 'missing', 'a'])).toEqual([
          'new',
          undefined,
          'unchanged',
          undefined,
          'new',
        ]);
      });
      expect(await bulkMap.getManyAsync(['a', 'b', 'c'])).toEqual(['new', undefined, 'unchanged']);
    });

    async function get(key: Key, sut: AztecAsyncMap<any, any> | AztecMap<any, any> = map) {
      return isSyncStore(store) && !forceAsync
        ? (sut as AztecMap<any, any>).get(key)
        : await (sut as AztecAsyncMap<any, any>).getAsync(key);
    }

    async function size(sut: AztecAsyncMap<any, any> | AztecMap<any, any> = map) {
      return isSyncStore(store) && !forceAsync
        ? (sut as AztecMap<any, any>).size()
        : await (sut as AztecAsyncMap<any, any>).sizeAsync();
    }

    async function entries() {
      return isSyncStore(store) && !forceAsync
        ? await toArray((map as AztecMap<any, any>).entries())
        : await toArray((map as AztecAsyncMap<any, any>).entriesAsync());
    }

    async function values() {
      return isSyncStore(store) && !forceAsync
        ? await toArray((map as AztecMap<any, any>).values())
        : await toArray((map as AztecAsyncMap<any, any>).valuesAsync());
    }

    async function valuesIn(range?: Range<Key>, sut: AztecAsyncMap<any, any> | AztecMap<any, any> = map) {
      return isSyncStore(store) && !forceAsync
        ? await toArray((sut as AztecMap<any, any>).values(range))
        : await toArray((sut as AztecAsyncMap<any, any>).valuesAsync(range));
    }

    async function keys(range?: Range<Key>, sut: AztecAsyncMap<any, any> | AztecMap<any, any> = map) {
      return isSyncStore(store) && !forceAsync
        ? await toArray((sut as AztecMap<any, any>).keys(range))
        : await toArray((sut as AztecAsyncMap<any, any>).keysAsync(range));
    }

    it('should be able to set and get values', async () => {
      await map.set('foo', 'bar');
      await map.set('baz', 'qux');

      expect(await get('foo')).toBe('bar');
      expect(await get('baz')).toBe('qux');
      expect(await get('quux')).toBe(undefined);
    });

    it('should be able to set many values', async () => {
      const pairs = times(100, i => ({ key: `key${i}`, value: `value${i}` }));
      await map.setMany(pairs);

      for (const { key, value } of pairs) {
        expect(await get(key)).toBe(value);
      }
    });

    it('should be able to overwrite values', async () => {
      await map.set('foo', 'bar');
      await map.set('foo', 'baz');

      expect(await get('foo')).toBe('baz');
    });

    it('should be able to set values if they do not exist', async () => {
      expect(await map.setIfNotExists('foo', 'bar')).toBe(true);
      expect(await map.setIfNotExists('foo', 'baz')).toBe(false);

      expect(await get('foo')).toBe('bar');
    });

    it('should be able to delete values', async () => {
      await map.set('foo', 'bar');
      await map.set('baz', 'qux');

      await map.delete('foo');

      expect(await get('foo')).toBe(undefined);
      expect(await get('baz')).toBe('qux');
    });

    it('should be able to return size of the map', async () => {
      await map.set('foo', 'bar');
      expect(await size()).toBe(1);
      await map.set('baz', 'qux');
      expect(await size()).toBe(2);

      await map.delete('foo');
      expect(await size()).toBe(1);
    });

    it('returns 0 for empty map size', async () => {
      expect(await size()).toBe(0);
    });

    it('calculates size correctly across multiple operations', async () => {
      expect(await size()).toBe(0);

      // Add items
      await map.set('a', 'value1');
      await map.set('b', 'value2');
      await map.set('c', 'value3');
      expect(await size()).toBe(3);

      // Update existing (size should not change)
      await map.set('b', 'updated');
      expect(await size()).toBe(3);

      // Delete some
      await map.delete('a');
      expect(await size()).toBe(2);

      // Delete all
      await map.delete('b');
      await map.delete('c');
      expect(await size()).toBe(0);
    });

    it('should be able to iterate over entries when there are no keys', async () => {
      expect(await entries()).toEqual([]);
    });

    it('should be able to iterate over entries', async () => {
      await map.set('foo', 'bar');
      await map.set('baz', 'qux');

      expect(await entries()).toEqual([
        ['baz', 'qux'],
        ['foo', 'bar'],
      ]);
    });

    it('should be able to iterate over values', async () => {
      await map.set('foo', 'bar');
      await map.set('baz', 'quux');

      expect(await values()).toEqual(['quux', 'bar']);
    });

    it('should be able to iterate over keys', async () => {
      await map.set('foo', 'bar');
      await map.set('baz', 'qux');

      expect(await keys()).toEqual(['baz', 'foo']);
    });

    it('should be able to iterate over string keys that represent numbers', async () => {
      await map.set('0x22', 'bar');
      await map.set('0x31', 'qux');

      expect(await keys()).toEqual(['0x22', '0x31']);
    });

    for (const [name, data] of [
      ['chars', ['a', 'b', 'c', 'd']],
      ['numbers', [1, 2, 3, 4]],
      ['negative numbers', [-4, -3, -2, -1]],
      ['strings', ['aaa', 'bbb', 'ccc', 'ddd']],
      ['zero-based numbers', [0, 1, 2, 3]],
      ['large numbers', [100, 999, 1000, 1001]],
      ['mixed negative and positive', [-1000, -1, 1, 1000]],
    ]) {
      it(`supports range queries over ${name} keys`, async () => {
        const [a, b, c, d] = data;

        await map.set(a, 'a');
        await map.set(b, 'b');
        await map.set(c, 'c');
        await map.set(d, 'd');

        expect(await keys()).toEqual([a, b, c, d]);
        expect(await keys({ start: b, end: c })).toEqual([b]);
        expect(await keys({ start: b })).toEqual([b, c, d]);
        expect(await keys({ end: c })).toEqual([a, b]);
        expect(await keys({ start: b, end: c, reverse: true })).toEqual([c]);
        expect(await keys({ start: b, limit: 1 })).toEqual([b]);
        expect(await keys({ start: b, reverse: true })).toEqual([d, c]);
        expect(await keys({ end: b, reverse: true })).toEqual([b, a]);
      });
    }

    it('returns complete tuple keys and values within prefix bounds', async () => {
      await map.set(['a', 1, 0], 'a-1-0');
      await map.set(['a', 1, 1], 'a-1-1');
      await map.set(['a', 2, 0], 'a-2-0');
      await map.set(['b', 1, 0], 'b-1-0');

      // A prefix sorts immediately before every key extending it, so it brackets a whole group.
      expect(await valuesIn({ start: ['a'], end: ['b'] })).toEqual(['a-1-0', 'a-1-1', 'a-2-0']);
      expect(await valuesIn({ start: ['a', 1], end: ['a', 2] })).toEqual(['a-1-0', 'a-1-1']);
      expect(await valuesIn({ start: ['a', 2] })).toEqual(['a-2-0', 'b-1-0']);

      // Sorting before its extensions also means a prefix does not include them as a reverse start.
      // The boundary for "everything at or below group N" is therefore the prefix of group N + 1.
      expect(await valuesIn({ start: ['a'], end: ['a', 3], reverse: true, limit: 1 })).toEqual(['a-2-0']);

      const [last] = await keys({ start: ['a'], end: ['b'], reverse: true, limit: 1 });
      expect(last).toEqual(['a', 2, 0]);
      expect(await get(last)).toBe('a-2-0');
      await map.delete(last);
      expect(await keys({ start: [], end: ['b'] })).toEqual([
        ['a', 1, 0],
        ['a', 1, 1],
      ]);
    });
  });
}
