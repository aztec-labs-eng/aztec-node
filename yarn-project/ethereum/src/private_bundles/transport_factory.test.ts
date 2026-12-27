import { SecretValue } from '@aztec-labs/foundation/config';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { Hex } from 'viem';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';
import { mainnet, sepolia } from 'viem/chains';

import { PrivateBundleConfigError, createPrivateBundleTransport } from './transport_factory.js';

describe('createPrivateBundleTransport', () => {
  const API_KEY = 'some-api-key';
  const authKey = generatePrivateKey();
  const defaults = {
    url: `https://builder.example/${API_KEY}`,
    authKey: authKey as string,
    accounts: [EthAddress.random(), EthAddress.random()],
    l1ChainId: mainnet.id as number,
    l1RpcUrls: ['https://rpc.example/v2/key'],
  };

  const create = (overrides: Partial<typeof defaults> = {}) => {
    const { url, authKey, ...rest } = { ...defaults, ...overrides };
    return createPrivateBundleTransport({
      ...rest,
      url: new SecretValue(url),
      authKey: new SecretValue(authKey as Hex),
    });
  };

  it('accepts an endpoint of its own with a key of its own', () => {
    expect(() => create()).not.toThrow();
    expect(() => create({ l1ChainId: sepolia.id, url: 'http://localhost:8645' })).not.toThrow();
  });

  it.each<[string, Partial<typeof defaults>]>([
    ['a URL that is not HTTP', { url: `ws://builder.example/${API_KEY}` }],
    ['a URL that is not valid', { url: API_KEY }],
    ['a URL with a password', { url: `https://user:${API_KEY}@builder.example` }],
    ['a URL without encryption on mainnet', { url: `http://builder.example/${API_KEY}` }],
    ['the server of the public RPC', { url: `https://rpc.example/${API_KEY}` }],
    ['the server of the public RPC in another form', { url: `https://RPC.example.:443/${API_KEY}` }],
    ['the relay of Flashbots', { url: `https://relay.flashbots.net/${API_KEY}` }],
    ['the relay of Flashbots in another form', { url: `https://RELAY-sepolia.Flashbots.net./${API_KEY}` }],
    ['a key that is not valid', { authKey: `${authKey}00` }],
    ['the key of an account', { accounts: [EthAddress.random(), EthAddress.fromString(privateKeyToAddress(authKey))] }],
  ])('rejects %s, without showing secrets', (_name, overrides) => {
    let error: unknown;
    try {
      create(overrides);
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(PrivateBundleConfigError);
    const { message, stack, cause } = error as Error;
    const shown = `${message} ${stack} ${cause}`;
    expect(shown).not.toContain(API_KEY);
    expect(shown).not.toContain(authKey.slice(2));
  });
});
