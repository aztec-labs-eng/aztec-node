import type { L1Builder, L1BuilderUse } from '@aztec-labs/ethereum/private-bundles';
import { pick } from '@aztec-labs/foundation/collection';
import { SecretValue, getConfigFromMappings, getDefaultConfig } from '@aztec-labs/foundation/config';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { inspect } from '@aztec-labs/foundation/inspect';
import {
  type EthPrivateKey,
  type KeyStore,
  KeystoreManager,
  RemoteSigner,
  mergeKeystores,
} from '@aztec-labs/node-keystore';
import { type RelayManifest, RelayPayloadType } from '@aztec-labs/relay-lib';
import { makeRelayManifest } from '@aztec-labs/relay-lib/test';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import type { Hex } from 'viem';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';
import { foundry, mainnet, sepolia } from 'viem/chains';

import {
  type RelayerAccountSourceConfig,
  type RelayerConfig,
  RelayerConfigError,
  type RelayerL1Config,
  type RelayerProverConfig,
  type RelayerStorageConfig,
  createKeyStoreForRelayer,
  relayerConfigMappings,
} from './config.js';
import { resolveRelayerSettings, resolveRelayerVault } from './settings.js';

const vault = EthAddress.random();
const payee = EthAddress.random();
/** All the settings of the node that the relayer looks at. */
type NodeConfig = RelayerConfig &
  RelayerAccountSourceConfig &
  RelayerStorageConfig &
  RelayerL1Config &
  RelayerProverConfig;

const web3SignerUrl = 'http://web3signer:9000';

const randomKey = () => generatePrivateKey() as EthPrivateKey;
const addressOf = (key: EthPrivateKey) => EthAddress.fromString(privateKeyToAddress(key));

function makeConfig(overrides: Partial<NodeConfig> = {}) {
  return {
    ...getDefaultConfig(relayerConfigMappings),
    relayerEnabled: true,
    relayerVaultAddress: vault,
    relayerPayeeAddress: payee,
    relayerExecutionRoute: 'ordinary' as const,
    relayerMinProfitWei: 0n,
    dataDirectory: '/data',
    l1ChainId: sepolia.id,
    l1RpcUrls: ['http://l1-node:8545/some-key'],
    ...overrides,
  };
}

/** Resolves settings as the node does, from the accounts in the environment plus those of its other roles. */
function resolveFromEnv(config: NodeConfig, ...otherRoles: KeyStore[]) {
  const relayer = createKeyStoreForRelayer(config);
  const keyStores = relayer ? [...otherRoles, relayer] : otherRoles;
  return resolveRelayerSettings(
    config,
    keyStores.length > 0 ? new KeystoreManager(mergeKeystores(keyStores)) : undefined,
  );
}

/** Resolves settings as the node does with a keystore directory. */
function resolveFromFiles(
  overrides: Partial<RelayerConfig & RelayerAccountSourceConfig & RelayerProverConfig>,
  ...keyStores: [KeyStore, ...KeyStore[]]
) {
  const config = makeConfig({ keyStoreDirectory: '/keystore', relayerPayeeAddress: undefined, ...overrides });
  return resolveRelayerSettings(config, new KeystoreManager(mergeKeystores(keyStores)));
}

describe('relayer configuration', () => {
  it('is disabled by default and then needs no other setting', () => {
    const config = { ...getDefaultConfig(relayerConfigMappings), l1ChainId: mainnet.id, l1RpcUrls: [] };
    expect(createKeyStoreForRelayer(config)).toBeUndefined();
    expect(resolveRelayerSettings(config, undefined)).toBeUndefined();
  });

  it('ignores its accounts while disabled, even if another role uses them', () => {
    const key = randomKey();
    const config = makeConfig({ relayerEnabled: false, relayerPublisherPrivateKeys: [new SecretValue(key)] });
    expect(resolveFromEnv(config, { schemaVersion: 1, prover: key })).toBeUndefined();
  });

  it('sends nothing to the servers of apps unless the operator says so', () => {
    const config = makeConfig({ relayerPublisherPrivateKeys: [new SecretValue(randomKey())] });
    expect(resolveFromEnv(config)!.lookups.appServers).toBe(false);
    expect(resolveFromEnv({ ...config, relayerAppServersEnabled: true })!.lookups.appServers).toBe(true);
  });

  describe('kinds of requests', () => {
    const [portal, other] = [EthAddress.random(), EthAddress.random()];
    const names = [
      'RELAYER_VANILLA_ENABLED',
      'RELAYER_L1_RESOLVERS_ENABLED',
      'RELAYER_APP_SERVERS_ENABLED',
      'RELAYER_OXIDE_ENABLED',
      'RELAYER_ALLOWED_OXIDE_PORTALS',
    ] as const;
    /** Resolves the settings that the environment has, as the node does. */
    const resolveEnv = (env: Partial<Record<(typeof names)[number], string>>) => {
      const { env: original } = process;
      process.env = env;
      try {
        const keys = { relayerPublisherPrivateKeys: [new SecretValue(randomKey())] };
        const read = pick(
          getConfigFromMappings(relayerConfigMappings),
          'relayerVanillaEnabled',
          'relayerL1ResolversEnabled',
          'relayerAppServersEnabled',
          'relayerOxideEnabled',
          'relayerAllowedOxidePortals',
        );
        return resolveFromEnv(makeConfig({ ...keys, ...read }))!;
      } finally {
        process.env = original;
      }
    };

    it('are the vanilla ones and those with L1 resolvers by default, with any portal', () => {
      const { policy } = resolveEnv({});
      expect(policy.rules).toMatchObject({
        payloadTypes: {
          [RelayPayloadType.VANILLA]: true,
          [RelayPayloadType.L1_RESOLVER]: true,
          [RelayPayloadType.PLAIN_HTTP]: false,
          [RelayPayloadType.OXIDE_WITHDRAWAL]: false,
        },
        oxidePortals: undefined,
      });
    });

    it('can be only the withdrawals from some portals of Oxide, whose fleets do not need the servers of apps', () => {
      const { policy, lookups } = resolveEnv({
        RELAYER_VANILLA_ENABLED: 'false',
        RELAYER_L1_RESOLVERS_ENABLED: 'false',
        RELAYER_APP_SERVERS_ENABLED: 'false',
        RELAYER_OXIDE_ENABLED: 'true',
        RELAYER_ALLOWED_OXIDE_PORTALS: ` ${portal}, ${other.toChecksumString()} `,
      });
      expect(policy.rules).toMatchObject({
        payloadTypes: {
          [RelayPayloadType.VANILLA]: false,
          [RelayPayloadType.L1_RESOLVER]: false,
          [RelayPayloadType.PLAIN_HTTP]: false,
          [RelayPayloadType.OXIDE_WITHDRAWAL]: true,
        },
        oxidePortals: [portal, other],
      });
      expect(lookups).toMatchObject({ l1Resolvers: false, appServers: false, oxide: expect.anything() });
    });

    it.each(['', ' ', ',', ' , '])('cannot have an empty list of portals: "%s"', value => {
      const resolve = () => resolveEnv({ RELAYER_ALLOWED_OXIDE_PORTALS: value });
      expect(resolve).toThrow(RelayerConfigError);
      expect(resolve).toThrow('RELAYER_ALLOWED_OXIDE_PORTALS');
    });

    it.each([
      ['zero', EthAddress.ZERO.toString()],
      ['an address without a prefix', other.toString().slice(2)],
      ['an address that is too short', other.toString().slice(0, -1)],
      ['an L2 address', AztecAddress.fromNumberUnsafe(5).toString()],
      ['an address with a wrong checksum', '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAeD'.replace('aA', 'Aa')],
      ['nothing', ''],
    ])('cannot have %s among the portals, and the error says where', (_, entry) => {
      const resolve = () => resolveEnv({ RELAYER_ALLOWED_OXIDE_PORTALS: `${portal},${entry}` });
      expect(resolve).toThrow('entry 2 of RELAYER_ALLOWED_OXIDE_PORTALS');
      expect(resolve).not.toThrow(entry || 'undefined');
    });
  });

  describe('hosts of apps', () => {
    const allow = (value: string | undefined) => {
      const hosts = value === undefined ? undefined : relayerConfigMappings.relayerAllowedHttpHosts.parseEnv!(value);
      const keys = { relayerPublisherPrivateKeys: [new SecretValue(randomKey())] };
      const { allowedHosts } = resolveFromEnv(makeConfig({ ...keys, relayerAllowedHttpHosts: hosts }))!.lookups;
      return (host: string) => allowedHosts.has(new URL(`https://${host}/`));
    };

    it('are all allowed without a list', () => {
      expect(allow(undefined)('any.example')).toBe(true);
    });

    it.each([
      ['Quotes.Example', 'quotes.example'],
      ['quotes.example.', 'QUOTES.example'],
      ['other.example , quotes.example ', 'quotes.example.'],
      ['BÜCHER.example', 'xn--bcher-kva.example'],
      ['xn--bcher-kva.example', 'bücher.example'],
      ['my_app.example', 'my_app.example'],
      [`${'a'.repeat(63)}.example`, `${'a'.repeat(63)}.example`],
    ])('with "%s" include %s and nothing around it', (value, host) => {
      const isAllowed = allow(value);
      expect(isAllowed(host)).toBe(true);
      expect(isAllowed(`x.${host}`)).toBe(false);
      expect(isAllowed(`x${host}`)).toBe(false);
      expect(isAllowed('example')).toBe(false);
    });

    it.each(['', ' ', ',', ' , '])('cannot be an empty list: "%s"', value => {
      expect(() => allow(value)).toThrow(RelayerConfigError);
      expect(() => allow(value)).toThrow('RELAYER_ALLOWED_HTTP_HOSTS');
    });

    it.each([
      'https://quotes.example',
      'quotes.example/path',
      'quotes.example:443',
      'quotes.example:8443',
      'user@quotes.example',
      '*.example',
      '*',
      '.quotes.example',
      'quotes..example',
      'quotes.example..',
      'quotes.example?x',
      'quotes%2eexample',
      'quotes example',
      '-quotes.example',
      'localhost',
      '203.0.113.7',
      '0x7f.1',
      '2130706433',
      '::1',
      '[::1]',
      `${'a'.repeat(64)}.example`,
      Array(130).fill('a').join('.'),
      '',
    ])('cannot have "%s", and the error says where but not what', entry => {
      expect(() => allow(`ok.example,${entry}`)).toThrow('entry 2 of RELAYER_ALLOWED_HTTP_HOSTS');
      if (entry.length > 1) {
        expect(() => allow(`ok.example,${entry}`)).not.toThrow(entry);
      }
    });

    it('do not turn on the requests to them', () => {
      const keys = { relayerPublisherPrivateKeys: [new SecretValue(randomKey())] };
      const { lookups } = resolveFromEnv(makeConfig({ ...keys, relayerAllowedHttpHosts: ['quotes.example'] }))!;
      expect([lookups.appServers, lookups.oxide]).toEqual([false, undefined]);
    });
  });

  it('does not finalize withdrawals from Oxide unless the operator says so', () => {
    const config = makeConfig({ relayerPublisherPrivateKeys: [new SecretValue(randomKey())] });
    expect(resolveFromEnv(config)!.lookups.oxide).toBeUndefined();
    expect(resolveFromEnv({ ...config, relayerAppServersEnabled: true })!.lookups.oxide).toBeUndefined();
    const times = { relayerOxideAttestationTimeoutMs: 2000, relayerOxideFinalizationTimeoutMs: 3000 };
    expect(resolveFromEnv({ ...config, ...times, relayerOxideEnabled: true })!.lookups).toMatchObject({
      appServers: false,
      oxide: { attestationTimeoutMs: 2000, finalizationTimeoutMs: 3000 },
    });
  });

  it.each([
    ['ATTESTATION', { relayerOxideAttestationTimeoutMs: 3600_000 }],
    ['ATTESTATION', { relayerOxideAttestationTimeoutMs: 0 }],
    ['FINALIZATION', { relayerOxideFinalizationTimeoutMs: 3600_000 }],
    ['FINALIZATION', { relayerOxideFinalizationTimeoutMs: NaN }],
  ])('does not wait for the enclaves of Oxide for any time: %s %o', (name, overrides) => {
    const config = makeConfig({ relayerPublisherPrivateKeys: [new SecretValue(randomKey())], ...overrides });
    expect(() => resolveFromEnv({ ...config, relayerOxideEnabled: true })).toThrow(`RELAYER_OXIDE_${name}_TIMEOUT_MS`);
    expect(resolveFromEnv(config)!.lookups.oxide).toBeUndefined();
  });

  it('checks the name of the relayer', () => {
    const config = makeConfig({ relayerPublisherPrivateKeys: [new SecretValue(randomKey())] });
    expect(resolveFromEnv({ ...config, relayerId: 'my-relayer.1' })!.id).toEqual('my-relayer.1');
    expect(() => resolveFromEnv({ ...config, relayerId: 'my relayer' })).toThrow(/RELAYER_ID/);
  });

  it('needs a data directory', () => {
    const config = makeConfig({
      dataDirectory: undefined,
      relayerPublisherPrivateKeys: [new SecretValue(randomKey())],
    });
    expect(() => resolveFromEnv(config)).toThrow(RelayerConfigError);
    expect(() => resolveFromEnv(config)).toThrow(/DATA_DIRECTORY/);
    expect(resolveFromEnv({ ...config, relayerEnabled: false })).toBeUndefined();
  });

  describe('vault', () => {
    const rollup = { l1ChainId: 1, rollup: EthAddress.random(), rollupVersion: 6 };
    const { parseEnv } = relayerConfigMappings.relayerVaultAddress;
    let defaults: RelayManifest[];

    beforeAll(async () => {
      defaults = [
        await makeRelayManifest({ ...rollup, rollupVersion: 7 }),
        await makeRelayManifest(rollup),
        await makeRelayManifest({ ...rollup, rollup: EthAddress.random() }),
      ];
    });

    const resolve = (relayerVaultAddress?: EthAddress, overrides = {}) =>
      resolveRelayerVault(makeConfig({ relayerVaultAddress }), payee, { ...rollup, ...overrides }, defaults);

    it('is the default of the rollup if the operator does not set one', () => {
      expect(resolve()).toEqual({ address: defaults[1].vault, source: 'default' });
    });

    it('is the one that the operator sets, known or not, also if it is the default', () => {
      for (const address of [EthAddress.random(), ...defaults.map(({ vault }) => vault)]) {
        expect(resolve(address)).toEqual({ address, source: 'setting' });
      }
      expect(resolve(vault, { l1ChainId: 5 })).toEqual({ address: vault, source: 'setting' });
    });

    it.each([
      ['L1 chain', { l1ChainId: 5 }],
      ['rollup', { rollup: EthAddress.random() }],
      ['rollup version', { rollupVersion: 8 }],
    ])('has to be set if there is no default for the %s', (_, overrides) => {
      expect(() => resolve(undefined, overrides)).toThrow(RelayerConfigError);
      expect(() => resolve(undefined, overrides)).toThrow(/set RELAYER_VAULT_ADDRESS/);
    });

    it('has to be set if this release has no defaults', () => {
      expect(() => resolveRelayerVault(makeConfig({ relayerVaultAddress: undefined }), payee, rollup, [])).toThrow(
        /set RELAYER_VAULT_ADDRESS/,
      );
    });

    it.each(['', ' ', EthAddress.ZERO.toString()])('is not the default if the setting has no address: "%s"', value => {
      const config = makeConfig({
        relayerVaultAddress: parseEnv!(value),
        relayerPublisherPrivateKeys: [new SecretValue(randomKey())],
      });
      expect(() => resolveFromEnv(config)).toThrow(/RELAYER_VAULT_ADDRESS is empty or zero/);
      expect(() => resolveRelayerVault(config, payee, rollup, defaults)).toThrow(RelayerConfigError);
      expect(resolveFromEnv({ ...config, relayerEnabled: false })).toBeUndefined();
    });

    it('is read from the environment also if it is empty', () => {
      const { RELAYER_VAULT_ADDRESS: previous } = process.env;
      const read = (value: string | undefined) => {
        if (value === undefined) {
          delete process.env.RELAYER_VAULT_ADDRESS;
        } else {
          process.env.RELAYER_VAULT_ADDRESS = value;
        }
        return getConfigFromMappings(relayerConfigMappings).relayerVaultAddress;
      };
      try {
        expect(read(undefined)).toBeUndefined();
        expect(read('')).toEqual(EthAddress.ZERO);
        expect(read(vault.toString())).toEqual(vault);
      } finally {
        read(previous);
      }
    });

    it('cannot be the payee, also if it is the default', () => {
      const config = makeConfig({ relayerVaultAddress: undefined });
      expect(() => resolveRelayerVault(config, defaults[1].vault, rollup, defaults)).toThrow(RelayerConfigError);
      expect(() => resolveRelayerVault(config, defaults[1].vault, rollup, defaults)).toThrow(/RELAYER_PAYEE_ADDRESS/);
    });
  });

  describe('accounts from the environment', () => {
    it('uses private keys on a node without other roles', () => {
      const keys = [randomKey(), randomKey()];
      const config = makeConfig({ relayerPublisherPrivateKeys: keys.map(key => new SecretValue(key)) });
      expect(resolveFromEnv(config)).toMatchObject({ payee, publishers: keys.map(addressOf) });
    });

    it('uses private keys when the node has a remote signer for other roles', () => {
      const key = randomKey();
      const config = makeConfig({ relayerPublisherPrivateKeys: [new SecretValue(key)], web3SignerUrl });
      expect(resolveFromEnv(config)).toMatchObject({ payee, publishers: [addressOf(key)] });
    });

    it('signs with the remote signer of the node for addresses, without changing the one of other roles', () => {
      const publisher = EthAddress.random();
      const config = makeConfig({ relayerPublisherAddresses: [publisher], web3SignerUrl });
      expect(resolveFromEnv(config)).toMatchObject({ payee, publishers: [publisher] });

      const proverPublisher = EthAddress.random();
      const proverKeyStore: KeyStore = {
        schemaVersion: 1,
        remoteSigner: 'http://other-signer:9000',
        prover: { id: EthAddress.random(), publisher: [proverPublisher] },
      };
      const manager = new KeystoreManager(mergeKeystores([proverKeyStore, createKeyStoreForRelayer(config)!]));
      expect(manager.createProverSigners()!.signers).toEqual([
        new RemoteSigner(proverPublisher, 'http://other-signer:9000'),
      ]);
    });

    it.each([
      ['a zero vault', { relayerVaultAddress: EthAddress.ZERO }, /RELAYER_VAULT_ADDRESS/],
      ['no payee', { relayerPayeeAddress: undefined }, /RELAYER_PAYEE_ADDRESS/],
      ['a zero payee', { relayerPayeeAddress: EthAddress.ZERO }, /RELAYER_PAYEE_ADDRESS/],
      ['the vault as payee', { relayerPayeeAddress: vault }, /RELAYER_PAYEE_ADDRESS.*RELAYER_VAULT_ADDRESS/],
      ['no accounts', { relayerPublisherPrivateKeys: [] }, /RELAYER_PUBLISHER_PRIVATE_KEYS/],
      ['keys and addresses', { relayerPublisherAddresses: [EthAddress.random()], web3SignerUrl }, /not both/],
      [
        'addresses without a remote signer',
        { relayerPublisherPrivateKeys: [], relayerPublisherAddresses: [EthAddress.random()] },
        /WEB3_SIGNER_URL/,
      ],
    ])('rejects %s', (_, overrides, message) => {
      const config = makeConfig({ relayerPublisherPrivateKeys: [new SecretValue(randomKey())], ...overrides });
      expect(() => resolveFromEnv(config)).toThrow(RelayerConfigError);
      expect(() => resolveFromEnv(config)).toThrow(message);
    });
  });

  describe('accounts from the keystore', () => {
    it.each([1, 2] as const)('uses the relayer of a v%i keystore that has no other role', schemaVersion => {
      const key = randomKey();
      expect(resolveFromFiles({}, { schemaVersion, relayer: { payee, publisher: key } })).toMatchObject({
        payee,
        publishers: [addressOf(key)],
      });
    });

    it('accepts the same payee in the environment and rejects another', () => {
      const keyStore: KeyStore = { schemaVersion: 1, relayer: { payee, publisher: randomKey() } };
      expect(resolveFromFiles({ relayerPayeeAddress: payee }, keyStore)?.payee).toEqual(payee);
      expect(() => resolveFromFiles({ relayerPayeeAddress: EthAddress.random() }, keyStore)).toThrow(
        /RELAYER_PAYEE_ADDRESS.*'relayer.payee'/,
      );
    });

    it('rejects the vault as payee', () => {
      const keyStore: KeyStore = { schemaVersion: 1, relayer: { payee: vault, publisher: randomKey() } };
      expect(() => resolveFromFiles({}, keyStore)).toThrow(RelayerConfigError);
      expect(() => resolveFromFiles({}, keyStore)).toThrow(/'relayer.payee'.*RELAYER_VAULT_ADDRESS/);
    });

    it('rejects a keystore without a relayer, and does not use the accounts of another role', () => {
      expect(() => resolveFromFiles({}, { schemaVersion: 1, prover: randomKey() })).toThrow(/'relayer'.*keystore/);
    });

    it.each([
      ['RELAYER_PUBLISHER_PRIVATE_KEYS', { relayerPublisherPrivateKeys: [new SecretValue(randomKey())] }],
      ['RELAYER_PUBLISHER_ADDRESSES', { relayerPublisherAddresses: [EthAddress.random()] }],
    ])('rejects %s, which would have no effect', (setting, overrides) => {
      const prover: KeyStore = { schemaVersion: 1, prover: randomKey() };
      const relayer: KeyStore = { schemaVersion: 1, relayer: { payee, publisher: randomKey() } };
      expect(() => resolveFromFiles(overrides, prover)).toThrow(new RegExp(`${setting} has no effect`));
      expect(() => resolveFromFiles(overrides, relayer)).toThrow(new RegExp(`${setting} has no effect`));
    });

    it('rejects a remote account without a remote signer', () => {
      const keyStore: KeyStore = { schemaVersion: 1, relayer: { payee, publisher: EthAddress.random() } };
      expect(() => resolveFromFiles({}, keyStore)).toThrow(/'relayer.publisher'.*No remote signer/);
    });
  });

  describe('dedicated accounts', () => {
    const shared = randomKey();
    const feeRecipient = AztecAddress.ZERO;

    it.each<[string, Omit<KeyStore, 'schemaVersion'>]>([
      ['a validator', { validators: [{ attester: randomKey(), publisher: [randomKey(), shared], feeRecipient }] }],
      ['a validator', { validators: [{ attester: randomKey() }], publisher: shared, feeRecipient }],
      [
        'a validator',
        { validators: [{ attester: randomKey(), publisher: randomKey() }, { attester: shared }], feeRecipient },
      ],
      [
        'a validator',
        {
          validators: [{ attester: [randomKey(), shared], publisher: randomKey() }],
          publisher: randomKey(),
          feeRecipient,
        },
      ],
      ['the prover', { prover: shared }],
      ['the prover', { prover: { id: EthAddress.random(), publisher: [randomKey(), shared] } }],
      ['the prover', { prover: { address: addressOf(shared), remoteSignerUrl: web3SignerUrl } }],
      ['the slasher', { slasher: [randomKey(), shared] }],
      ['the funding account', { fundingAccount: shared }],
    ])('rejects an account that is also used by %s', (role, otherRoles) => {
      const relayer = { payee, publisher: [randomKey(), shared] };
      const resolve = () => resolveFromFiles({}, { schemaVersion: 2, ...otherRoles, relayer });
      expect(resolve).toThrow(RelayerConfigError);
      expect(resolve).toThrow(`${addressOf(shared)}, which is also used by ${role}`);
      expect(resolve).toThrow(/'relayer.publisher'/);
    });

    it('rejects overlaps between accounts from the environment', () => {
      const config = makeConfig({ relayerPublisherPrivateKeys: [new SecretValue(shared)] });
      expect(() => resolveFromEnv(config, { schemaVersion: 1, prover: shared })).toThrow(
        /RELAYER_PUBLISHER_PRIVATE_KEYS.*the prover/,
      );
    });

    it('rejects an account that is repeated', () => {
      const config = makeConfig({ relayerPublisherPrivateKeys: [new SecretValue(shared), new SecretValue(shared)] });
      expect(() => resolveFromEnv(config)).toThrow(/RELAYER_PUBLISHER_PRIVATE_KEYS.*more than once/);
    });

    it('accepts roles with their own accounts, and a payee that is one of them', () => {
      const [proverKey, relayerKey] = [randomKey(), randomKey()];
      const settings = resolveFromFiles(
        {},
        {
          schemaVersion: 2,
          validators: [{ attester: randomKey() }],
          publisher: randomKey(),
          feeRecipient,
          prover: proverKey,
          slasher: randomKey(),
          fundingAccount: randomKey(),
          relayer: { payee: addressOf(proverKey), publisher: relayerKey },
        },
      );
      expect(settings).toMatchObject({ payee: addressOf(proverKey), publishers: [addressOf(relayerKey)] });
    });
  });

  describe('settlement', () => {
    const relayer = { payee, publisher: randomKey() };
    const [id, otherId] = [EthAddress.random(), EthAddress.random()];
    const publisher = randomKey();
    const resolve = (overrides: Partial<NodeConfig>, keyStore: Partial<KeyStore> = {}) =>
      resolveFromFiles(overrides, { schemaVersion: 1, ...keyStore, relayer })!.settlement;

    it.each<[string, Partial<NodeConfig>, Partial<KeyStore>, EthAddress[]]>([
      ['of nobody without a prover', { proverId: id }, {}, []],
      ['of the prover in the key store', { proverId: otherId }, { prover: { id, publisher } }, [id]],
      ['of the prover with an ID in the configuration', { proverId: id }, { prover: publisher }, [id]],
      ['of the account of the prover without an ID', {}, { prover: publisher }, [addressOf(publisher)]],
      ['of the provers that the operator lists', { relayerProverIds: [id] }, { prover: publisher }, [id]],
      ['of nobody if the operator says so', { relayerProverIds: [] }, { prover: publisher }, []],
    ])('collects the tips %s', (_, overrides, keyStore, expected) => {
      expect(resolve(overrides, keyStore).proverIds.map(String)).toEqual(expected.map(String));
    });

    it('takes prices in gwei', () => {
      expect(resolve({ relayerSettlementMaxGasPriceGwei: 0.25 }).maxGasPrice).toEqual(250_000_000n);
    });

    it.each<[string, Partial<NodeConfig>, RegExp]>([
      ['no gas price', { relayerSettlementMaxGasPriceGwei: 0 }, /MAX_GAS_PRICE_GWEI/],
      ['a negative age', { relayerSettlementMaxAgeS: -1 }, /MAX_AGE_S/],
      ['a negative amount', { relayerSettlementAmountWei: -1n }, /AMOUNT_WEI/],
      ['the zero address as a prover', { relayerProverIds: [EthAddress.ZERO] }, /RELAYER_PROVER_IDS/],
    ])('rejects %s', (_, overrides, message) => {
      expect(() => resolve(overrides)).toThrow(RelayerConfigError);
      expect(() => resolve(overrides)).toThrow(message);
    });
  });

  describe('accounting', () => {
    const [publisher, proverKey] = [randomKey(), randomKey()];
    const [id, otherId] = [EthAddress.random(), EthAddress.random()];
    const [relayerAccount, proverAccount] = [addressOf(publisher), addressOf(proverKey)];
    const prover = { id, publisher: proverKey };
    const proving = { enableProverNode: true };

    it.each<[string, Partial<NodeConfig>, Partial<KeyStore>, EthAddress[], boolean]>([
      ['only the relayer without a prover', {}, {}, [relayerAccount], false],
      ['also the prover of the node', proving, { prover }, [relayerAccount, proverAccount], false],
      ['only the relayer if another node proves with those accounts', {}, { prover }, [relayerAccount], true],
      ['only the relayer if another node proves', { relayerProverIds: [id] }, {}, [relayerAccount], true],
      [
        'the prover of the node if there are more',
        { ...proving, relayerProverIds: [id, otherId] },
        { prover },
        [relayerAccount, proverAccount],
        true,
      ],
    ])('follows %s', (_, overrides, keyStore, accounts, hasOtherProvers) => {
      const { accounting } = resolveFromFiles(overrides, {
        schemaVersion: 1,
        ...keyStore,
        relayer: { payee, publisher },
      })!;
      expect(accounting!.accounts.map(String)).toEqual(accounts.map(String));
      expect(accounting!.hasOtherProvers).toBe(hasOtherProvers);
    });

    it('follows once an account that the prover has twice', () => {
      const { accounting } = resolveFromFiles(proving, {
        schemaVersion: 1,
        prover: { id, publisher: [proverKey, proverKey] },
        relayer: { payee, publisher },
      })!;
      expect(accounting!.accounts.map(String)).toEqual([relayerAccount, proverAccount].map(String));
    });

    it('is off if the operator says so', () => {
      const relayer = { payee, publisher };
      const settings = resolveFromFiles({ relayerAccountingEnabled: false }, { schemaVersion: 1, relayer })!;
      expect(settings.accounting).toBeUndefined();
    });
  });

  describe('proofs of part of an epoch', () => {
    const relayer = { payee, publisher: randomKey() };
    const [id, otherId] = [EthAddress.random(), EthAddress.random()];
    const enabled = { enableProverNode: true, relayerPartialProofsEnabled: true, relayerPartialProofsMinProfitWei: 5n };
    const resolve = (overrides: Partial<NodeConfig>, prover: KeyStore['prover'] = { id, publisher: randomKey() }) =>
      resolveFromFiles(overrides, { schemaVersion: 1, prover, relayer })!.partialProofs;

    it('are off unless the operator says so', () => {
      expect(resolve({ enableProverNode: true })).toBeUndefined();
    });

    it('are for the prover of the node', () => {
      expect(resolve({ ...enabled, relayerPartialProofsProvingTimeS: 60 })).toMatchObject({
        proverId: id,
        minProfitWei: 5n,
        provingTimeS: 60,
      });
      expect(resolve({ ...enabled, relayerProverIds: [otherId, id] })!.proverId).toEqual(id);
    });

    it.each<[string, Partial<NodeConfig>, RegExp]>([
      ['a node that does not prove', { enableProverNode: false }, /RELAYER_PARTIAL_PROOFS_ENABLED/],
      ['a prover whose tips are not collected', { relayerProverIds: [otherId] }, /RELAYER_PROVER_IDS/],
      ['no minimum profit', { relayerPartialProofsMinProfitWei: undefined }, /MIN_PROFIT_WEI/],
      ['a minimum loss', { relayerPartialProofsMinProfitWei: -1n }, /MIN_PROFIT_WEI/],
      ['a negative time', { relayerPartialProofsProvingTimeS: -1 }, /PROVING_TIME_S/],
      ['a time that is not a number', { relayerPartialProofsProvingTimeS: NaN }, /PROVING_TIME_S/],
    ])('reject %s', (_, overrides, message) => {
      expect(() => resolve({ ...enabled, ...overrides })).toThrow(RelayerConfigError);
      expect(() => resolve({ ...enabled, ...overrides })).toThrow(message);
    });
  });

  describe('bundles with a proof and an exit', () => {
    const [publisher, proverKey, authKey] = [randomKey(), randomKey(), randomKey()];
    const makeBuilder = (overrides: { url?: string; authKey?: Hex; uses?: L1BuilderUse[] } = {}): L1Builder => ({
      id: 'A',
      url: new SecretValue(overrides.url ?? 'https://builder.example/secret-path'),
      authKey: new SecretValue(overrides.authKey ?? authKey),
      uses: overrides.uses ?? ['joint'],
      droppingTxHashes: true,
      blobs: false,
    });
    const enabled: Partial<NodeConfig> = {
      enableProverNode: true,
      relayerProofBundlesEnabled: true,
      l1Builders: [makeBuilder()],
    };
    const insecureOnMainnet: Partial<NodeConfig> = {
      l1ChainId: mainnet.id,
      relayerExecutionRoute: 'private',
      relayerPrivateRpcUrl: new SecretValue('https://private.example'),
      l1Builders: [makeBuilder({ url: 'http://builder.example/secret-path' })],
    };
    const validator = { attester: randomKey(), feeRecipient: AztecAddress.fromNumberUnsafe(1) };
    const resolve = (overrides: Partial<NodeConfig>) =>
      resolveFromEnv(
        makeConfig({ relayerPublisherPrivateKeys: [new SecretValue(publisher)], ...overrides }),
        { schemaVersion: 1, prover: proverKey },
        { schemaVersion: 1, validators: [validator] },
      )!;

    it('are off unless the operator says so', () => {
      expect(resolve({ ...enabled, relayerProofBundlesEnabled: false }).proofBundles).toBeUndefined();
    });

    it('go to the builders that can have them', () => {
      const { transport } = resolve({
        ...enabled,
        l1Builders: [
          makeBuilder(),
          { ...makeBuilder({ url: 'https://other.example', uses: ['proof', 'exit'] }), id: 'B' },
        ],
      }).proofBundles!;
      expect(transport.getEndpointsFor({ type: 'proof', hasExits: true, dataBytes: 1 })).toEqual(['A']);
    });

    it.each<[string, Partial<NodeConfig>, RegExp]>([
      ['a node that does not prove', { enableProverNode: false }, /prover node/],
      ['a prover that does not publish', { proverNodeDisableProofPublish: true }, /prover node/],
      ['a relayer that does not execute', { relayerExecutionRoute: 'none' }, /RELAYER_EXECUTION_ROUTE/],
      ['a limit without gas', { relayerBundleSimulationMaxGas: 0 }, /RELAYER_BUNDLE_SIMULATION_MAX_GAS/],
      ['a limit that is not a number', { relayerBundleSimulationMaxGas: NaN }, /RELAYER_BUNDLE_SIMULATION_MAX_GAS/],
      ['no builders', { l1Builders: undefined }, /L1_BUILDER_IDS/],
      ['an empty list of builders', { l1Builders: [] }, /L1_BUILDER_IDS/],
      ['no builder for them', { l1Builders: [makeBuilder({ uses: ['proof', 'exit'] })] }, /joint/],
      ['an insecure endpoint on mainnet', insecureOnMainnet, /https/],
      ['the L1 RPC', { l1Builders: [makeBuilder({ url: 'http://l1-node:8545/secret-path' })] }, /L1_BUILDER_A_URL/],
      [
        'the debug RPC',
        {
          l1DebugRpcUrls: ['http://debug-node:8545/key'],
          l1Builders: [makeBuilder({ url: 'http://debug-node:8545/secret-path' })],
        },
        /L1_BUILDER_A_URL/,
      ],
      ['the key of the relayer', { l1Builders: [makeBuilder({ authKey: publisher })] }, /L1_BUILDER_A_AUTH_KEY/],
      ['the key of the prover', { l1Builders: [makeBuilder({ authKey: proverKey })] }, /L1_BUILDER_A_AUTH_KEY/],
      ['the key of a validator', { l1Builders: [makeBuilder({ authKey: validator.attester })] }, /_AUTH_KEY/],
      [
        'screening with traces',
        { relayerScreeningUrl: new SecretValue('https://screening.example'), relayerScreeningMethod: 'trace' },
        /RELAYER_SCREENING_METHOD/,
      ],
    ])('reject %s, without saying any secret', (_, overrides, message) => {
      const resolveWrong = () => resolve({ ...enabled, ...overrides });
      expect(resolveWrong).toThrow(RelayerConfigError);
      expect(resolveWrong).toThrow(message);
      expect(resolveWrong).toThrow(/^(?!.*secret-path)/s);
    });
  });

  describe('execution', () => {
    const key = randomKey();
    const privateUrl = 'https://private.example/secret-key';
    const resolve = (overrides: Partial<NodeConfig>) =>
      resolveFromEnv(makeConfig({ relayerPublisherPrivateKeys: [new SecretValue(key)], ...overrides }))!;
    /** What the node reads for the route if the operator only sets these variables. */
    const getConfigFromEnv = (env: Record<string, string>) => {
      const originalEnv = process.env;
      process.env = env;
      try {
        return getConfigFromMappings(
          pick(
            relayerConfigMappings,
            'relayerExecutionRoute',
            'relayerPrivateRpcUrl',
            'relayerPrivateRpcFast',
            'relayerPrivateRpcMaxBlocks',
            'relayerPrivateRpcAuthKey',
            'relayerPrivateRpcDelegateRefunds',
          ),
        );
      } finally {
        process.env = originalEnv;
      }
    };
    const privateRoute = (url: string): Partial<NodeConfig> => ({
      relayerExecutionRoute: 'private',
      relayerPrivateRpcUrl: new SecretValue(url),
    });
    const getPrivateRoute = (overrides: Partial<NodeConfig>) => {
      const { route } = resolve({ relayerExecutionRoute: 'private', ...overrides }).sender!;
      if (route.type !== 'private') {
        throw new Error(`The route is ${route.type}`);
      }
      return route;
    };

    it('sends only to the private endpoint on mainnet', () => {
      const { sender } = resolve({ l1ChainId: mainnet.id, relayerMinProfitWei: 5n, ...privateRoute(privateUrl) });
      expect(sender).toMatchObject({ route: { type: 'private' }, minProfitWei: 5n });
      expect(getPrivateRoute(privateRoute(privateUrl)).url.getValue()).toEqual(privateUrl);
      expect(`${inspect(sender)} ${JSON.stringify(sender!.route)}`).not.toContain('secret-key');
    });

    it.each([
      [mainnet, 'https://relay.flashbots.net'],
      [sepolia, 'https://relay-sepolia.flashbots.net'],
    ])('goes only to Flashbots, in its fast mode, if the operator only sets the profit on $name', (chain, relay) => {
      const unset = { ...getConfigFromEnv({}), l1ChainId: chain.id, relayerMinProfitWei: 5n };
      const { url, fast } = getPrivateRoute(unset);
      expect({ url: url.getValue(), fast }).toEqual({ url: relay, fast: true });
    });

    it('is private if the config does not come from the environment and has no route', () => {
      const { type, url } = getPrivateRoute({ relayerExecutionRoute: undefined });
      expect({ type, url: url.getValue() }).toEqual({ type: 'private', url: 'https://relay-sepolia.flashbots.net' });
    });

    it.each(['', ' '])('does not take an endpoint that is set to "%s" for one that is not set', value => {
      const config = getConfigFromEnv({ RELAYER_PRIVATE_RPC_URL: value });
      expect(() => resolve(config)).toThrow(/RELAYER_PRIVATE_RPC_URL is empty/);
      expect(resolveFromEnv(makeConfig({ ...config, relayerEnabled: false }))).toBeUndefined();
    });

    it.each(['relayerMinProfitWei', 'relayerPartialProofsMinProfitWei'] as const)(
      'does not take a blank %s for 0',
      key => {
        const { env, parseEnv } = relayerConfigMappings[key];
        expect(() => parseEnv!(' ')).toThrow(`${env} is empty`);
        expect(parseEnv!(' 0 ')).toEqual(0n);
        expect(parseEnv!('1e18')).toEqual(10n ** 18n);
      },
    );

    it('takes a key that is only for the private endpoint', () => {
      const authKey = randomKey();
      const { relayerPrivateRpcAuthKey } = getConfigFromEnv({ RELAYER_PRIVATE_RPC_AUTH_KEY: ` ${authKey.slice(2)}` });
      const route = getPrivateRoute({ ...privateRoute(privateUrl), relayerPrivateRpcAuthKey });
      expect(route.authKey!.getValue()).toEqual(authKey);
      expect(`${inspect(route)} ${JSON.stringify(route)}`).not.toContain(authKey.slice(2));
    });

    it('does not say a wrong key for the private endpoint', () => {
      expect(() => getConfigFromEnv({ RELAYER_PRIVATE_RPC_AUTH_KEY: 'secret-key' })).toThrow(
        /^(?!.*secret-key).*RELAYER_PRIVATE_RPC_AUTH_KEY is not a valid/,
      );
    });

    it('does not execute because of a default', () => {
      expect(() => resolve({ ...getConfigFromEnv({}), relayerMinProfitWei: undefined })).toThrow(/MIN_PROFIT_WEI/);
    });

    it.each([
      ['true', true],
      ['false', false],
      ['0', false],
      ['', true],
    ])('shares the transactions with more, unless the operator turns that off: "%s"', (value, fast) => {
      const { route } = resolve(getConfigFromEnv({ RELAYER_PRIVATE_RPC_FAST: value })).sender!;
      expect(route).toMatchObject({ type: 'private', fast });
    });

    it.each([
      ['', 3],
      ['1', 1],
      ['25', 25],
    ])('asks the private endpoint for some blocks: %s', (value, maxBlocks) => {
      const { route } = resolve(getConfigFromEnv({ RELAYER_PRIVATE_RPC_MAX_BLOCKS: value })).sender!;
      expect(route).toMatchObject({ type: 'private', maxBlocks });
    });

    describe('through L1 builders', () => {
      const makeBuilder = (overrides: Partial<L1Builder> = {}): L1Builder => ({
        id: 'A',
        url: new SecretValue('https://builder.example/secret-path'),
        authKey: new SecretValue(randomKey()),
        uses: ['exit'],
        droppingTxHashes: false,
        blobs: false,
        ...overrides,
      });
      const enabled: Partial<NodeConfig> = {
        relayerExecutionRoute: 'builders',
        l1ChainId: mainnet.id,
        l1Builders: [makeBuilder()],
      };

      it('only goes to those that can have executions', () => {
        const other = makeBuilder({ id: 'B', url: new SecretValue('https://other.example'), uses: ['joint'] });
        const { route } = resolve({ ...enabled, l1Builders: [makeBuilder(), other] }).sender!;
        expect(route.type === 'builders' && route.transport.getEndpointsFor({ type: 'exit', dataBytes: 1 })).toEqual([
          'A',
        ]);
      });

      it.each<[string, Partial<NodeConfig>, RegExp]>([
        ['no builders', { l1Builders: undefined }, /L1_BUILDER_IDS/],
        ['no builder for executions', { l1Builders: [makeBuilder({ uses: ['proof', 'joint'] })] }, /exit/],
        ['an insecure endpoint', { l1Builders: [makeBuilder({ url: new SecretValue('http://a.example') })] }, /https/],
        ['the key of the relayer', { l1Builders: [makeBuilder({ authKey: new SecretValue(key) })] }, /_AUTH_KEY/],
        ['a private endpoint', { relayerPrivateRpcUrl: new SecretValue(privateUrl) }, /RELAYER_PRIVATE_RPC_URL/],
        ['several blocks', { relayerPrivateRpcMaxBlocks: 3 }, /RELAYER_PRIVATE_RPC_MAX_BLOCKS/],
      ])('rejects %s', (_, overrides, message) => {
        expect(() => resolve({ ...enabled, ...overrides })).toThrow(message);
      });
    });

    it('sends as the operator says on other networks', () => {
      expect(resolve({}).sender!.route).toEqual({ type: 'ordinary' });
      expect(resolve(privateRoute('http://localhost:1234')).sender!.route.type).toEqual('private');
    });

    it('waits for the checkpoint, without a limit, unless the operator says otherwise', () => {
      const { maxInFlightWei, worker } = resolve({});
      expect(maxInFlightWei).toBeUndefined();
      expect(worker.timing).toEqual('l1-checkpoint');
    });

    it.each(['l1-checkpoint', 'l2-block', 'mempool'] as const)(
      'limits what is in flight with the timing %s, which stays as it is',
      relayerExecutionTiming => {
        const { maxInFlightWei, worker } = resolve({ relayerExecutionTiming, relayerMaxInFlightWei: 5n });
        expect(maxInFlightWei).toEqual(5n);
        expect(worker.timing).toEqual(relayerExecutionTiming);
      },
    );

    describe('with settings of earlier versions', () => {
      const originalEnv = process.env;

      afterEach(() => {
        process.env = originalEnv;
      });

      it.each(['RELAYER_MAX_EXPOSURE_WEI', 'RELAYER_EXPOSURE_REFILL_ID'])(
        'does not start with %s, and says what to set instead',
        name => {
          process.env = { ...originalEnv, [name]: '1' };
          for (const overrides of [{}, { relayerMaxInFlightWei: 5n }]) {
            expect(() => resolve(overrides)).toThrow(new RegExp(`${name} .*Set RELAYER_MAX_IN_FLIGHT_WEI`));
          }
          process.env = { ...originalEnv, [name]: '' };
          expect(resolve({ relayerMaxInFlightWei: 5n }).maxInFlightWei).toEqual(5n);
        },
      );
    });

    it.each<[string, Partial<NodeConfig>, RegExp]>([
      ['the ordinary route on mainnet', { l1ChainId: mainnet.id }, /not available on mainnet/],
      [
        'the ordinary route on mainnet with a private endpoint',
        { l1ChainId: mainnet.id, relayerPrivateRpcUrl: new SecretValue(privateUrl) },
        /not available on mainnet/,
      ],
      [
        'a private route without an endpoint on another chain',
        { relayerExecutionRoute: 'private', l1ChainId: foundry.id },
        /RELAYER_PRIVATE_RPC_URL/,
      ],
      ['an endpoint that is not used', { relayerPrivateRpcUrl: new SecretValue(privateUrl) }, /no effect/],
      ['the fast mode of an endpoint that is not used', { relayerPrivateRpcFast: true }, /RPC_FAST has no effect/],
      [
        'a key for an endpoint that is not used',
        { relayerPrivateRpcAuthKey: new SecretValue(randomKey()) },
        /AUTH_KEY has no effect/,
      ],
      [
        'refunds of an endpoint that is not used',
        { relayerPrivateRpcDelegateRefunds: false },
        /DELEGATE_REFUNDS has no effect/,
      ],
      [
        'refunds of an endpoint that is not of Flashbots',
        { ...privateRoute(privateUrl), relayerPrivateRpcDelegateRefunds: true },
        /DELEGATE_REFUNDS has no effect/,
      ],
      [
        'the key of an account to sign the requests',
        { ...privateRoute(privateUrl), relayerPrivateRpcAuthKey: new SecretValue(key) },
        /RELAYER_PRIVATE_RPC_AUTH_KEY/,
      ],
      ['turning off the fast mode of no endpoint', { relayerPrivateRpcFast: false }, /RPC_FAST has no effect/],
      ['blocks for no endpoint', { relayerPrivateRpcMaxBlocks: 3 }, /MAX_BLOCKS has no effect/],
      ...[0, -1, 1.5, 26, NaN].map((relayerPrivateRpcMaxBlocks): [string, Partial<NodeConfig>, RegExp] => [
        `${relayerPrivateRpcMaxBlocks} blocks`,
        { ...privateRoute(privateUrl), relayerPrivateRpcMaxBlocks },
        /MAX_BLOCKS has to be a whole number from 1 to 25/,
      ]),
      ['an endpoint that is not a URL', privateRoute('secret-key'), /not an HTTP URL/],
      ['an endpoint with a password', privateRoute('https://user:secret-key@private.example'), /password/],
      ['an insecure endpoint on mainnet', { l1ChainId: mainnet.id, ...privateRoute('http://a/secret-key') }, /https/],
      ['the L1 RPC as the private endpoint', privateRoute('http://l1-node:8545/secret-key'), /ETHEREUM_HOSTS/],
      [
        'the debug RPC as the private endpoint',
        { l1DebugRpcUrls: ['http://debug-node:8545/key'], ...privateRoute('http://debug-node:8545/secret-key') },
        /ETHEREUM_DEBUG_HOSTS/,
      ],
      ['no minimum profit', { relayerMinProfitWei: undefined }, /RELAYER_MIN_PROFIT_WEI/],
      ['a negative minimum profit', { relayerMinProfitWei: -1n }, /RELAYER_MIN_PROFIT_WEI/],
      ['the mempool without a limit', { relayerExecutionTiming: 'mempool' }, /RELAYER_MAX_IN_FLIGHT_WEI/],
      ['any L2 block without a limit', { relayerExecutionTiming: 'l2-block' }, /RELAYER_MAX_IN_FLIGHT_WEI/],
      [
        'the mempool with a limit of nothing',
        { relayerExecutionTiming: 'mempool', relayerMaxInFlightWei: 0n },
        /RELAYER_MAX_IN_FLIGHT_WEI/,
      ],
      [
        'the mempool without a route',
        {
          relayerExecutionTiming: 'mempool',
          relayerMaxInFlightWei: 1n,
          relayerExecutionRoute: 'none',
          relayerMinProfitWei: undefined,
        },
        /RELAYER_EXECUTION_ROUTE/,
      ],
      ['a limit of nothing', { relayerMaxInFlightWei: 0n }, /RELAYER_MAX_IN_FLIGHT_WEI/],
      [
        'a limit without a route',
        { relayerMaxInFlightWei: 1n, relayerExecutionRoute: 'none', relayerMinProfitWei: undefined },
        /RELAYER_MAX_IN_FLIGHT_WEI has no effect/,
      ],
      ['a window that is too long', { relayerMonitoringWindowS: 30 * 24 * 3600 }, /monitoring window/],
      ['a first delay above the longest', { relayerRetryInitialDelayMs: 2, relayerRetryMaxDelayMs: 1 }, /retry delay/],
      ['no executors', { relayerExecutionAuthorityIds: [] }, /authority IDs/],
      ['an executor that cannot exist', { relayerExecutionAuthorityIds: [0, 65_536] }, /authority IDs/],
    ])('rejects %s', (_, overrides, message) => {
      expect(() => resolve(overrides)).toThrow(RelayerConfigError);
      expect(() => resolve(overrides)).toThrow(message);
      expect(() => resolve(overrides)).not.toThrow(/secret-key|some-key/);
    });

    it('can only collect, without a route nor a minimum profit', () => {
      const overrides = { relayerExecutionRoute: 'none' as const, relayerMinProfitWei: undefined };
      expect(resolve(overrides).sender).toBeUndefined();
      expect(resolve({ ...overrides, l1ChainId: mainnet.id }).sender).toBeUndefined();
      expect(() => resolve({ ...overrides, relayerPrivateRpcUrl: new SecretValue(privateUrl) })).toThrow(/no effect/);
    });

    it('parses the IDs of the executors', () => {
      const { parseEnv } = relayerConfigMappings.relayerExecutionAuthorityIds;
      expect(parseEnv!('0, 3')).toEqual([0, 3]);
      expect(() => parseEnv!('0,,1')).toThrow(/entry 2 of RELAYER_EXECUTION_AUTHORITY_IDS/);
    });
  });

  describe('apps', () => {
    const [listed, other, third] = [5, 6, 7].map(AztecAddress.fromNumberUnsafe);
    const proving = {
      enableProverNode: true,
      relayerPartialProofsEnabled: true,
      relayerPartialProofsMinProfitWei: 5n,
      relayerPublisherPrivateKeys: [new SecretValue(randomKey())],
    };
    /** Returns which apps the relayer executes, and which ones can pay for a proof with their tips. */
    const getAllowed = (overrides: Partial<NodeConfig>) => {
      const prover = { id: EthAddress.random(), publisher: randomKey() };
      const settings = resolveFromEnv(makeConfig({ ...proving, ...overrides }), { schemaVersion: 1, prover })!;
      const apps = [listed, other, third];
      return {
        executed: apps.filter(app => settings.policy.rules.apps.has({ app })),
        tips: apps.filter(app => settings.partialProofs!.allowedApps.has({ app })),
      };
    };
    /** Reads the settings that the environment has, as the node does. */
    const readEnv = (env: Record<string, string>) => {
      const { env: original } = process;
      process.env = env;
      try {
        const { relayerAllowedApps, proverLatencyTipsAllowedApps } = getConfigFromMappings(relayerConfigMappings);
        return { relayerAllowedApps, proverLatencyTipsAllowedApps };
      } finally {
        process.env = original;
      }
    };

    it('are all allowed without a list', () => {
      const all = [listed, other, third];
      expect(getAllowed(readEnv({}))).toEqual({ executed: all, tips: all });
    });

    it('are the same for the tips unless these have their own list', () => {
      const env = { RELAYER_ALLOWED_APPS: ` ${listed}, ${other} ` };
      expect(getAllowed(readEnv(env))).toEqual({ executed: [listed, other], tips: [listed, other] });
      expect(getAllowed(readEnv({ ...env, PROVER_LATENCY_TIPS_ALLOWED_APPS: `${other},${third}` }))).toEqual({
        executed: [listed, other],
        tips: [other, third],
      });
      expect(getAllowed(readEnv({ PROVER_LATENCY_TIPS_ALLOWED_APPS: listed.toString() }))).toEqual({
        executed: [listed, other, third],
        tips: [listed],
      });
    });

    it('can pay for proofs on a relayer that does not execute requests', () => {
      const route = { relayerExecutionRoute: 'none' as const };
      expect(getAllowed({ ...route, relayerAllowedApps: [listed] }).tips).toEqual([listed]);
      expect(getAllowed({ ...route, proverLatencyTipsAllowedApps: [other] }).tips).toEqual([other]);
    });

    describe.each(['RELAYER_ALLOWED_APPS', 'PROVER_LATENCY_TIPS_ALLOWED_APPS'])('in %s', setting => {
      it.each(['', ' ', ',', ' , '])('cannot be an empty list: "%s"', value => {
        const config = makeConfig({ ...proving, ...readEnv({ [setting]: value }) });
        expect(() => resolveFromEnv(config)).toThrow(RelayerConfigError);
        expect(() => resolveFromEnv(config)).toThrow(setting);
        // Even if nothing uses the list.
        const unused = { relayerExecutionRoute: 'none' as const, relayerPartialProofsEnabled: false };
        expect(() => resolveFromEnv({ ...config, ...unused })).toThrow(setting);
        expect(resolveFromEnv({ ...config, relayerEnabled: false })).toBeUndefined();
      });

      it.each([
        ['an L1 address', EthAddress.random().toString()],
        ['an address without a prefix', listed.toString().slice(2)],
        ['an address that is too long', `${listed}0`],
        ['zero', AztecAddress.ZERO.toString()],
        ['the sender of calls without one', AztecAddress.NULL_MSG_SENDER.toString()],
        ['a number out of the field', `0x${'f'.repeat(64)}`],
        ['a wildcard', '*'],
        ['nothing', ''],
      ])('cannot have %s, and the error says where but not what', (_, entry) => {
        const read = () => readEnv({ [setting]: `${listed},${entry}` });
        expect(read).toThrow(`entry 2 of ${setting}`);
        if (entry !== '') {
          expect(read).not.toThrow(entry);
        }
      });
    });
  });

  describe('screening', () => {
    const secretUrl = 'http://screening.internal/secret-path?key=secret-key';
    const listed = EthAddress.random().toString();
    let directory: string;
    let listFile: string;

    beforeEach(async () => {
      directory = await mkdtemp(join(tmpdir(), 'relayer-config-test-'));
      listFile = join(directory, 'list.txt');
      await writeFile(listFile, `# Nobody\n${listed}\n`);
    });

    afterEach(async () => {
      await rm(directory, { recursive: true, force: true });
    });

    const resolve = (overrides: Partial<NodeConfig>) =>
      resolveFromEnv(makeConfig({ relayerPublisherPrivateKeys: [new SecretValue(randomKey())], ...overrides }))!
        .screening;
    const relayerScreeningUrl = new SecretValue(secretUrl);

    it('is off by default', () => {
      expect(resolve({})).toBeUndefined();
      expect(resolve({ l1DebugRpcUrls: ['http://debug'] })).toBeUndefined();
    });

    it('uses a list, a service or both', () => {
      const denylist = new Set([listed]);
      expect(resolve({ relayerScreeningListFile: listFile })).toMatchObject({ denylist, service: undefined });
      expect(resolve({ relayerScreeningUrl })).toMatchObject({
        denylist: undefined,
        service: { url: relayerScreeningUrl },
      });
      const relayerScreeningApiKey = new SecretValue('secret-api-key');
      const both = resolve({
        relayerScreeningListFile: listFile,
        relayerScreeningUrl,
        relayerScreeningApiKey,
        relayerScreeningChain: '1',
        relayerScreeningVerificationHash: 'x-1',
      });
      expect(both).toMatchObject({
        denylist,
        service: { url: relayerScreeningUrl, apiKey: relayerScreeningApiKey, chain: '1', verificationHash: 'x-1' },
        tracer: undefined,
      });
      expect(`${inspect(both)} ${JSON.stringify(both)}`).not.toMatch(/secret-|screening\.internal/);
    });

    it('traces with the debug RPC, or with the ordinary one if there is none', () => {
      const trace = { relayerScreeningUrl, relayerScreeningMethod: 'trace' as const };
      const l1DebugRpcUrls = ['http://debug-1', 'http://debug-2'];
      expect(resolve({ ...trace, l1DebugRpcUrls })!.tracer).toEqual({ rpcUrls: l1DebugRpcUrls });
      expect(resolve({ ...trace, l1DebugRpcUrls: [] })!.tracer).toEqual({ rpcUrls: ['http://l1-node:8545/some-key'] });
      expect(resolve({ ...trace, relayerScreeningTraceMaxGas: 200_000 })!.tracer!.maxGas).toEqual(200_000n);
    });

    it.each<[string, Partial<NodeConfig>, RegExp]>([
      ['a method without anything to screen with', { relayerScreeningMethod: 'trace' }, /RELAYER_SCREENING_METHOD/],
      ['a key without a service', { relayerScreeningApiKey: new SecretValue('secret-key') }, /API_KEY has no effect/],
      ['a chain without a service', { relayerScreeningChain: '1' }, /CHAIN has no effect/],
      ['a hash without a service', { relayerScreeningVerificationHash: 'x' }, /VERIFICATION_HASH has no effect/],
      ['an empty chain', { relayerScreeningUrl, relayerScreeningChain: '' }, /CHAIN is empty/],
      ['a service that is not a URL', { relayerScreeningUrl: new SecretValue('secret-key') }, /not an HTTP URL/],
      ['a service of another protocol', { relayerScreeningUrl: new SecretValue('ftp://a/secret-key') }, /HTTP URL/],
      ['a service with a password', { relayerScreeningUrl: new SecretValue('http://u:secret-key@a') }, /password/],
      [
        'a key that cannot go in a header',
        { relayerScreeningUrl, relayerScreeningApiKey: new SecretValue('secret-key\n') },
        /RELAYER_SCREENING_API_KEY/,
      ],
      ['no addresses', { relayerScreeningUrl, relayerScreeningMaxAddresses: 0 }, /MAX_ADDRESSES/],
      ['too many addresses', { relayerScreeningUrl, relayerScreeningMaxAddresses: 100_000 }, /MAX_ADDRESSES/],
      ['a limit of gas without traces', { relayerScreeningUrl, relayerScreeningTraceMaxGas: 1 }, /TRACE_MAX_GAS/],
      [
        'a limit of gas that is not a number',
        { relayerScreeningUrl, relayerScreeningMethod: 'trace', relayerScreeningTraceMaxGas: NaN },
        /TRACE_MAX_GAS/,
      ],
      ['a file that is not there', { relayerScreeningListFile: '/not/there' }, /RELAYER_SCREENING_LIST_FILE.*ENOENT/],
    ])('rejects %s', (_, overrides, message) => {
      expect(() => resolve(overrides)).toThrow(RelayerConfigError);
      expect(() => resolve(overrides)).toThrow(message);
      expect(() => resolve(overrides)).not.toThrow(/secret-/);
    });

    it('rejects a list with a bad entry, even if there is also a service', async () => {
      await writeFile(listFile, `${listed}\nsecret-entry\n`);
      const overrides = { relayerScreeningListFile: listFile, relayerScreeningUrl };
      expect(() => resolve(overrides)).toThrow(/RELAYER_SCREENING_LIST_FILE.*line 2/);
      expect(() => resolve(overrides)).not.toThrow(/secret-/);
    });
  });

  describe('parsing', () => {
    const { relayerVaultAddress, relayerPayeeAddress, relayerPublisherPrivateKeys, relayerPublisherAddresses } =
      relayerConfigMappings;

    it('parses lists with and without prefixes and spaces', () => {
      const keys = [randomKey(), randomKey()];
      const parsedKeys = relayerPublisherPrivateKeys.parseEnv!(`${keys[0]}, ${keys[1].slice(2)}`);
      expect(parsedKeys.map(key => key.getValue())).toEqual(keys);

      const addresses = [EthAddress.random(), EthAddress.random()];
      expect(relayerPublisherAddresses.parseEnv!(addresses.join(', '))).toEqual(addresses);
    });

    it.each([
      ['RELAYER_VAULT_ADDRESS', relayerVaultAddress.parseEnv!],
      ['RELAYER_PAYEE_ADDRESS', relayerPayeeAddress.parseEnv!],
      ['RELAYER_PUBLISHER_ADDRESSES', relayerPublisherAddresses.parseEnv!],
      ['RELAYER_PUBLISHER_PRIVATE_KEYS', (val: string) => relayerPublisherPrivateKeys.parseEnv!(`${val}00`)],
    ])('names %s and does not print the value if it is malformed', (setting, parse) => {
      const secret = randomKey();
      expect(() => parse(secret)).toThrow(setting);
      expect(() => parse(secret)).not.toThrow(secret.slice(2));
    });

    it('rejects a key out of range, and says which one of the list it is', () => {
      const zeroKey = `0x${'0'.repeat(64)}`;
      expect(() => relayerPublisherPrivateKeys.parseEnv!(`${randomKey()},${zeroKey}`)).toThrow(/entry 2/);
    });

    it('does not print private keys', () => {
      const key = randomKey();
      const config = { keys: relayerPublisherPrivateKeys.parseEnv!(key) };
      expect(`${inspect(config)} ${JSON.stringify(config)} ${config.keys}`).not.toContain(key.slice(2));
    });
  });
});
