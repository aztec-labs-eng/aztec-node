import { SecretValue, getDefaultConfig } from '@aztec-labs/foundation/config';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type EthPrivateKey, KeystoreManager } from '@aztec-labs/node-keystore';
import { generatePrivateKey } from 'viem/accounts';
import { mainnet } from 'viem/chains';

import { type RelayerConfig, createKeyStoreForRelayer, relayerConfigMappings } from './config.js';
import { resolveRelayerSettings } from './settings.js';
import { describeRelayerSettings } from './start-log.js';

describe('describeRelayerSettings', () => {
  const vault = { address: EthAddress.random(), source: 'default' as const };

  const describeAll = (overrides: Partial<RelayerConfig> = {}) => {
    const config = {
      ...getDefaultConfig<RelayerConfig>(relayerConfigMappings),
      relayerMode: 'execute' as const,
      relayerPayeeAddress: EthAddress.random(),
      relayerPublisherPrivateKeys: [new SecretValue(generatePrivateKey() as EthPrivateKey)],
      dataDirectory: '/data',
      l1ChainId: mainnet.id,
      l1RpcUrls: ['http://l1-node:8545/secret-path'],
      ...overrides,
    };
    const settings = resolveRelayerSettings(config, new KeystoreManager(createKeyStoreForRelayer(config)!))!;
    return describeRelayerSettings(settings, vault)
      .map(({ message }) => message)
      .join('\n');
  };

  it('names the servers that the operator chose, without the secrets of a URL', () => {
    const text = describeAll({
      relayerPrivateRpcUrl: new SecretValue('https://private.example/secret-path?key=secret-key'),
      relayerAllowedHttpHosts: ['api.example'],
    });
    expect(text).toMatch(/private\.example/);
    expect(text).not.toMatch(/secret-/);
    expect(text).toContain('api.example');
  });
});
