import { inspect } from '@aztec-labs/foundation/inspect';
import { serializeRelayManifest } from '@aztec-labs/relay-lib';
import { makeRelayManifest } from '@aztec-labs/relay-lib/test';
import { mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

import { readRelayerTestConfig } from '../spartan/relayer/config.js';
import { RelayerNetworkTest } from '../spartan/relayer/relayer_network_test.js';
import { redactConfig, setupEnvironment } from '../spartan/utils/config.js';

describe('configuration of the Spartan tests', () => {
  it('is logged without its secrets', () => {
    const secrets = {
      L1_RPC_URLS_JSON: 'https://rpc.test/secret-of-the-rpc',
      L1_ACCOUNT_MNEMONIC: 'secret words',
      FUNDING_PRIVATE_KEY: '0xsecret',
    };
    const config = setupEnvironment({ NAMESPACE: 'some-network', ...secrets });
    // What the tests use still has them.
    expect(config).toMatchObject(secrets);
    const logged = redactConfig(config);
    expect(inspect(logged)).not.toContain('secret');
    expect(logged.NAMESPACE).toBe('some-network');
    // Whether each one is there still helps to find what is wrong.
    expect(logged.FUNDING_PRIVATE_KEY).toBeDefined();
    expect(logged.AZTEC_ADMIN_API_KEY).toBeUndefined();
  });

  it('says what is wrong in the one of the relayers without its values', () => {
    const env = { RELAY_TEST_L1_PRIVATE_KEY: 'secret', RELAY_TEST_MANIFEST: 'secret/manifest.json' };
    let message = '';
    try {
      readRelayerTestConfig(env);
    } catch (err) {
      ({ message } = err as Error);
    }
    expect(message).toContain('RELAY_TEST_NODE_URL');
    expect(message).toContain('RELAY_TEST_MANIFEST: It has to be an absolute path');
    expect(message).not.toContain('secret');
  });

  it('does not let the tests of the relayers run on L1 mainnet', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'spartan-config-'));
    try {
      const manifest = await makeRelayManifest({ factoryKind: 'development', l1ChainId: 1 });
      await writeFile(join(directory, 'manifest.json'), serializeRelayManifest(manifest));
      const operator = { accounts: [] };
      await writeFile(join(directory, 'operators.json'), JSON.stringify({ a: operator, b: operator }));
      const env = {
        RELAY_TEST_L1_RPC_URLS: 'http://127.0.0.1:1',
        RELAY_TEST_NODE_URL: 'http://127.0.0.1:1',
        RELAY_TEST_MANIFEST: join(directory, 'manifest.json'),
        RELAY_TEST_DIRECTORY: directory,
        RELAY_TEST_OPERATORS: join(directory, 'operators.json'),
        RELAY_TEST_L1_PRIVATE_KEY: `0x${'11'.repeat(32)}`,
        RELAY_TEST_L2_ACCOUNT: manifest.ledger.toString(),
        RELAY_TEST_L2_SIGNING_KEY: `0x${'17'.repeat(32)}`,
      };
      await expect(RelayerNetworkTest.open(env)).rejects.toThrow('never run on L1 mainnet');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
