import { times } from '@aztec-labs/foundation/collection';
import { toArray } from '@aztec-labs/foundation/iterable';
import { sleep } from '@aztec-labs/foundation/sleep';
import { Buffer } from 'buffer';
import { mkdtemp, readFile, readdir, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { vi } from 'vitest';

import { cloneEphemeralStoreFrom, createStore, openEphemeralStore, openTmpStore } from './factory.js';
import type { AztecLMDBStoreV2 } from './store.js';

describe('ephemeral stores', () => {
  // Enough values for the data file to grow after it is created.
  const MANY = 5000;
  const SOURCE_VALUES = 10;

  let sourceDir: string;
  let source: AztecLMDBStoreV2;
  let sourceFile: string;
  let ephemeralDir: string;
  let store: AztecLMDBStoreV2 | undefined;

  const value = (i: number) => 'v'.repeat(500) + i;

  const writeValues = async (target: AztecLMDBStoreV2, count: number) => {
    const map = target.openMap<string, string>('map');
    await target.transactionAsync(async () => {
      for (let i = 0; i < count; i++) {
        await map.set(`key${i}`, value(i));
      }
    });
  };

  const readValues = (target: AztecLMDBStoreV2, count: number) => {
    const map = target.openMap<string, string>('map');
    return Promise.all(times(count, i => map.getAsync(`key${i}`)));
  };

  beforeEach(async () => {
    source = await openTmpStore('ephemeral-source');
    sourceDir = source.dataDirectory;
    sourceFile = join(sourceDir, 'data.mdb');
    await writeValues(source, SOURCE_VALUES);

    ephemeralDir = await mkdtemp(join(tmpdir(), 'ephemeral-stores-'));
    vi.stubEnv('TMPDIR', ephemeralDir);
  });

  afterEach(async () => {
    await store?.close();
    store = undefined;
    vi.unstubAllEnvs();
    await source.delete();
    await rm(ephemeralDir, { recursive: true, force: true });
  });

  describe('openEphemeralStore', () => {
    it('reads and writes with nothing left on disk', async () => {
      store = await openEphemeralStore('test');
      expect(await readdir(ephemeralDir)).toEqual([]);

      await writeValues(store, MANY);
      expect(await readValues(store, MANY)).toEqual(times(MANY, value));
      expect(await readdir(ephemeralDir)).toEqual([]);
    });

    it('leaves nothing on disk after closing', async () => {
      const closed = await openEphemeralStore('test');
      await closed.close();
      expect(await readdir(ephemeralDir)).toEqual([]);
    });

    it('keeps stores that are open at the same time separate', async () => {
      const [first, second] = await Promise.all([openEphemeralStore('test'), openEphemeralStore('test')]);
      await writeValues(first, 1);
      expect(await readValues(first, 1)).toEqual([value(0)]);
      expect(await readValues(second, 1)).toEqual([undefined]);
      await Promise.all([first.close(), second.close()]);
    });
  });

  describe('cloneEphemeralStoreFrom', () => {
    it('reads the contents of the source with nothing left on disk', async () => {
      store = await cloneEphemeralStoreFrom(sourceFile, 'test');
      expect(await readdir(ephemeralDir)).toEqual([]);
      expect(await readValues(store, SOURCE_VALUES)).toEqual(times(SOURCE_VALUES, value));
    });

    it('does not write to the source', async () => {
      const before = await readFile(sourceFile);

      store = await cloneEphemeralStoreFrom(sourceFile, 'test');
      await writeValues(store, MANY);

      expect(await readValues(store, MANY)).toEqual(times(MANY, value));
      expect((await readFile(sourceFile)).equals(before)).toBe(true);
      expect(await readdir(ephemeralDir)).toEqual([]);
    });

    it('leaves nothing on disk after closing', async () => {
      const closed = await cloneEphemeralStoreFrom(sourceFile, 'test');
      await closed.close();
      expect(await readdir(ephemeralDir)).toEqual([]);
    });

    it('leaves nothing on disk if the source does not exist', async () => {
      await expect(cloneEphemeralStoreFrom(join(sourceDir, 'missing.mdb'), 'test')).rejects.toThrow('ENOENT');
      expect(await readdir(ephemeralDir)).toEqual([]);
    });
  });
});

describe('createStore', () => {
  let store: AztecLMDBStoreV2 | undefined;

  afterEach(async () => {
    await store?.delete();
    store = undefined;
  });

  it('sizes the reader table from dataStoreMaxReaders', async () => {
    // One reader is always kept back for point reads, so two readers leave a single cursor slot.
    store = await createStore('max-readers-test', 1, { dataStoreMapSizeKb: 10 * 1024, dataStoreMaxReaders: 2 });
    await store.transactionAsync(async tx => {
      for (let i = 0; i < 50; i++) {
        await tx.set(Buffer.from(String(i).padStart(2, '0')), Buffer.from(String(i)));
      }
    });

    const readTx = store.getReadTx();
    const holder = readTx.iterate(Buffer.from('00'))[Symbol.asyncIterator]();
    await holder.next();

    const blocked = toArray(readTx.iterate(Buffer.from('00')));
    const outcome = await Promise.race([blocked.then(() => 'completed'), sleep(200).then(() => 'blocked')]);
    expect(outcome).toBe('blocked');

    await holder.return!();
    await expect(blocked).resolves.toHaveLength(50);
    readTx.close();
  });

  describe('with an invalid dataStoreMaxReaders', () => {
    let tmpDir: string;

    beforeEach(async () => {
      tmpDir = await mkdtemp(join(tmpdir(), 'max-readers-invalid-'));
      vi.stubEnv('TMPDIR', tmpDir);
    });

    afterEach(async () => {
      vi.unstubAllEnvs();
      await rm(tmpDir, { recursive: true, force: true });
    });

    it.each([0, 1, 2.5])('rejects %s and leaves no temporary directory behind', async dataStoreMaxReaders => {
      await expect(
        createStore('max-readers-invalid-test', 1, { dataStoreMapSizeKb: 10 * 1024, dataStoreMaxReaders }),
      ).rejects.toThrow('maxReaders must be an integer of at least 2');
      expect(await readdir(tmpDir)).toEqual([]);
    });
  });
});
