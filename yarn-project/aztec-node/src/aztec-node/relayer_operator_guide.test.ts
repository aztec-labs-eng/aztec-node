import { PROTECT_ENDPOINT_ID } from '@aztec-labs/ethereum/private-bundles';
import { compactArray } from '@aztec-labs/foundation/collection';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { createLogger } from '@aztec-labs/foundation/log';
import { type KeyStore, KeystoreManager, loadKeystores, mergeKeystores } from '@aztec-labs/node-keystore';
import { getInactiveProofSettings } from '@aztec-labs/prover-node';
import {
  DEFAULT_DISPATCH_LEAD_MS,
  DEFAULT_FULL_PROOF_PUBLIC_AFTER_BLOCKS,
  DEFAULT_MAX_EXIT_PLANNING_MS,
  countIgnoredPublisherKeys,
  createKeyStoreForProver,
} from '@aztec-labs/prover-node/config';
import { type ProtectRelayRoute, getInactiveIdentitySettings } from '@aztec-labs/relayer';
import { createKeyStoreForRelayer, relayerConfigMappings } from '@aztec-labs/relayer/config';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { generatePrivateKey } from 'viem/accounts';

import { resolveNodeRelaySettings } from '../relay_settings.js';
import { aztecNodeConfigMappings, getConfigEnvVars } from './config.js';

const guide = await readFile(new URL('../../../relayer/docs/operator-guide.md', import.meta.url), 'utf-8');

/** What the prover chart gives to the node. `spartan/scripts/prover_relayer_chart.test.sh` writes it. */
const chartFixture = new URL('../../fixtures/prover-relayer-chart.json', import.meta.url);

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

/** The rows of the reference with the name of an environment variable. */
const reference = [
  ...guide.slice(guide.indexOf('\n## Configuration reference\n')).matchAll(/^\| `([A-Z0-9_]+)` \| ([^|]+) \|/gm),
].map(([, name, defaultText]) => ({ name, defaultText }));

/** Returns what the node knows about an environment variable, which can be more than one option. */
const getMappings = (name: string) => Object.values(aztecNodeConfigMappings).filter(({ env }) => env === name);

describe('operator guide of the relayer', () => {
  const originalEnv = process.env;
  let directory: string;
  let values: Record<string, string>;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'relayer-guide-'));
    await mkdir(join(directory, 'keys'));
    await writeFile(join(directory, 'denied-l1-addresses.txt'), address());
    values = {
      OLD_VAULT: address(),
      PAYEE: address(),
      PROVER_BENEFICIARY: address(),
      RELAY_KEY_1: generatePrivateKey(),
      RELAY_KEY_2: generatePrivateKey(),
      SETTLEMENT_KEY: generatePrivateKey(),
      PROVER_KEYS: `${generatePrivateKey()},${generatePrivateKey()}`,
      PROTECT_AUTH_KEY: generatePrivateKey(),
      PRIMARY_AUTH_KEY: generatePrivateKey(),
      BUILDER_URL: 'https://builder.example.org',
      BROKER_URL: 'http://broker:8080',
      APP_A: await app(),
      APP_B: await app(),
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
  async function startNode(settings: Record<string, string>, isProver = false) {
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
    const manager = new KeystoreManager(mergeKeystores(keyStores));
    const {
      proofRoutes: routes,
      relayerSettings,
      proofOffers: offers,
      identityConfig,
    } = await resolveNodeRelaySettings(config, manager, {
      getL1ChainId: () => Promise.resolve(config.l1ChainId),
      log: createLogger('test:operator-guide'),
    });
    const inactive = [
      ...(relayerSettings?.inactive ?? []),
      ...(routes ? getInactiveProofSettings(config, routes, offers) : []),
      ...getInactiveIdentitySettings(config, identityConfig),
    ];
    return { config, relayer: relayerSettings!, routes, offers, inactive };
  }

  it.each(examples)('has a valid example with $name', async ({ settings, isProver }) => {
    await saveKeystore(keystores[0]);
    const example = readExample(settings);
    // The examples of a few settings are for a node that has a relayer already.
    const isWhole = example.RELAYER_MODE !== undefined && example.RELAYER_MODE !== 'collect';
    // The keys of a builder are for the example that has the rest of it.
    const builder = examples.find(({ settings }) => settings.some(([name]) => name === 'L1_BUILDER_IDS'))!;
    const base = [
      ...fullExample.settings,
      ...(settings.some(([name]) => name.startsWith('L1_BUILDER_')) ? builder.settings : []),
    ];
    const { config, relayer, inactive } = await (isWhole
      ? startNode(example, isProver)
      : startNode({ ...readExample(base), ...example }, fullExample.isProver));
    expect(relayer.mode).toEqual(example.RELAYER_MODE ?? 'both');
    expect(inactive).toEqual([]);
    expect(countIgnoredPublisherKeys(config)).toEqual(0);
  });

  it('shares a builder transport across exits, joint bundles, and standalone proofs', async () => {
    const { relayer, offers } = await startNode(
      {
        ...readExample(fullExample.settings),
        RELAYER_EXECUTION_ROUTE: 'builders',
        RELAYER_PROOF_BUNDLES_ENABLED: 'true',
        PROVER_NODE_PROOF_ROUTE: 'protect',
        PROVER_NODE_FAST_PROOF_ROUTE: 'builders',
        L1_BUILDER_IDS: 'EXIT,JOINT,PROOF',
        L1_BUILDER_EXIT_URL: 'https://exit.example.org',
        L1_BUILDER_EXIT_USES: 'exit',
        L1_BUILDER_JOINT_URL: 'https://joint.example.org',
        L1_BUILDER_JOINT_USES: 'joint',
        L1_BUILDER_JOINT_DROPPING_TX_HASHES: 'true',
        L1_BUILDER_PROOF_URL: 'https://proof.example.org',
        L1_BUILDER_PROOF_USES: 'proof,proposal',
        L1_BUILDER_PROOF_DROPPING_TX_HASHES: 'true',
        L1_BUILDER_PROOF_BLOBS: 'true',
      },
      true,
    );
    const { sender, proofBundles } = relayer.execution!;
    const transport = proofBundles!.transport;
    expect(sender.route.type === 'builders' && sender.route.transport).toBe(transport);
    expect(offers!.joint).toBe(transport);
    expect(offers!.alone.discretionary).toBe(transport);
    expect(transport.getEndpointsFor({ type: 'exit', dataBytes: 1 })).toEqual(['EXIT']);
    expect(transport.getEndpointsFor({ type: 'proof', dataBytes: 1, hasExits: true })).toEqual(['JOINT']);
    expect(transport.getEndpointsFor({ type: 'proof', dataBytes: 1 })).toEqual(['PROOF']);
    expect(transport.getEndpointsFor({ type: 'proof', dataBytes: 1, hasProposal: true })).toEqual(['PROOF']);
    expect(offers!.alone.mandatory!.getEndpointsFor({ type: 'proof', dataBytes: 1 })).toEqual([PROTECT_ENDPOINT_ID]);
  });

  it('ignores inactive joint builders on a standalone prover', async () => {
    const { relayer, offers } = await startNode(
      {
        ...readExample(fullExample.settings),
        RELAYER_MODE: 'off',
        PROVER_NODE_PROOF_ROUTE: 'builders',
        L1_BUILDER_IDS: 'PROOF,JOINT',
        L1_BUILDER_PROOF_URL: 'https://proof.example.org',
        L1_BUILDER_PROOF_USES: 'proof',
        L1_BUILDER_JOINT_URL: 'http://joint.example.org',
        L1_BUILDER_JOINT_USES: 'joint',
        L1_BUILDER_JOINT_DROPPING_TX_HASHES: 'true',
      },
      true,
    );
    expect(relayer).toBeUndefined();
    expect(offers!.joint).toBeUndefined();
    expect(offers!.alone.mandatory!.getEndpointsFor({ type: 'proof', dataBytes: 1 })).toEqual(['PROOF']);
  });

  it('has an example for each mode that starts new work', () => {
    const modes = examples.flatMap(({ settings }) => settings.filter(([name]) => name === 'RELAYER_MODE'));
    expect(modes.map(([, mode]) => mode)).toEqual(expect.arrayContaining(['execute', 'prove', 'both']));
  });

  it.each([
    { mode: 'prove', values: 'minimalProve' },
    { mode: 'both', values: 'minimalBoth' },
  ])('has the settings that the prover chart renders for the mode $mode', async ({ mode, values }) => {
    const rendered = JSON.parse(await readFile(chartFixture, 'utf-8'))[values];
    for (const [file, content] of Object.entries(rendered.keystores)) {
      await writeFile(join(directory, 'keys', file), JSON.stringify(content));
    }
    const example = readExample(
      examples.find(({ settings }) => settings.some(([, value]) => value === mode))!.settings,
    );
    // The chart pins a vault and uses keystores. The guide uses the release default and publisher keys.
    const isShared = (name: string) => name.startsWith('RELAYER_') && name !== 'RELAYER_PUBLISHER_PRIVATE_KEYS';
    const chartSettings = Object.keys(rendered.env).filter(name => name !== 'RELAYER_VAULT_ADDRESS');
    expect(chartSettings.filter(isShared).sort()).toEqual(Object.keys(example).filter(isShared).sort());

    const files = { DATA_DIRECTORY: directory, KEY_STORE_DIRECTORY: join(directory, 'keys') };
    const inChart = await startNode({ ...rendered.env, ...files }, rendered.isProver);
    const inGuide = await startNode(example, true);
    // Without the accounts, which are not the same.
    const describeNode = ({ config, relayer, routes, inactive }: Awaited<ReturnType<typeof startNode>>) => ({
      mode: relayer.mode,
      inactive,
      proofRoutes: [routes?.mandatory, routes?.discretionary],
      hasBundles: relayer.execution?.proofBundles !== undefined,
      publishers: relayer.publishers.length,
      route: relayer.execution?.sender.route.type,
      timing: relayer.execution?.policy.rules.timing,
      maxInFlightWei: relayer.maxInFlightWei,
      partialProofs: relayer.partialProofs && { ...relayer.partialProofs, proverId: undefined },
      agents: config.proverAgentCount,
    });
    expect(describeNode(inChart)).toEqual(describeNode(inGuide));
  });

  it.each(keystores.map((keystore, i) => ({ keystore, number: i + 1 })))(
    'has a valid keystore $number',
    async ({ keystore }) => {
      await saveKeystore(keystore);
      const { relayer } = await startNode({ RELAYER_MODE: 'execute', KEY_STORE_DIRECTORY: join(directory, 'keys') });
      expect(relayer.publishers).toHaveLength(2);
    },
  );

  it('only names settings that exist', () => {
    const named = [...guide.matchAll(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g)].map(([name]) => name);
    const settings = named.filter(
      name => NODE_SETTING.test(name) && !name.startsWith('L1_BUILDER_') && !(name in values),
    );
    expect(settings).not.toHaveLength(0);
    expect(settings.filter(name => getMappings(name).length === 0)).toEqual([]);
  });

  it('has every setting of the relayer in its reference, once', () => {
    const names = reference.map(({ name }) => name);
    const expected = Object.values(relayerConfigMappings).map(({ env }) => env!);
    expect(expected.filter(name => names.filter(other => other === name).length !== 1)).toEqual([]);
  });

  it('has the defaults of the node in its reference', async () => {
    const { relayer, routes } = await startNode(readExample(fullExample.settings), true);
    const route = relayer.execution!.sender.route as ProtectRelayRoute;
    // Settings that are unset until the node looks at others.
    const later: Record<string, unknown> = {
      RELAYER_PRIVATE_RPC_FAST: route.fast,
      RELAYER_PRIVATE_RPC_MAX_BLOCKS: route.maxBlocks,
      PROVER_NODE_PROOF_ROUTE: routes!.mandatory,
      PROVER_NODE_FAST_PROOF_ROUTE: routes!.discretionary,
      PROVER_NODE_PRIVATE_RPC_FAST: routes!.privateRpc!.fast,
      PROVER_NODE_FULL_PROOF_PUBLIC_AFTER_BLOCKS: DEFAULT_FULL_PROOF_PUBLIC_AFTER_BLOCKS,
      PROVER_NODE_DISPATCH_LEAD_MS: DEFAULT_DISPATCH_LEAD_MS,
      PROVER_NODE_MAX_EXIT_PLANNING_MS: DEFAULT_MAX_EXIT_PLANNING_MS,
    };
    const rows = reference
      .filter(({ name }) => name !== 'L1_CHAIN_ID') // The network sets the chain.
      .flatMap(row => getMappings(row.name).map(mapping => ({ ...row, mapping })));
    expect(rows).not.toHaveLength(0);
    const isEmpty = (value: unknown) => value === undefined || (Array.isArray(value) && value.length === 0);
    const expected = rows.map(({ name, mapping }) => [name, mapping.defaultValue ?? later[name]]);
    const documented = rows.map(({ name, defaultText, mapping }, i) => {
      const [value] = defaultText.split(' ');
      // Words are for a setting without a default of its own.
      const isValue = !isEmpty(expected[i][1]) || /^(\d|true|false)/.test(value);
      return [name, !isValue ? expected[i][1] : mapping.parseEnv ? mapping.parseEnv(value) : value];
    });
    expect(documented).toEqual(expected);
  });
});
