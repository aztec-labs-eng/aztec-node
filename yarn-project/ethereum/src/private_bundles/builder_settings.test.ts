import { inspect } from '@aztec-labs/foundation/inspect';
import { generatePrivateKey } from 'viem/accounts';

import { PrivateBundleConfigError, getL1BuildersFromEnv } from './builder_settings.js';

describe('getL1BuildersFromEnv', () => {
  const API_KEY = 'some-api-key';
  const [keyA, keyB] = [generatePrivateKey(), generatePrivateKey()];
  const good = {
    L1_BUILDER_IDS: 'A, B_2',
    L1_BUILDER_A_URL: `https://a.example/${API_KEY}`,
    L1_BUILDER_A_AUTH_KEY: keyA,
    L1_BUILDER_A_USES: 'proof, joint',
    L1_BUILDER_A_DROPPING_TX_HASHES: 'true',
    L1_BUILDER_B_2_URL: `https://b.example/${API_KEY}`,
    L1_BUILDER_B_2_AUTH_KEY: keyB,
    L1_BUILDER_B_2_USES: 'exit',
  };

  const originalEnv = process.env;

  afterEach(() => {
    process.env = originalEnv;
  });

  const read = (variables: Record<string, string | undefined>) => {
    process.env = { ...originalEnv, ...variables };
    return getL1BuildersFromEnv();
  };

  it('reads each builder, which gets only what the operator says', () => {
    const builders = read(good)!;
    expect(builders).toMatchObject([
      { id: 'A', uses: ['proof', 'joint'], droppingTxHashes: true, blobs: false },
      { id: 'B_2', uses: ['exit'], droppingTxHashes: false, blobs: false },
    ]);
    expect(builders.map(({ url }) => url.getValue())).toEqual([good.L1_BUILDER_A_URL, good.L1_BUILDER_B_2_URL]);
    expect(builders.map(({ authKey }) => authKey!.getValue())).toEqual([keyA, keyB]);
    expect(inspect(builders)).not.toMatch(new RegExp(`${API_KEY}|${keyA.slice(2)}|a\\.example`));
  });

  it.each<[string, boolean]>([
    ['https://rpc.buildernet.org', true],
    ['https://direct-eu.BuilderNet.org./', true],
    ['https://buildernet.org.example', false],
    ['https://notbuildernet.org', false],
    ['https://proxy.example/buildernet.org', false],
  ])('knows if the builder at %s says that it can send the refunds to someone else', (url, refundIdentity) => {
    const [builder] = read({ ...good, L1_BUILDER_A_URL: url })!;
    expect(builder.refundIdentity).toBe(refundIdentity);
  });

  it('leaves the key out if there is none, for the node to create one', () => {
    const builders = read({ ...good, L1_BUILDER_B_2_AUTH_KEY: '' })!;
    expect(builders.map(({ authKey }) => authKey?.getValue())).toEqual([keyA, undefined]);
  });

  it('has no builders by default', () => {
    expect(read({})).toBeUndefined();
    expect(read({ L1_BUILDER_A_URL: '' })).toBeUndefined();
  });

  it('tells an empty list from none', () => {
    expect(read({ L1_BUILDER_IDS: '' })).toEqual([]);
    expect(read({ L1_BUILDER_IDS: ' ' })).toEqual([]);
  });

  it.each<[string, Record<string, string | undefined>, string]>([
    ['the same ID twice', { L1_BUILDER_IDS: 'A,B_2,A' }, 'L1_BUILDER_IDS'],
    ['an ID in lowercase', { L1_BUILDER_IDS: 'A,B_2,c' }, 'L1_BUILDER_IDS'],
    ['an empty ID', { L1_BUILDER_IDS: 'A,B_2,' }, 'L1_BUILDER_IDS'],
    [
      'two builders in the same variable',
      { L1_BUILDER_IDS: 'A,B_2,B_2_AUTH', L1_BUILDER_B_2_AUTH_KEY: keyB },
      'B_2_AUTH',
    ],
    ['no URL', { L1_BUILDER_A_URL: undefined }, 'L1_BUILDER_A_URL'],
    ['no uses', { L1_BUILDER_A_USES: undefined }, 'L1_BUILDER_A_USES'],
    ['an unknown use', { L1_BUILDER_A_USES: 'proof,bundle' }, 'L1_BUILDER_A_USES'],
    ['a key that is not valid', { L1_BUILDER_A_AUTH_KEY: `${keyA}00` }, 'L1_BUILDER_A_AUTH_KEY'],
    ['settings of a builder that is not in the list', { L1_BUILDER_C_URL: 'https://c.example' }, 'L1_BUILDER_C_URL'],
    ['settings without the list', { L1_BUILDER_IDS: undefined }, 'L1_BUILDER_'],
    ['a misspelled setting', { L1_BUILDER_A_DROPPING_HASHES: 'true' }, 'L1_BUILDER_A_DROPPING_HASHES'],
    ['a misspelled list', { L1_BUILDERS_IDS: 'A' }, 'L1_BUILDERS_IDS'],
    [
      'the same endpoint twice',
      { L1_BUILDER_B_2_URL: `https://A.example.:443/${API_KEY}/other` },
      'L1_BUILDER_B_2_URL',
    ],
    ['a URL that is not HTTP', { L1_BUILDER_A_URL: `ws://a.example/${API_KEY}` }, 'L1_BUILDER_A_URL'],
    ['a URL that is not valid', { L1_BUILDER_A_URL: API_KEY }, 'L1_BUILDER_A_URL'],
    ['a URL with a password', { L1_BUILDER_A_URL: `https://user:${API_KEY}@a.example` }, 'L1_BUILDER_A_URL'],
    ['exits for a builder that cannot drop them', { L1_BUILDER_A_DROPPING_TX_HASHES: 'false' }, 'DROPPING_TX_HASHES'],
    [
      'proofs that depend on exits for a builder that cannot drop them',
      { L1_BUILDER_B_2_USES: 'guarded' },
      'L1_BUILDER_B_2_DROPPING_TX_HASHES',
    ],
    ['proposals for a builder without blobs', { L1_BUILDER_A_USES: 'proposal' }, 'L1_BUILDER_A_BLOBS'],
    [
      'the relay of Flashbots as if it could drop exits',
      { L1_BUILDER_A_URL: `https://RELAY-sepolia.Flashbots.net./${API_KEY}` },
      'L1_BUILDER_A_DROPPING_TX_HASHES',
    ],
  ])('rejects %s, and names the setting without its value', (_name, overrides, setting) => {
    let error: unknown;
    try {
      read({ ...good, ...overrides });
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(PrivateBundleConfigError);
    const shown = inspect(error);
    expect(shown).toContain(setting);
    expect(shown).not.toMatch(new RegExp(`${API_KEY}|${keyA.slice(2)}|${keyB.slice(2)}|example`));
  });
});
