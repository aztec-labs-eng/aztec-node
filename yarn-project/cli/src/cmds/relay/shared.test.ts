import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { OXIDE_WITHDRAWAL_ADAPTER_ADDRESS, type RelayManifest } from '@aztec-labs/relay-lib';
import { makeRelayManifest } from '@aztec-labs/relay-lib/test';
import { mkdtemp, readdir, rm, symlink } from 'fs/promises';
import { createServer } from 'http';
import type { AddressInfo } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';

import { createManifestFile, createNodeClient, readManifestFile, updateManifestFile } from './shared.js';

describe('client of an L2 node', () => {
  it('stops waiting for an answer that never ends', async () => {
    const server = createServer((_, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      const interval = setInterval(() => response.write(' '), 10);
      response.on('close', () => clearInterval(interval));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const client = createNodeClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, 100);
      await expect(client.getBlockNumber()).rejects.toThrow('The L2 node does not answer');
    } finally {
      server.closeAllConnections();
      server.close();
    }
  }, 30_000);
});

describe('manifest file', () => {
  let directory: string;
  let path: string;
  let manifest: RelayManifest;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'relay-manifest-'));
    path = join(directory, 'manifest.json');
    const { transaction: _transaction, ...prepared } = await makeRelayManifest();
    manifest = prepared;
    await createManifestFile(path, manifest);
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  const makeChanges = () => ({
    transaction: { hash: Fr.random().toString(), blockNumber: manifest.preparedAtBlock + 1 },
    proofForwarder: EthAddress.random(),
    submissionGuard: EthAddress.random(),
    oxideAdapter: OXIDE_WITHDRAWAL_ADAPTER_ADDRESS,
  });

  it('keeps the changes of all the commands that update it at once, also through a symbolic link', async () => {
    const link = join(directory, 'link.json');
    await symlink(path, link);
    for (let round = 0; round < 10; round++) {
      const { transaction, proofForwarder, submissionGuard, oxideAdapter } = makeChanges();
      await Promise.all([
        updateManifestFile(path, manifest, { transaction }),
        updateManifestFile(link, manifest, { proofForwarder }),
        updateManifestFile(link, manifest, { submissionGuard }),
        updateManifestFile(path, manifest, { oxideAdapter }),
      ]);
      expect(await readManifestFile(path)).toEqual({
        ...manifest,
        transaction,
        proofForwarder,
        submissionGuard,
        oxideAdapter,
      });
    }
    expect((await readdir(directory)).sort()).toEqual(['link.json', 'manifest.json']);
  });

  it('can be updated after an update that failed', async () => {
    const { transaction } = makeChanges();
    const other = { ...manifest, vault: EthAddress.random() };
    await expect(updateManifestFile(path, other, { transaction })).rejects.toThrow(/another deployment/);
    expect(await readManifestFile(path)).toEqual(manifest);
    expect(await updateManifestFile(path, manifest, { transaction })).toEqual({ ...manifest, transaction });
  });

  it('does not add to a file that now has another deployment with the same addresses on L1', async () => {
    const { transaction } = makeChanges();
    const changes = { governance: EthAddress.random(), l1ChainId: manifest.l1ChainId + 1, preparedAtBlock: 1 };
    for (const change of Object.entries(changes)) {
      const other = { ...manifest, ...Object.fromEntries([change]) };
      await expect(updateManifestFile(path, other, { transaction })).rejects.toThrow(/another deployment/);
    }
    expect(await readManifestFile(path)).toEqual(manifest);
  });

  it('can add to a file what another command added before', async () => {
    const changes = makeChanges();
    await updateManifestFile(path, manifest, changes);
    const { transaction } = makeChanges();
    expect(await updateManifestFile(path, manifest, { transaction })).toEqual({ ...manifest, ...changes, transaction });
  });
});
