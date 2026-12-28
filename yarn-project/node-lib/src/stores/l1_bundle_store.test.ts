import type { L1Bundle } from '@aztec-labs/ethereum/private-bundles';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { DATABASE_VERSION_FILE_NAME } from '@aztec-labs/stdlib/database-version/manager';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { type Hex, numberToHex } from 'viem';

import { createL1BundleStore } from '../factories/l1_bundle_store.js';
import type { L1BundleStore } from './l1_bundle_store.js';

const makeHash = (value: number): Hex => numberToHex(value, { size: 32 });

const makeBundle = (id: string): L1Bundle => {
  const fields = {
    nonce: 5,
    gasLimit: 100n,
    maxFeePerGas: 10n ** 20n,
    maxPriorityFeePerGas: 1n,
    maxSpend: 10n ** 22n,
    state: { type: 'pending' as const },
  };
  return {
    id,
    l1ChainId: 31337,
    endpointIds: ['A', 'B'],
    targetBlockNumber: 10n,
    parent: { number: 9n, hash: makeHash(9) },
    proposal: { hash: makeHash(5), sender: EthAddress.random(), nonce: 3, blobVersionedHashes: [makeHash(6)] },
    transactions: [
      { ...fields, role: 'proof', hash: makeHash(1), sender: EthAddress.random() },
      { ...fields, role: 'exit', hash: makeHash(2), sender: EthAddress.random() },
    ],
  };
};

describe('L1BundleStore', () => {
  let dataDirectory: string;
  let store: L1BundleStore | undefined;

  const open = async () => {
    await store?.close();
    store = undefined;
    store = await createL1BundleStore({ dataDirectory, dataStoreMapSizeKb: 1024 });
    return store;
  };

  beforeEach(async () => {
    dataDirectory = await mkdtemp(join(tmpdir(), 'l1-bundle-store-test-'));
  });

  afterEach(async () => {
    await store?.close();
    store = undefined;
    await rm(dataDirectory, { recursive: true, force: true, maxRetries: 3 });
  });

  it('returns the bundles that were not deleted after opening it again, with their last state', async () => {
    const [first, second] = [makeBundle('a'), makeBundle('b')];
    await (await open()).saveBundles([first, second]);
    const outcome = { blockNumber: 12n, blockHash: makeHash(3), status: 'reverted' as const, cost: 3n };
    const updated: L1Bundle = {
      ...first,
      transactions: [
        {
          ...first.transactions[0],
          state: { type: 'replaced', irreversible: true, blockNumber: 5n, blockHash: numberToHex(5, { size: 32 }) },
        },
        { ...first.transactions[1], state: { type: 'mined', irreversible: false, ...outcome } },
      ],
    };
    await store!.saveBundles([updated]);
    await store!.deleteBundles([second.id]);
    await expect((await open()).loadBundles()).resolves.toEqual([updated]);
  });

  it('never writes signed bytes', async () => {
    const bundle = makeBundle('a');
    const [proof, exit] = bundle.transactions;
    const withSignedBytes = { ...bundle, transactions: [{ ...proof, serializedTransaction: '0x02ab' }, exit] };
    await (await open()).saveBundles([withSignedBytes]);
    await expect(store!.loadBundles()).resolves.toEqual([bundle]);
    const [storeDirectory] = await readdir(dataDirectory);
    const data = await readFile(join(dataDirectory, storeDirectory, 'data.mdb'));
    expect(data.includes(proof.hash)).toBe(true);
    expect(data.includes('serializedTransaction')).toBe(false);

    const hash: Hex = `0x02${'ab'.repeat(110)}`;
    const invalid = { ...makeBundle('b'), transactions: [{ ...proof, hash }] };
    await expect(store!.saveBundles([makeBundle('c'), invalid])).rejects.toThrow();
    await expect(store!.loadBundles()).resolves.toEqual([bundle]);
  });

  it('does not open or reset a store with an earlier schema version', async () => {
    const bundle = makeBundle('a');
    await (await open()).saveBundles([bundle]);
    await store!.close();
    store = undefined;
    const [storeDirectory] = await readdir(dataDirectory);
    const versionFile = join(dataDirectory, storeDirectory, DATABASE_VERSION_FILE_NAME);
    const version = await readFile(versionFile);
    await writeFile(versionFile, JSON.stringify({ schemaVersion: 1, rollupAddress: EthAddress.ZERO.toString() }));
    await expect(open()).rejects.toThrow();

    await writeFile(versionFile, version);
    await expect((await open()).loadBundles()).resolves.toEqual([bundle]);
  });

  it('needs a data directory', async () => {
    await expect(createL1BundleStore({ dataStoreMapSizeKb: 1024 })).rejects.toThrow(/data directory/);
  });
});
