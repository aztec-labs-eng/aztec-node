import { SecretValue } from '@aztec-labs/foundation/config';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { Hex } from 'viem';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';
import { mainnet, sepolia } from 'viem/chains';

import { type L1Builder, PrivateBundleConfigError } from './builder_settings.js';
import { createPrivateBundleTransport } from './transport_factory.js';

describe('createPrivateBundleTransport', () => {
  const API_KEY = 'some-api-key';
  const authKey = generatePrivateKey();
  const defaults = {
    url: `https://builder.example/${API_KEY}`,
    authKey: authKey as string,
    accounts: [EthAddress.random(), EthAddress.random()],
    l1ChainId: mainnet.id as number,
    l1RpcUrls: ['https://rpc.example/v2/key'],
    l1DebugRpcUrls: ['https://debug.example/v2/key'],
  };

  const makeBuilder = (id: string, url: string, key: string): L1Builder => ({
    id,
    url: new SecretValue(url),
    authKey: new SecretValue(key as Hex),
    uses: ['proof', 'joint'],
    droppingTxHashes: true,
    blobs: false,
  });

  /** Has a good builder first, so that the checks have to go over all of them. */
  const create = (overrides: Partial<typeof defaults> = {}) => {
    const { url, authKey, ...rest } = { ...defaults, ...overrides };
    const builders = [
      makeBuilder('FIRST', 'https://first.example', generatePrivateKey()),
      makeBuilder('SECOND', url, authKey),
    ];
    return createPrivateBundleTransport({ ...rest, builders });
  };

  it('accepts endpoints of their own with keys of their own', () => {
    const shape = { type: 'proof' as const, hasExits: true, dataBytes: 100 };
    expect(create().getEndpointsFor(shape)).toEqual(['FIRST', 'SECOND']);
    expect(() => create({ l1ChainId: sepolia.id, url: 'http://localhost:8645' })).not.toThrow();
  });

  it.each<[string, Partial<typeof defaults>]>([
    ['a URL without encryption on mainnet', { url: `http://builder.example/${API_KEY}` }],
    ['the server of the public RPC', { url: `https://rpc.example/${API_KEY}` }],
    ['the server of the public RPC in another form', { url: `https://RPC.example.:443/${API_KEY}` }],
    ['the server of the debug RPC', { url: `https://debug.example/${API_KEY}` }],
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
    expect(message).toContain('L1_BUILDER_SECOND_');
    const shown = `${message} ${stack} ${cause}`;
    expect(shown).not.toContain(API_KEY);
    expect(shown).not.toContain(authKey.slice(2));
  });
});
