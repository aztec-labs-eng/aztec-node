import { SecretValue, getDefaultConfig } from '@aztec-labs/foundation/config';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { inspect } from '@aztec-labs/foundation/inspect';
import {
  type EthPrivateKey,
  type KeyStore,
  KeystoreManager,
  RemoteSigner,
  mergeKeystores,
} from '@aztec-labs/node-keystore';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';

import {
  type RelayerAccountSourceConfig,
  type RelayerConfig,
  RelayerConfigError,
  type RelayerStorageConfig,
  createKeyStoreForRelayer,
  relayerConfigMappings,
} from './config.js';
import { resolveRelayerSettings } from './settings.js';

const vault = EthAddress.random();
const payee = EthAddress.random();
const web3SignerUrl = 'http://web3signer:9000';

const randomKey = () => generatePrivateKey() as EthPrivateKey;
const addressOf = (key: EthPrivateKey) => EthAddress.fromString(privateKeyToAddress(key));

function makeConfig(overrides: Partial<RelayerConfig & RelayerAccountSourceConfig & RelayerStorageConfig> = {}) {
  return {
    ...getDefaultConfig(relayerConfigMappings),
    relayerEnabled: true,
    relayerVaultAddress: vault,
    relayerPayeeAddress: payee,
    dataDirectory: '/data',
    ...overrides,
  };
}

/** Resolves settings as the node does, from the accounts in the environment plus those of its other roles. */
function resolveFromEnv(
  config: RelayerConfig & RelayerAccountSourceConfig & RelayerStorageConfig,
  ...otherRoles: KeyStore[]
) {
  const relayer = createKeyStoreForRelayer(config);
  const keyStores = relayer ? [...otherRoles, relayer] : otherRoles;
  return resolveRelayerSettings(
    config,
    keyStores.length > 0 ? new KeystoreManager(mergeKeystores(keyStores)) : undefined,
  );
}

/** Resolves settings as the node does with a keystore directory. */
function resolveFromFiles(
  overrides: Partial<RelayerConfig & RelayerAccountSourceConfig>,
  ...keyStores: [KeyStore, ...KeyStore[]]
) {
  const config = makeConfig({ keyStoreDirectory: '/keystore', relayerPayeeAddress: undefined, ...overrides });
  return resolveRelayerSettings(config, new KeystoreManager(mergeKeystores(keyStores)));
}

describe('relayer configuration', () => {
  it('is disabled by default and then needs no other setting', () => {
    const config = getDefaultConfig(relayerConfigMappings);
    expect(createKeyStoreForRelayer(config)).toBeUndefined();
    expect(resolveRelayerSettings(config, undefined)).toBeUndefined();
  });

  it('ignores its accounts while disabled, even if another role uses them', () => {
    const key = randomKey();
    const config = makeConfig({ relayerEnabled: false, relayerPublisherPrivateKeys: [new SecretValue(key)] });
    expect(resolveFromEnv(config, { schemaVersion: 1, prover: key })).toBeUndefined();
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

  describe('accounts from the environment', () => {
    it('uses private keys on a node without other roles', () => {
      const keys = [randomKey(), randomKey()];
      const config = makeConfig({ relayerPublisherPrivateKeys: keys.map(key => new SecretValue(key)) });
      expect(resolveFromEnv(config)).toEqual({ vault, payee, publishers: keys.map(addressOf) });
    });

    it('uses private keys when the node has a remote signer for other roles', () => {
      const key = randomKey();
      const config = makeConfig({ relayerPublisherPrivateKeys: [new SecretValue(key)], web3SignerUrl });
      expect(resolveFromEnv(config)).toEqual({ vault, payee, publishers: [addressOf(key)] });
    });

    it('signs with the remote signer of the node for addresses, without changing the one of other roles', () => {
      const publisher = EthAddress.random();
      const config = makeConfig({ relayerPublisherAddresses: [publisher], web3SignerUrl });
      expect(resolveFromEnv(config)).toEqual({ vault, payee, publishers: [publisher] });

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
      ['no vault', { relayerVaultAddress: undefined }, /RELAYER_VAULT_ADDRESS/],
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
      expect(resolveFromFiles({}, { schemaVersion, relayer: { payee, publisher: key } })).toEqual({
        vault,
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
      expect(settings).toEqual({ vault, payee: addressOf(proverKey), publishers: [addressOf(relayerKey)] });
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
