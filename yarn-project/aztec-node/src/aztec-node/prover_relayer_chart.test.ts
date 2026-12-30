import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { KeystoreManager, loadKeystores, mergeKeystores } from '@aztec-labs/node-keystore';
import { makeRelayManifest } from '@aztec-labs/relay-lib/test';
import { type RelayerSettings, resolveRelayerSettings, resolveRelayerVault } from '@aztec-labs/relayer';
import { mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

import { type AztecNodeConfig, getConfigEnvVars } from './config.js';

/** What the prover chart gives to the node. `spartan/scripts/prover_relayer_chart.test.sh` writes it. */
type RenderedNode = { isProver: boolean; env: Record<string, string>; keystores: Record<string, object> };

const fixtureUrl = new URL('../../fixtures/prover-relayer-chart.json', import.meta.url);

describe('options of the prover node that the prover chart renders', () => {
  const originalEnv = process.env;
  let rendered: Record<string, RenderedNode>;
  let keyStoreDirectory: string;

  beforeAll(async () => {
    rendered = JSON.parse(await readFile(fixtureUrl, 'utf-8'));
  });

  beforeEach(async () => {
    keyStoreDirectory = await mkdtemp(join(tmpdir(), 'prover-chart-'));
  });

  afterEach(async () => {
    process.env = originalEnv;
    await rm(keyStoreDirectory, { recursive: true, force: true });
  });

  /** Reads the options and the accounts as the node does when it starts. */
  async function readAsNode(
    name: string,
    secrets: Record<string, string> = {},
  ): Promise<{ config: AztecNodeConfig; settings: RelayerSettings | undefined }> {
    const { env, isProver, keystores } = rendered[name];
    for (const [file, content] of Object.entries(keystores)) {
      await writeFile(join(keyStoreDirectory, file), JSON.stringify(content));
    }
    process.env = { NODE_ENV: 'test', ...env, ...secrets, KEY_STORE_DIRECTORY: keyStoreDirectory };
    const config: AztecNodeConfig = { ...getConfigEnvVars(), enableProverNode: isProver };
    const keyStoreManager = new KeystoreManager(mergeKeystores(loadKeystores(keyStoreDirectory)));
    const settings = resolveRelayerSettings(config, keyStoreManager);
    const accounts = keyStoreManager.createPublisherAccounts({
      validators: false,
      prover: isProver,
      relayer: !!settings,
    });
    expect(accounts.relayer?.publishers.map(p => p.signer.address)).toEqual(settings?.publishers);
    expect(accounts.relayer?.publishers.some(p => p.funder)).not.toBe(true);
    return { config, settings };
  }

  it.each(['off', 'sidecar'])('has no relayer with the values of %s', async name => {
    const { settings } = await readAsNode(name);
    expect(settings).toBeUndefined();
  });

  it.each(['scheduler', 'schedulerWithForwarder', 'schedulerWithWeb3Signer'])(
    'proves parts of an epoch with the values of %s',
    async name => {
      const { config, settings } = await readAsNode(name);
      const { env } = rendered[name];
      expect(settings!.partialProofs!.minProfitWei).toEqual(BigInt(env.RELAYER_PARTIAL_PROOFS_MIN_PROFIT_WEI));
      expect(config.relayerVaultAddress!.toString()).toEqual(env.RELAYER_VAULT_ADDRESS);
      expect(settings!.publishers).toHaveLength(2);
      expect(config.proofSubmissionTargetAddress).toBeUndefined();
    },
  );

  it('takes the endpoint of the protect route from the Secret, or its default on the L1 chains that have one', async () => {
    const url = 'https://private.invalid/';
    const { settings } = await readAsNode('schedulerWithProtectRoute', { RELAYER_PRIVATE_RPC_URL: url });
    expect(settings!.execution!.sender).toMatchObject({ route: { type: 'protect' } });
    expect(settings!.partialProofs).toBeDefined();
    await expect(readAsNode('schedulerWithProtectRoute')).rejects.toThrow('RELAYER_PRIVATE_RPC_URL');
    const onSepolia = await readAsNode('schedulerWithProtectRoute', { L1_CHAIN_ID: '11155111' });
    expect(onSepolia.settings!.execution!.sender).toMatchObject({ route: { type: 'protect', fast: true } });
  });

  it('leaves the partial proofs to the sidecar if its scheduler is off', async () => {
    const { config, settings } = await readAsNode('relayerWithSidecar');
    expect(settings).toMatchObject({ mode: 'collect', execution: undefined, partialProofs: undefined });
    expect(config.proofSubmissionTargetAddress).toBeDefined();
  });

  it('pays the prover if it executes nothing and the values have no payee', async () => {
    const { settings } = await readAsNode('schedulerWithoutPayee');
    const { prover } = rendered.schedulerWithoutPayee.keystores['prover.json'] as { prover: { id: string } };
    expect(settings).toMatchObject({ mode: 'prove', execution: undefined, partialProofs: expect.anything() });
    expect(settings!.payee).toEqual(EthAddress.fromString(prover.id));
  });

  it('leaves the vault to the node if it is not set', async () => {
    const { config, settings } = await readAsNode('relayerWithDefaultVault');
    const rollup = { l1ChainId: 1, rollup: EthAddress.random(), rollupVersion: 6 };
    const deployment = await makeRelayManifest(rollup);
    const expected = { address: deployment.vault, source: 'default' };
    expect(resolveRelayerVault(config, settings!.payee, rollup, [deployment])).toEqual(expected);
  });

  it('gives the prover the vault also without a relayer', async () => {
    const { config, settings } = await readAsNode('vaultWithoutRelayer');
    expect(settings).toBeUndefined();
    expect(config.relayerVaultAddress!.toString()).toEqual(rendered.vaultWithoutRelayer.env.RELAYER_VAULT_ADDRESS);
  });

  it('gives the prover the vault whose forwarder it uses, or the forwarder that the operator chose', async () => {
    const { config } = await readAsNode('scheduler');
    expect(config.relayerVaultAddress).toBeInstanceOf(EthAddress);
    expect(config.relayProofForwarderAddress).toBeUndefined();

    const withForwarder = await readAsNode('schedulerWithForwarder');
    const forwarder = rendered.schedulerWithForwarder.env.PROVER_NODE_RELAY_PROOF_FORWARDER_ADDRESS;
    expect(withForwarder.config.relayProofForwarderAddress!.toString()).toEqual(forwarder);
  });
});
