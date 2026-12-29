import { generatePrivateKey } from 'viem/accounts';
import { foundry, holesky, hoodi, mainnet, sepolia } from 'viem/chains';

import { getL1BuildersFromEnv } from './builder_settings.js';
import { getDefaultL1Builders } from './default_builders.js';

describe('getDefaultL1Builders', () => {
  const originalEnv = process.env;

  afterEach(() => {
    process.env = originalEnv;
  });

  it('has builders for mainnet that pass the checks of those of an operator, and get no proofs without exits', () => {
    const builders = getDefaultL1Builders(mainnet.id);
    expect(builders.length).toBeGreaterThan(0);

    const env: Record<string, string> = { L1_BUILDER_IDS: builders.map(({ id }) => id).join() };
    for (const { id, url, uses, droppingTxHashes } of builders) {
      expect(new URL(url.getValue()).protocol).toEqual('https:');
      expect([...uses].sort()).toEqual(['exit', 'joint']);
      env[`L1_BUILDER_${id}_URL`] = url.getValue();
      env[`L1_BUILDER_${id}_AUTH_KEY`] = generatePrivateKey();
      env[`L1_BUILDER_${id}_USES`] = uses.join();
      env[`L1_BUILDER_${id}_DROPPING_TX_HASHES`] = String(droppingTxHashes);
    }
    process.env = env;
    // The same builder gets the same if an operator lists it.
    expect(getL1BuildersFromEnv()).toMatchObject(builders.map(({ id, refundIdentity }) => ({ id, refundIdentity })));
    expect(builders.filter(({ refundIdentity }) => refundIdentity).map(({ id }) => id)).toEqual(['BUILDERNET']);
  });

  it.each<[string, number | undefined]>([
    ['Sepolia', sepolia.id],
    ['Hoodi', hoodi.id],
    ['Holesky', holesky.id],
    ['a local chain', foundry.id],
    ['a chain that is not known', 123_456],
    ['zero', 0],
    ['no number', NaN],
    ['no chain', undefined],
  ])('has none for %s', (_, chainId) => {
    expect(getDefaultL1Builders(chainId as number)).toEqual([]);
  });
});
