import { compactArray } from '@aztec-labs/foundation/collection';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type KeyStore, KeystoreManager, loadKeystores, mergeKeystores } from '@aztec-labs/node-keystore';
import { countIgnoredPublisherKeys, createKeyStoreForProver } from '@aztec-labs/prover-node/config';
import { resolveRelayerSettings } from '@aztec-labs/relayer';
import { createKeyStoreForRelayer } from '@aztec-labs/relayer/config';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { generatePrivateKey } from 'viem/accounts';

import { aztecNodeConfigMappings, getConfigEnvVars } from './config.js';

const guide = await readFile(new URL('../../../relayer/docs/operator-guide.md', import.meta.url), 'utf-8');

/** Where the examples of the guide have their files. */
const GUIDE_DIRECTORY = '/etc/aztec';

/** Tells the settings of the node that the test checks from the variables of the shell of the operator. */
const NODE_SETTING = /^(RELAYER|PROVER|PUBLISHER|L1|WEB3|KEY_STORE)_/;

const address = () => EthAddress.random().toString();
const app = async () => (await AztecAddress.random()).toString();

function getBlocks(language: string): string[] {
  const fences = guide.matchAll(new RegExp(`^( *)\`\`\`${language}\\n(.*?)^\\1\`\`\`$`, 'gms'));
  return [...fences].map(([, , code]) => code);
}

function getExports(block: string): [string, string][] {
  return [...block.matchAll(/^ *export (\w+)=(.*)$/gm)].map(([, name, value]) => [name, value.replaceAll('"', '')]);
}

const examples = getBlocks('sh')
  .map(block => ({ settings: getExports(block), isProver: block.includes('--prover-node') }))
  .filter(({ settings }) => settings.some(([name]) => NODE_SETTING.test(name)))
  .map(example => ({ ...example, name: example.settings.map(([name]) => name).join(', ') }));

/** The example of a node that does everything. */
const fullExample = examples.find(({ settings }) => settings.some(([, value]) => value === 'both'))!;

const keystores = getBlocks('json').filter(block => block.includes('schemaVersion'));

describe('operator guide of the relayer', () => {
  const originalEnv = process.env;
  let directory: string;
  let values: Record<string, string>;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'relayer-guide-'));
    await mkdir(join(directory, 'keys'));
    await writeFile(join(directory, 'denied-l1-addresses.txt'), address());
    values = {
      VAULT: address(),
      OLD_VAULT: address(),
      PAYEE: address(),
      PROVER_BENEFICIARY: address(),
      RELAY_KEY_1: generatePrivateKey(),
      RELAY_KEY_2: generatePrivateKey(),
      SETTLEMENT_KEY: generatePrivateKey(),
      PROVER_KEY_1: generatePrivateKey(),
      PROVER_KEY_2: generatePrivateKey(),
      PROTECT_AUTH_KEY: generatePrivateKey(),
      BUILDER_AUTH_KEY: generatePrivateKey(),
      BUILDER_URL: 'https://builder.example.org',
      BROKER_URL: 'http://broker:8080',
      APP_A: await app(),
      APP_B: await app(),
      PORTAL_1: address(),
      PORTAL_2: address(),
      PREDICATE_API_KEY: 'key',
      PREDICATE_CHAIN: 'chain',
      PREDICATE_VERIFICATION_HASH: 'hash',
    };
  });

  afterEach(async () => {
    process.env = originalEnv;
    await rm(directory, { recursive: true, force: true });
  });

  const fill = (value: string) =>
    value
      .replace(/\$\{(\w+)\}/g, (_, name) => {
        expect(Object.keys(values)).toContain(name);
        return values[name];
      })
      .replace(GUIDE_DIRECTORY, directory);

  const readExample = (settings: [string, string][]): Record<string, string> =>
    Object.fromEntries(settings.map(([name, value]) => [name, fill(value)]));

  const saveKeystore = (json: string) =>
    writeFile(
      join(directory, 'keys', 'accounts.json'),
      json.replace(/0x<private key>/g, () => generatePrivateKey()).replace(/0x<address>/g, address),
    );

  /** Reads the settings and the accounts of a mainnet node as it does when it starts. */
  function startNode(settings: Record<string, string>, isProver = false) {
    process.env = {
      NODE_ENV: 'test',
      L1_CHAIN_ID: '1',
      ETHEREUM_HOSTS: 'http://l1-node:8545',
      DATA_DIRECTORY: directory,
      ...settings,
    };
    const config = { ...getConfigEnvVars(), enableProverNode: isProver };
    const keyStores: KeyStore[] = config.keyStoreDirectory
      ? loadKeystores(config.keyStoreDirectory)
      : compactArray([isProver ? createKeyStoreForProver(config) : undefined, createKeyStoreForRelayer(config)]);
    return { config, relayer: resolveRelayerSettings(config, new KeystoreManager(mergeKeystores(keyStores)))! };
  }

  it.each(examples)('has a valid example with $name', async ({ settings, isProver }) => {
    await saveKeystore(keystores[0]);
    const example = readExample(settings);
    // The examples of a few settings are for a node that has a relayer already.
    const isWhole = example.RELAYER_MODE !== undefined && example.RELAYER_MODE !== 'collect';
    const { config, relayer } = isWhole
      ? startNode(example, isProver)
      : startNode({ ...readExample(fullExample.settings), ...example }, fullExample.isProver);
    expect(relayer.mode).toEqual(example.RELAYER_MODE ?? 'both');
    expect(relayer.inactive).toEqual([]);
    expect(countIgnoredPublisherKeys(config)).toEqual(0);
  });

  it('has an example for each mode that starts new work', () => {
    const modes = examples.flatMap(({ settings }) => settings.filter(([name]) => name === 'RELAYER_MODE'));
    expect(modes.map(([, mode]) => mode)).toEqual(expect.arrayContaining(['execute', 'prove', 'both']));
  });

  it.each(keystores.map((keystore, i) => ({ keystore, number: i + 1 })))(
    'has a valid keystore $number',
    async ({ keystore }) => {
      await saveKeystore(keystore);
      const { relayer } = startNode({ RELAYER_MODE: 'execute', KEY_STORE_DIRECTORY: join(directory, 'keys') });
      expect(relayer.publishers).toHaveLength(2);
    },
  );

  it('only names settings that exist', () => {
    const known = Object.values(aztecNodeConfigMappings).map(({ env }) => env as string | undefined);
    const named = [...guide.matchAll(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g)].map(([name]) => name);
    const settings = named.filter(
      name => NODE_SETTING.test(name) && !name.startsWith('L1_BUILDER_') && !(name in values),
    );
    expect(settings).not.toHaveLength(0);
    expect(settings.filter(name => !known.includes(name))).toEqual([]);
  });
});
