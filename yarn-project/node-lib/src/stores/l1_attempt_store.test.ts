import type { L1Attempt } from '@aztec-labs/ethereum/l1-attempts';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { openTmpStore } from '@aztec-labs/kv-store/lmdb-v2';
import { DATABASE_VERSION_FILE_NAME } from '@aztec-labs/stdlib/database-version/manager';
import { jest } from '@jest/globals';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { type Hex, numberToHex } from 'viem';

import { createL1AttemptStore } from '../factories/l1_attempt_store.js';
import { L1AttemptStore } from './l1_attempt_store.js';

const makeHash = (value: number): Hex => numberToHex(value, { size: 32 });

const makeAttempt = (hash: number, overrides: Partial<L1Attempt> = {}): L1Attempt => ({
  hash: makeHash(hash),
  generation: 1,
  l1ChainId: 31337,
  deployment: { rollupVersion: 7, ledger: '0x1234', vault: EthAddress.random() },
  route: { type: 'private', endpointIds: ['TEST'] },
  target: { blockNumber: 10n, parentHash: makeHash(1) },
  role: 'execute',
  work: [{ key: 'r1', sourceRef: 'source', retired: false }],
  payee: EthAddress.random(),
  sender: EthAddress.random(),
  nonce: 5,
  gasLimit: 100n,
  maxFeePerGas: 10n ** 20n,
  maxPriorityFeePerGas: 1n,
  maxSpend: 10n ** 22n,
  state: { type: 'live' },
  ...overrides,
});

describe('L1AttemptStore', () => {
  let dataDirectory: string;
  let store: L1AttemptStore | undefined;

  const open = async () => {
    await store?.close();
    store = undefined;
    store = await createL1AttemptStore({ dataDirectory, dataStoreMapSizeKb: 1024 });
    return store;
  };

  beforeEach(async () => {
    dataDirectory = await mkdtemp(join(tmpdir(), 'l1-attempt-store-test-'));
  });

  afterEach(async () => {
    await store?.close();
    store = undefined;
    await rm(dataDirectory, { recursive: true, force: true, maxRetries: 3 });
  });

  const getVersionFile = async () => {
    const [storeDirectory] = await readdir(dataDirectory);
    return join(dataDirectory, storeDirectory, DATABASE_VERSION_FILE_NAME);
  };

  it('returns every kind of attempt as it was saved after opening it again', async () => {
    const outcome = { blockNumber: 12n, blockHash: makeHash(2), cost: 3n };
    const attempts = [
      makeAttempt(1),
      makeAttempt(2, { route: { type: 'ordinary', kind: 'speed-up' }, target: { blockNumber: 1n }, work: [] }),
      makeAttempt(3, { state: { type: 'missed', targetBlockHash: makeHash(4) } }),
      makeAttempt(4, { state: { type: 'mined', irreversible: true, status: 'reverted', ...outcome } }),
      makeAttempt(5, { state: { type: 'displaced', irreversible: false, winner: makeHash(4) } }),
    ];
    await (await open()).saveAttempts(attempts);

    await expect((await open()).loadAttempts()).resolves.toEqual(attempts);
  });

  it('replaces and deletes attempts by hash', async () => {
    const [first, second] = [makeAttempt(1), makeAttempt(2)];
    await open();
    await store!.saveAttempts([first, second]);
    await store!.saveAttempts([{ ...first, generation: 2 }]);
    await store!.deleteAttempts([second.hash]);
    await expect(store!.loadAttempts()).resolves.toEqual([{ ...first, generation: 2 }]);
  });

  it('writes several attempts or none', async () => {
    const kvStore = await openTmpStore('l1-attempt-store-test');
    const map = kvStore.openMap<string, string>('l1_attempts');
    const set = map.set.bind(map);
    let writesLeft = 3;
    map.set = (key, value) => (writesLeft-- > 0 ? set(key, value) : Promise.reject(new Error('disk full')));
    jest.spyOn(kvStore, 'openMap').mockReturnValue(map);
    store = new L1AttemptStore(kvStore);

    const saved = [makeAttempt(1), makeAttempt(2)];
    await store.saveAttempts(saved);
    await expect(store.saveAttempts([makeAttempt(3), makeAttempt(4)])).rejects.toThrow('disk full');
    await expect(store.loadAttempts()).resolves.toEqual(saved);
  });

  it('only writes the fields of an attempt', async () => {
    const attempt = makeAttempt(1);
    const withSignedBytes = { ...attempt, serializedTransaction: '0x02ab' };
    await (await open()).saveAttempts([withSignedBytes]);
    await expect(store!.loadAttempts()).resolves.toEqual([attempt]);
    const [storeDirectory] = await readdir(dataDirectory);
    const data = await readFile(join(dataDirectory, storeDirectory, 'data.mdb'));
    expect(data.includes(attempt.hash)).toBe(true);
    expect(data.includes('serializedTransaction')).toBe(false);
  });

  it('does not write signed bytes in place of a hash', async () => {
    const saved = makeAttempt(1);
    await open();
    await store!.saveAttempts([saved]);

    const signedBytes = `0x02${'ab'.repeat(110)}` as const;
    const invalid = makeAttempt(3, { hash: signedBytes });
    await expect(store!.saveAttempts([{ ...saved, generation: 2 }, makeAttempt(2), invalid])).rejects.toThrow();

    await expect(store!.loadAttempts()).resolves.toEqual([saved]);
  });

  it('needs a data directory', async () => {
    await expect(createL1AttemptStore({ dataStoreMapSizeKb: 1024 })).rejects.toThrow(/data directory/);
  });

  it.each([
    ['lost', (file: string) => rm(file)],
    ['empty', (file: string) => writeFile(file, '')],
  ])('does not take a store whose database is %s for a new one', async (_name, breakDatabase) => {
    const attempt = makeAttempt(1);
    await (await open()).saveAttempts([attempt]);
    await store!.close();
    store = undefined;
    const database = join(dirname(await getVersionFile()), 'data.mdb');
    const data = await readFile(database);
    await breakDatabase(database);
    await expect(open()).rejects.toThrow(/data\.mdb/);

    await writeFile(database, data);
    await expect((await open()).loadAttempts()).resolves.toEqual([attempt]);
  });

  it.each([
    ['an earlier schema version', JSON.stringify({ schemaVersion: 1, rollupAddress: EthAddress.ZERO.toString() })],
    ['an unreadable version', 'not a version'],
  ])('does not open or reset a store with %s', async (_name, content) => {
    const attempt = makeAttempt(1);
    await (await open()).saveAttempts([attempt]);
    const versionFile = await getVersionFile();
    const version = await readFile(versionFile);
    await store!.close();
    store = undefined;
    await writeFile(versionFile, content);
    await expect(open()).rejects.toThrow();

    // With the version fixed, everything is still there.
    await writeFile(versionFile, version);
    await expect((await open()).loadAttempts()).resolves.toEqual([attempt]);
  });

  it('keeps the attempts if the version file is lost', async () => {
    const attempt = makeAttempt(1);
    await (await open()).saveAttempts([attempt]);
    await rm(await getVersionFile());
    await expect((await open()).loadAttempts()).resolves.toEqual([attempt]);
  });
});
