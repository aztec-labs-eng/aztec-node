import {
  type L1Builder,
  type ListedL1Builder,
  type OfferShape,
  getDefaultL1Builders,
} from '@aztec-labs/ethereum/private-bundles';
import { SecretValue } from '@aztec-labs/foundation/config';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { createLogger } from '@aztec-labs/foundation/log';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import type { Hex } from 'viem';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';
import { foundry, hoodi, mainnet, sepolia } from 'viem/chains';

import { loadBuilders } from './builder-loader.js';
import type { RelayRouteType } from './config.js';
import { RelayerConfigError } from './errors.js';
import { BUILDER_KEY_FILE_PREFIX } from './l1-builders.js';
import { resolveProofBundlesConfig } from './proof-bundles-config.js';
import type { RelayerMode } from './relayer-mode.js';
import type { ScreeningMethod } from './screening-config.js';
import { describeRelayRoute, resolveRelaySenderConfig } from './sender-config.js';

describe('L1 builders of a node', () => {
  const log = createLogger('relayer:test:default-builders');
  const accounts = [EthAddress.random(), EthAddress.random()];
  const joint: OfferShape = { type: 'proof', hasExits: true, dataBytes: 100 };
  const exit: OfferShape = { type: 'exit', dataBytes: 100 };
  const defaultIds = getDefaultL1Builders(mainnet.id).map(({ id }) => id);

  let dataDirectory: string;

  beforeEach(async () => {
    dataDirectory = await mkdtemp(join(tmpdir(), 'relayer-builders-'));
  });

  afterEach(async () => {
    await rm(dataDirectory, { recursive: true, force: true });
  });

  const makeConfig = () => ({
    relayerMode: 'execute' as RelayerMode,
    relayerProofBundlesEnabled: undefined as boolean | undefined,
    proverNodeDisableProofPublish: false,
    relayerBundleSimulationMaxGas: 50_000_000,
    relayerExecutionRoute: 'protect' as RelayRouteType,
    relayerMinProfitWei: 0n,
    relayerScreeningMethod: 'simulateV1' as ScreeningMethod,
    enableProverNode: true,
    dataDirectory,
    l1ChainId: mainnet.id as number,
    l1RpcUrls: ['https://rpc.example'],
    l1Builders: undefined as ListedL1Builder[] | undefined,
  });
  type Overrides = Partial<ReturnType<typeof makeConfig>>;

  const load = (overrides: Overrides = {}, actualChainId?: number, sendsProofs = false) => {
    const config = { ...makeConfig(), ...overrides };
    const getL1ChainId = () => Promise.resolve(actualChainId ?? config.l1ChainId);
    return loadBuilders(config, { sendsProofs, getL1ChainId, log });
  };

  /** Does what the node does when it starts, and returns where its bundles go. */
  const resolve = async (overrides: Overrides = {}) => {
    const config = { ...makeConfig(), ...overrides };
    return resolveProofBundlesConfig(
      config,
      { payee: EthAddress.random(), accounts },
      { builders: await load(overrides) },
    );
  };

  /** The same for the route of the executions. */
  const resolveRoute = async (overrides: Overrides = {}) => {
    const routed = { relayerProofBundlesEnabled: false, relayerExecutionRoute: 'builders' as const, ...overrides };
    const { route } = resolveRelaySenderConfig(
      { ...makeConfig(), ...routed },
      { payee: EthAddress.random(), accounts },
      { builders: await load(routed) },
    );
    return route;
  };

  const makeBuilder = (id: string): L1Builder => ({
    id,
    url: new SecretValue('https://builder.example'),
    authKey: new SecretValue(generatePrivateKey()),
    uses: ['joint'],
    droppingTxHashes: true,
    blobs: false,
  });

  it('get the proofs with exits on mainnet, and no proof alone nor a proposal', async () => {
    const { transport } = (await resolve()).proofBundles!;
    expect(transport.getEndpointsFor(joint)).toEqual(defaultIds);
    const others: OfferShape[] = [
      { type: 'proof', dataBytes: 100 },
      { ...joint, hasProposal: true },
    ];
    others.forEach(shape => expect(transport.getEndpointsFor(shape)).toEqual([]));
  });

  it('all get each execution if the operator chooses that route, and the log says so', async () => {
    const route = await resolveRoute();
    expect(route.type === 'builders' && route.transport.getEndpointsFor(exit)).toEqual(defaultIds);
    defaultIds.forEach(id => expect(describeRelayRoute(route)).toContain(id));
  });

  it('get no executions if the operator lists any builder', async () => {
    const route = await resolveRoute({ l1Builders: [{ ...makeBuilder('MINE'), uses: ['exit'] }] });
    expect(route.type === 'builders' && route.transport.getEndpointsFor(exit)).toEqual(['MINE']);
    await expect(resolveRoute({ l1Builders: [makeBuilder('MINE')] })).rejects.toThrow(/L1_BUILDER_<ID>_USES/);
    await expect(resolveRoute({ l1Builders: [] })).rejects.toThrow(/L1_BUILDER_IDS/);
    await expect(resolveRoute({ l1ChainId: sepolia.id })).rejects.toThrow(/L1_BUILDER_IDS/);
    await expect(readdir(dataDirectory)).resolves.toEqual([]);
  });

  it('get nothing if the operator lists any builder, also only one', async () => {
    const { transport } = (await resolve({ l1Builders: [makeBuilder('MINE')] })).proofBundles!;
    expect(transport.getEndpointsFor(joint)).toEqual(['MINE']);
    await expect(readdir(dataDirectory)).resolves.toEqual([]);
  });

  it.each<[string, () => L1Builder[]]>([
    ['is empty', () => []],
    ['has none for these bundles', () => [{ ...makeBuilder('MINE'), uses: ['proof'] }]],
  ])('do not take the place of a list that %s', async (_, getBuilders) => {
    const l1Builders = getBuilders();
    await expect(resolve({ l1Builders, relayerProofBundlesEnabled: true })).rejects.toThrow(/L1_BUILDER_IDS/);
    await expect(resolve({ l1Builders })).resolves.toEqual({
      noBundlesReason: expect.stringMatching(/L1_BUILDER_IDS/),
    });
  });

  it.each<[string, Overrides]>([
    ['the bundles', { relayerProofBundlesEnabled: false }],
    ['the bundles of a node that does not prove', { enableProverNode: false }],
    ['the bundles of a prover that does not publish', { proverNodeDisableProofPublish: true }],
    ['the bundles of a relayer that screens with traces', { relayerScreeningMethod: 'trace' }],
    ['the relayer', { relayerMode: 'off' }],
    ['the relayer, whatever its route', { relayerMode: 'off', relayerExecutionRoute: 'builders' }],
    ['the executions, for only proofs', { relayerMode: 'prove', relayerExecutionRoute: 'builders' }],
    ['the executions, for only collecting', { relayerMode: 'collect', relayerExecutionRoute: 'builders' }],
  ])('do not turn on %s', async (_, overrides) => {
    await expect(load(overrides, sepolia.id)).resolves.toEqual([]);
    await expect(readdir(dataDirectory)).resolves.toEqual([]);
  });

  it.each<[string, number | undefined]>([
    ['Sepolia', sepolia.id],
    ['Hoodi', hoodi.id],
    ['a local chain', foundry.id],
    ['a chain that is not known', 123_456],
    ['no chain', undefined],
  ])('do not exist for %s, whatever chain L1 is', async (_, chainId) => {
    const l1ChainId = chainId as number;
    await expect(load({ l1ChainId }, mainnet.id)).resolves.toEqual([]);
    await expect(resolve({ l1ChainId, relayerProofBundlesEnabled: true })).rejects.toThrow(/L1_BUILDER_IDS/);
    await expect(readdir(dataDirectory)).resolves.toEqual([]);
  });

  it('get nothing if the node is set to mainnet and L1 is another chain', async () => {
    await expect(load({}, sepolia.id)).rejects.toThrow(RelayerConfigError);
    const executions = { relayerProofBundlesEnabled: false, relayerExecutionRoute: 'builders' as const };
    await expect(load(executions, sepolia.id)).rejects.toThrow(RelayerConfigError);
    await expect(readdir(dataDirectory)).resolves.toEqual([]);
  });

  it('each have a key of their own, which stays after a restart', async () => {
    const getAddresses = (builders: L1Builder[]) =>
      builders.map(({ authKey }) => privateKeyToAddress(authKey.getValue()));
    const addresses = getAddresses(await load());
    expect(new Set(addresses).size).toEqual(defaultIds.length);
    expect(getAddresses(await load())).toEqual(addresses);

    const files = await readdir(dataDirectory);
    const saved = await Promise.all(files.map(file => readFile(join(dataDirectory, file), 'utf-8')));
    expect(saved.map(key => privateKeyToAddress(key.trim() as Hex)).sort()).toEqual([...addresses].sort());
  });

  it('also have a key if the operator lists them without one, unless they get nothing', async () => {
    const [listed, withKey, unused] = [makeBuilder('MINE'), makeBuilder('OTHER'), makeBuilder('UNUSED')];
    const l1Builders: ListedL1Builder[] = [
      { ...listed, authKey: undefined },
      withKey,
      { ...unused, authKey: undefined, uses: ['proof', 'proposal'] },
    ];
    const [created, given, ...others] = await load({ l1Builders });
    expect(others).toEqual([]);
    expect(given.authKey.getValue()).toEqual(withKey.authKey.getValue());
    await expect(readdir(dataDirectory)).resolves.toEqual([`${BUILDER_KEY_FILE_PREFIX}mine`]);
    const [again] = await load({ l1Builders });
    expect(again.authKey.getValue()).toEqual(created.authKey.getValue());

    // The proofs without exits need no relayer.
    const ofProofs = await load({ l1Builders, relayerMode: 'off' }, undefined, true);
    expect(ofProofs.map(({ id }) => id)).toEqual(['UNUSED']);
    await expect(readdir(dataDirectory)).resolves.toHaveLength(2);
  });

  it('do not have the key of an account of the node, and the error says where the key is', async () => {
    const key = generatePrivateKey();
    await load();
    const [file] = await readdir(dataDirectory);
    await writeFile(join(dataDirectory, file), key);
    const builders = await load();
    const resolveWrong = () =>
      resolveProofBundlesConfig(
        makeConfig(),
        { payee: EthAddress.random(), accounts: [EthAddress.fromString(privateKeyToAddress(key))] },
        { builders },
      );
    expect(resolveWrong).toThrow(RelayerConfigError);
    expect(resolveWrong).toThrow(BUILDER_KEY_FILE_PREFIX);
    expect(resolveWrong).not.toThrow(key.slice(2));
  });
});
