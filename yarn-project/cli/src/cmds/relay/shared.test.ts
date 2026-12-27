import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { OXIDE_WITHDRAWAL_ADAPTER_ADDRESS, type RelayManifest } from '@aztec-labs/relay-lib';
import { makeRelayManifest } from '@aztec-labs/relay-lib/test';
import { mkdtemp, readdir, rm, symlink } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

import { createManifestFile, readManifestFile, updateManifestFile } from './shared.js';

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
    oxideAdapter: OXIDE_WITHDRAWAL_ADAPTER_ADDRESS,
  });

  it('keeps the changes of all the commands that update it at once, also through a symbolic link', async () => {
    const link = join(directory, 'link.json');
    await symlink(path, link);
    for (let round = 0; round < 10; round++) {
      const { transaction, proofForwarder, oxideAdapter } = makeChanges();
      await Promise.all([
        updateManifestFile(path, manifest.vault, { transaction }),
        updateManifestFile(link, manifest.vault, { proofForwarder }),
        updateManifestFile(path, manifest.vault, { oxideAdapter }),
      ]);
      expect(await readManifestFile(path)).toEqual({ ...manifest, transaction, proofForwarder, oxideAdapter });
    }
    expect((await readdir(directory)).sort()).toEqual(['link.json', 'manifest.json']);
  });

  it('can be updated after an update that failed', async () => {
    const { transaction } = makeChanges();
    await expect(updateManifestFile(path, EthAddress.random(), { transaction })).rejects.toThrow(/another deployment/);
    expect(await readManifestFile(path)).toEqual(manifest);
    expect(await updateManifestFile(path, manifest.vault, { transaction })).toEqual({ ...manifest, transaction });
  });
});
