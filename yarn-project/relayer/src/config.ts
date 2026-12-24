import { type ConfigMappingsType, type EnvVar, SecretValue, booleanConfigHelper } from '@aztec-labs/foundation/config';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { ethPrivateKeySchema } from '@aztec-labs/node-keystore/schemas';
import type { EthPrivateKey, KeyStore } from '@aztec-labs/node-keystore/types';
import { privateKeyToAddress } from 'viem/accounts';

/** Settings of the relayer. Everything else that it needs comes from the node. */
export type RelayerConfig = {
  /** Whether the node runs a relayer. */
  relayerEnabled: boolean;
  /** L1 contract that holds the funds of relay requests. */
  relayerVaultAddress?: EthAddress;
  /** L1 address that receives what the relayer earns. */
  relayerPayeeAddress?: EthAddress;
  /** Keys of the L1 accounts that send the transactions of the relayer. */
  relayerPublisherPrivateKeys?: SecretValue<EthPrivateKey>[];
  /** L1 accounts that send the transactions of the relayer and sign with the node's Web3Signer. */
  relayerPublisherAddresses?: EthAddress[];
};

/** Settings of the node that say where the accounts of the relayer come from. */
export type RelayerAccountSourceConfig = { keyStoreDirectory?: string; web3SignerUrl?: string };

/** Setting of the node that says where it stores its data. */
export type RelayerStorageConfig = { dataDirectory?: string };

/** A setting that the operator has to fix before the node can start with its relayer enabled. */
export class RelayerConfigError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(`Invalid relayer configuration: ${message}`, options);
    this.name = 'RelayerConfigError';
  }
}

export const relayerConfigMappings: ConfigMappingsType<RelayerConfig> = {
  relayerEnabled: {
    env: 'RELAYER_ENABLED',
    description: 'Whether to run a relayer in the node.',
    ...booleanConfigHelper(false),
  },
  relayerVaultAddress: {
    env: 'RELAYER_VAULT_ADDRESS',
    description: 'L1 address of the relay vault. Required to run a relayer.',
    parseEnv: (val: string) => parseAddress('RELAYER_VAULT_ADDRESS', val),
  },
  relayerPayeeAddress: {
    env: 'RELAYER_PAYEE_ADDRESS',
    description:
      'L1 address that receives what the relayer earns. Required to run a relayer, unless the keystore sets it.',
    parseEnv: (val: string) => parseAddress('RELAYER_PAYEE_ADDRESS', val),
  },
  relayerPublisherPrivateKeys: {
    env: 'RELAYER_PUBLISHER_PRIVATE_KEYS',
    description: 'Private keys of the L1 accounts of the relayer. No other role of the node may use these accounts.',
    parseEnv: (val: string) =>
      val.split(',').map((key, i) => new SecretValue(parsePrivateKey('RELAYER_PUBLISHER_PRIVATE_KEYS', key, i))),
    defaultValue: [],
  },
  relayerPublisherAddresses: {
    env: 'RELAYER_PUBLISHER_ADDRESSES',
    description:
      'Addresses of the L1 accounts of the relayer, if they sign with the Web3Signer of the node. No other role of the ' +
      'node may use these accounts.',
    parseEnv: (val: string) =>
      val.split(',').map((address, i) => parseAddress('RELAYER_PUBLISHER_ADDRESSES', address, i)),
    defaultValue: [],
  },
};

/**
 * Creates a keystore with the relayer accounts set in the environment. Returns undefined if the relayer is disabled or
 * no accounts are set.
 * @throws RelayerConfigError if the accounts are incomplete or ambiguous.
 */
export function createKeyStoreForRelayer(
  config: RelayerConfig & Pick<RelayerAccountSourceConfig, 'web3SignerUrl'>,
): KeyStore | undefined {
  const privateKeys = config.relayerPublisherPrivateKeys ?? [];
  const addresses = config.relayerPublisherAddresses ?? [];
  const { relayerPayeeAddress: payee, web3SignerUrl } = config;

  if (!config.relayerEnabled || (privateKeys.length === 0 && addresses.length === 0)) {
    return undefined;
  }
  if (privateKeys.length > 0 && addresses.length > 0) {
    throw new RelayerConfigError('set either RELAYER_PUBLISHER_PRIVATE_KEYS or RELAYER_PUBLISHER_ADDRESSES, not both.');
  }
  if (addresses.length > 0 && !web3SignerUrl) {
    throw new RelayerConfigError('RELAYER_PUBLISHER_ADDRESSES needs a remote signer. Set WEB3_SIGNER_URL.');
  }
  if (!payee) {
    throw new RelayerConfigError('set RELAYER_PAYEE_ADDRESS to the L1 address that receives what the relayer earns.');
  }

  // The accounts carry the signer URL because the keystore-level default is shared with the other roles.
  const publisher = web3SignerUrl ? addresses.map(address => ({ address, remoteSignerUrl: web3SignerUrl })) : [];
  return {
    schemaVersion: 1,
    relayer: { payee, publisher: privateKeys.length > 0 ? privateKeys.map(key => key.getValue()) : publisher },
  };
}

// The parsers leave the value out of their errors, since it can be a key pasted in the wrong setting.

function parseAddress(env: EnvVar, value: string, index?: number): EthAddress {
  const trimmed = value.trim();
  if (!EthAddress.isAddress(trimmed)) {
    throw new RelayerConfigError(`${describeSetting(env, index)} is not an L1 address.`);
  }
  return EthAddress.fromString(trimmed);
}

function parsePrivateKey(env: EnvVar, value: string, index: number): EthPrivateKey {
  const { success, data } = ethPrivateKeySchema.safeParse(`0x${value.trim().replace(/^0x/, '')}`);
  if (!success || !isOnCurve(data)) {
    throw new RelayerConfigError(`${describeSetting(env, index)} is not a valid private key.`);
  }
  return data;
}

function isOnCurve(privateKey: EthPrivateKey): boolean {
  try {
    privateKeyToAddress(privateKey);
    return true;
  } catch {
    return false;
  }
}

function describeSetting(env: EnvVar, index?: number): string {
  return index === undefined ? env : `entry ${index + 1} of ${env}`;
}
