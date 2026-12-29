import { type L1Builder, type OfferShape, getDefaultL1Builders } from '@aztec-labs/ethereum/private-bundles';
import { SecretValue } from '@aztec-labs/foundation/config';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { createLogger } from '@aztec-labs/foundation/log';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import type { Hex } from 'viem';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';
import { foundry, hoodi, mainnet, sepolia } from 'viem/chains';

import { loadDefaultBuilders } from './default-builders.js';
import { RelayerConfigError } from './errors.js';
import { BUILDER_KEY_FILE_PREFIX, resolveProofBundlesConfig } from './proof-bundles-config.js';

describe('default builders', () => {
  const log = createLogger('relayer:test:default-builders');
  const accounts = [EthAddress.random(), EthAddress.random()];
  const joint: OfferShape = { type: 'proof', hasExits: true, dataBytes: 100 };
  const defaultIds = getDefaultL1Builders(mainnet.id).map(({ id }) => id);

  let dataDirectory: string;

  beforeEach(async () => {
    dataDirectory = await mkdtemp(join(tmpdir(), 'relayer-builders-'));
  });

  afterEach(async () => {
    await rm(dataDirectory, { recursive: true, force: true });
  });

  const makeConfig = () => ({
    relayerEnabled: true,
    relayerProofBundlesEnabled: true,
    relayerBundleSimulationMaxGas: 50_000_000,
    relayerExecutionRoute: 'private' as const,
    relayerScreeningMethod: 'simulateV1' as const,
    enableProverNode: true,
    dataDirectory,
    l1ChainId: mainnet.id as number,
    l1RpcUrls: ['https://rpc.example'],
    l1Builders: undefined as L1Builder[] | undefined,
  });
  type Overrides = Partial<ReturnType<typeof makeConfig>>;

  const load = (overrides: Overrides = {}, actualChainId?: number) => {
    const config = { ...makeConfig(), ...overrides };
    return loadDefaultBuilders(config, { getL1ChainId: () => Promise.resolve(actualChainId ?? config.l1ChainId), log });
  };

  /** Does what the node does when it starts, and returns where its bundles go. */
  const resolve = async (overrides: Overrides = {}) => {
    const config = { ...makeConfig(), ...overrides };
    return resolveProofBundlesConfig(config, accounts, false, { defaultBuilders: await load(overrides) });
  };

  const makeBuilder = (id: string): L1Builder => ({
    id,
    url: new SecretValue('https://builder.example'),
    authKey: new SecretValue(generatePrivateKey()),
    uses: ['joint'],
    droppingTxHashes: true,
    blobs: false,
  });

  it('get the proofs with exits on mainnet, and nothing else', async () => {
    const { transport } = (await resolve())!;
    expect(transport.getEndpointsFor(joint)).toEqual(defaultIds);
    const others: OfferShape[] = [
      { type: 'proof', dataBytes: 100 },
      { type: 'exit', dataBytes: 100 },
      { ...joint, hasProposal: true },
    ];
    others.forEach(shape => expect(transport.getEndpointsFor(shape)).toEqual([]));
  });

  it('get nothing if the operator lists any builder, also only one', async () => {
    const { transport } = (await resolve({ l1Builders: [makeBuilder('MINE')] }))!;
    expect(transport.getEndpointsFor(joint)).toEqual(['MINE']);
    await expect(readdir(dataDirectory)).resolves.toEqual([]);
  });

  it.each<[string, () => L1Builder[]]>([
    ['is empty', () => []],
    ['has none for these bundles', () => [{ ...makeBuilder('MINE'), uses: ['proof'] }]],
  ])('do not take the place of a list that %s', async (_, getBuilders) => {
    await expect(resolve({ l1Builders: getBuilders() })).rejects.toThrow(/L1_BUILDER_IDS/);
  });

  it.each<[string, Overrides]>([
    ['the bundles', { relayerProofBundlesEnabled: false }],
    ['the relayer', { relayerEnabled: false }],
  ])('do not turn on %s', async (_, overrides) => {
    await expect(load(overrides)).resolves.toBeUndefined();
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
    await expect(load({ l1ChainId }, mainnet.id)).resolves.toBeUndefined();
    await expect(resolve({ l1ChainId })).rejects.toThrow(/L1_BUILDER_IDS/);
    await expect(readdir(dataDirectory)).resolves.toEqual([]);
  });

  it('get nothing if the node is set to mainnet and L1 is another chain', async () => {
    await expect(load({}, sepolia.id)).rejects.toThrow(RelayerConfigError);
    await expect(readdir(dataDirectory)).resolves.toEqual([]);
  });

  it('each have a key of their own, which stays after a restart', async () => {
    const getAddresses = (builders?: L1Builder[]) =>
      builders!.map(({ authKey }) => privateKeyToAddress(authKey.getValue()));
    const addresses = getAddresses(await load());
    expect(new Set(addresses).size).toEqual(defaultIds.length);
    expect(getAddresses(await load())).toEqual(addresses);

    const files = await readdir(dataDirectory);
    const saved = await Promise.all(files.map(file => readFile(join(dataDirectory, file), 'utf-8')));
    expect(saved.map(key => privateKeyToAddress(key.trim() as Hex)).sort()).toEqual([...addresses].sort());
  });

  it('do not have the key of an account of the node, and the error says where the key is', async () => {
    const key = generatePrivateKey();
    await load();
    const [file] = await readdir(dataDirectory);
    await writeFile(join(dataDirectory, file), key);
    const defaultBuilders = await load();
    const resolveWrong = () =>
      resolveProofBundlesConfig(makeConfig(), [EthAddress.fromString(privateKeyToAddress(key))], false, {
        defaultBuilders,
      });
    expect(resolveWrong).toThrow(RelayerConfigError);
    expect(resolveWrong).toThrow(BUILDER_KEY_FILE_PREFIX);
    expect(resolveWrong).not.toThrow(key.slice(2));
  });
});
