import { ARCHIVER_DB_VERSION, createArchiverStore } from '@aztec-labs/archiver';
import { makePublishedCheckpoint } from '@aztec-labs/archiver/test';
import { getPublicClient } from '@aztec-labs/ethereum/client';
import { type Anvil, EthCheatCodes, startAnvil } from '@aztec-labs/ethereum/test';
import type { ViemPublicClient } from '@aztec-labs/ethereum/types';
import { BlockNumber, CheckpointNumber } from '@aztec-labs/foundation/branded-types';
import { fromEntries } from '@aztec-labs/foundation/collection';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { createLogger } from '@aztec-labs/foundation/log';
import { DateProvider, withTimeout } from '@aztec-labs/foundation/timer';
import { GENESIS_BLOCK_HEADER_HASH } from '@aztec-labs/stdlib/block';
import { createReadOnlyFileStore } from '@aztec-labs/stdlib/file-store';
import { type SnapshotMetadata, getBasePath } from '@aztec-labs/stdlib/snapshots';
import { NATIVE_WORLD_STATE_DBS, WORLD_STATE_DB_VERSION, createWorldState } from '@aztec-labs/world-state';
import { mockCheckpoint } from '@aztec-labs/world-state/test';
import { once } from 'events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { createServer } from 'http';
import { tmpdir } from 'os';
import { join } from 'path';

import { snapshotSync, trySnapshotSync } from './snapshot-sync.js';

describe('snapshot bootstrap history', () => {
  let directory: string;
  let config: Parameters<typeof trySnapshotSync>[0];
  let anvil: Anvil | undefined;
  let rpcUrl: string;
  let l1Client: ViemPublicClient;
  const log = createLogger('node-lib:test:snapshot-history');

  const summary = (oldest: number, latest: number) => ({
    oldestHistoricalBlock: oldest,
    unfinalizedBlockNumber: latest,
    finalizedBlockNumber: latest,
    treesAreSynched: true,
  });

  beforeAll(async () => {
    ({ anvil, rpcUrl } = await startAnvil({ port: 0, chainId: 1 }));
    l1Client = getPublicClient({ l1RpcUrls: [rpcUrl], l1ChainId: 1 });
    await new EthCheatCodes([rpcUrl], new DateProvider()).mine(10000);
  });

  afterAll(() => anvil?.stop());

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'snapshot-history-'));
    config = {
      dataDirectory: join(directory, 'node'),
      dataStoreMapSizeKb: 1024 * 1024,
      rollupAddress: EthAddress.random(),
      rollupVersion: 1,
      l1ChainId: 1,
      aztecEpochDuration: 32,
      syncMode: 'snapshot',
      snapshotsUrls: [`file://${directory}/snapshots`],
      worldStateBlockCheckIntervalMS: 100,
      worldStateHistoryRetention: { type: 'pinned', checkpoint: CheckpointNumber(3) },
    };
  });

  afterEach(() => rm(directory, { recursive: true, force: true }));

  const writeSnapshot = async (block: number, oldest = 1): Promise<SnapshotMetadata> => {
    const sourceConfig = {
      ...config,
      dataDirectory: join(directory, `source-${block}-${oldest}`),
      worldStateDataDirectory: undefined,
    };
    const archive = await createArchiverStore(sourceConfig, GENESIS_BLOCK_HEADER_HASH);
    const worldState = await createWorldState(sourceConfig);
    try {
      const fork = await worldState.fork(BlockNumber.ZERO);
      const checkpoints = [];
      try {
        for (let start = 1; start <= block; start += 3) {
          const { checkpoint, messages } = await mockCheckpoint(CheckpointNumber(Math.ceil(start / 3)), fork, {
            startBlockNumber: BlockNumber(start),
            numBlocks: Math.min(3, block - start + 1),
            numTxsPerBlock: 1,
            maxEffects: 1,
          });
          checkpoints.push({ checkpoint, messages });
        }
      } finally {
        await fork.close();
      }
      for (const { checkpoint, messages } of checkpoints) {
        await archive.blocks.addCheckpoints([makePublishedCheckpoint(checkpoint, 1000 + checkpoint.blocks[0].number)]);
        for (const [index, entry] of checkpoint.blocks.entries()) {
          await worldState.handleL2BlockAndMessages(entry, index === 0 ? messages : []);
        }
      }
      await worldState.setFinalized(BlockNumber(block));
      if (oldest > 1) {
        await worldState.removeHistoricalBlocks(BlockNumber(oldest));
      }
      return {
        l1BlockNumber: 1000 + block,
        l2BlockNumber: block,
        l2BlockHash: (await archive.blocks.getBlockData({ number: BlockNumber(block) }))!.blockHash.toString(),
        timestamp: block,
        schemaVersions: { archiver: ARCHIVER_DB_VERSION, worldState: WORLD_STATE_DB_VERSION },
        dataUrls: {
          archiver: `file://${join(sourceConfig.dataDirectory, 'archiver', 'data.mdb')}`,
          ...fromEntries(
            NATIVE_WORLD_STATE_DBS.map(
              ([key, tree]) =>
                [key, `file://${join(sourceConfig.dataDirectory, 'world_state', tree, 'data.mdb')}`] as const,
            ),
          ),
        },
      };
    } finally {
      await archive.db.close();
      await worldState.close();
    }
  };

  const writeIndex = async (snapshots: SnapshotMetadata[]) => {
    const metadata = { l1ChainId: 1, rollupVersion: 1, rollupAddress: config.rollupAddress };
    const path = join(directory, 'snapshots', getBasePath(metadata));
    await mkdir(path, { recursive: true });
    await writeFile(join(path, 'index.json'), JSON.stringify({ ...metadata, snapshots }));
  };

  const installSnapshot = async (snapshot: SnapshotMetadata) => {
    const fileStore = await createReadOnlyFileStore(`file://${directory}`);
    await snapshotSync(snapshot, log, {
      dataDirectory: config.dataDirectory!,
      rollupAddress: config.rollupAddress,
      fileStore,
    });
  };

  const readInstalledState = async () => {
    const worldState = await createWorldState(config);
    try {
      return await worldState.getStatusSummary();
    } finally {
      await worldState.close();
    }
  };

  it('restores a healthy snapshot alongside stalled HEAD and GET requests and a missing index', async () => {
    await writeIndex([await writeSnapshot(8)]);
    const pending = new Set<string>();
    let concurrent = false;
    await using server = createServer((req, res) => {
      if (req.url?.startsWith('/missing/')) {
        res.writeHead(404).end();
      } else if (req.url?.startsWith('/get/') && req.method === 'HEAD') {
        res.end();
      } else {
        pending.add(req.method!);
        concurrent ||= pending.size === 2;
        res.on('close', () => pending.delete(req.method!));
        if (req.method === 'GET') {
          res.write('{');
        }
      }
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected a TCP address');
    }
    const url = `http://127.0.0.1:${address.port}`;
    const snapshotsUrls = [`${url}/head`, `${url}/get`, `${url}/missing`, ...config.snapshotsUrls!];
    const lookupConfig = { ...config, snapshotsUrls, snapshotIndexTimeoutMs: 500 };
    try {
      await expect(withTimeout(trySnapshotSync(lookupConfig, l1Client, log), 5000)).resolves.toBe(true);
      expect(await readInstalledState()).toEqual(summary(1, 8));
      expect(concurrent).toBe(true);
      expect(pending.size).toBe(0);
    } finally {
      server.closeAllConnections();
    }
  });

  it('resolves legacy snapshot block numbers to the newest snapshot in the pinned checkpoint', async () => {
    await writeIndex([await writeSnapshot(5), await writeSnapshot(12), await writeSnapshot(8)]);
    await expect(trySnapshotSync(config, l1Client, log)).resolves.toBe(true);
    expect(await readInstalledState()).toEqual(summary(1, 8));
  });

  it('restores world state into its configured data directory', async () => {
    config.worldStateDataDirectory = join(directory, 'state-volume');
    await writeIndex([await writeSnapshot(8)]);
    await expect(trySnapshotSync(config, l1Client, log)).resolves.toBe(true);
    expect(await readInstalledState()).toEqual(summary(1, 8));
  });

  it('falls back through missing files and incompatible retained history in the same index', async () => {
    const missing = await writeSnapshot(9);
    await rm(new URL(missing.dataUrls['public-data-tree']));
    await writeIndex([missing, await writeSnapshot(8, 8), await writeSnapshot(5)]);
    await expect(trySnapshotSync(config, l1Client, log)).resolves.toBe(true);
    expect(await readInstalledState()).toEqual(summary(1, 5));
  });

  it('leaves genesis replay to the synchronizer when no snapshot is old enough', async () => {
    await writeIndex([await writeSnapshot(12)]);
    await expect(trySnapshotSync(config, l1Client, log)).resolves.toBe(false);
  });

  it('restores an archive snapshot containing full history', async () => {
    config.worldStateHistoryRetention = { type: 'archive' };
    await writeIndex([await writeSnapshot(12)]);
    await expect(trySnapshotSync(config, l1Client, log)).resolves.toBe(true);
    expect(await readInstalledState()).toEqual(summary(1, 12));
  });

  it('falls back to full history when the latest archive snapshot has been pruned', async () => {
    config.worldStateHistoryRetention = { type: 'archive' };
    await writeIndex([await writeSnapshot(12, 11), await writeSnapshot(9)]);
    await expect(trySnapshotSync(config, l1Client, log)).resolves.toBe(true);
    expect(await readInstalledState()).toEqual(summary(1, 9));
  });

  it('leaves genesis replay to the synchronizer when all archive snapshots have been pruned', async () => {
    config.worldStateHistoryRetention = { type: 'archive' };
    await writeIndex([await writeSnapshot(12, 11)]);
    await expect(trySnapshotSync(config, l1Client, log)).resolves.toBe(false);
  });

  it.each(['archive', 'pinned'] as const)('rejects missing %s history even in force-snapshot mode', async type => {
    config.worldStateHistoryRetention = type === 'pinned' ? { type, checkpoint: CheckpointNumber(3) } : { type };
    await installSnapshot(await writeSnapshot(12, 11));
    await writeIndex([await writeSnapshot(5)]);
    await expect(trySnapshotSync({ ...config, syncMode: 'force-snapshot' }, l1Client, log)).rejects.toThrow(
      type === 'archive' ? 'all checkpoint history is required' : 'history is required from the start of checkpoint 3',
    );
    expect(await readInstalledState()).toEqual(summary(11, 12));
  });

  it('preserves compatible existing history without replacing it with an older snapshot', async () => {
    await installSnapshot(await writeSnapshot(12, 5));
    await writeIndex([await writeSnapshot(8)]);
    await expect(trySnapshotSync({ ...config, syncMode: 'force-snapshot' }, l1Client, log)).resolves.toBe(false);
    expect(await readInstalledState()).toEqual(summary(5, 12));
  });

  it.each([1, 128])('accepts a pruned snapshot with a rolling window of %i', async history => {
    config.worldStateHistoryRetention = { type: 'rolling', checkpoints: history };
    await writeIndex([await writeSnapshot(12, 11)]);
    await expect(trySnapshotSync(config, l1Client, log)).resolves.toBe(true);
    expect(await readInstalledState()).toEqual(summary(11, 12));
  });

  it.each([1, 128])('repairs a missing archiver with a rolling window of %i', async history => {
    await installSnapshot(await writeSnapshot(12, 11));
    await rm(join(config.dataDirectory!, 'archiver'), { recursive: true });
    config.worldStateHistoryRetention = { type: 'rolling', checkpoints: history };
    await writeIndex([await writeSnapshot(9, 8)]);
    await expect(trySnapshotSync({ ...config, syncMode: 'full' }, l1Client, log)).resolves.toBe(false);
    await expect(trySnapshotSync(config, l1Client, log)).resolves.toBe(true);
    expect(await readInstalledState()).toEqual(summary(8, 9));
  });

  it('validates a staged snapshot before replacing installed databases', async () => {
    const path = join(config.dataDirectory!, 'archiver', 'data.mdb');
    await mkdir(join(config.dataDirectory!, 'archiver'), { recursive: true });
    await writeFile(path, 'existing database');
    const snapshot = await writeSnapshot(8);
    const fileStore = await createReadOnlyFileStore(`file://${directory}`);
    await expect(
      snapshotSync(snapshot, log, {
        dataDirectory: config.dataDirectory!,
        rollupAddress: config.rollupAddress,
        fileStore,
        validate: () => Promise.reject(new Error('missing required history')),
      }),
    ).rejects.toThrow('missing required history');
    expect(await readFile(path, 'utf8')).toBe('existing database');
  });
});
