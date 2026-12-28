import { EthAddress } from '@aztec-labs/foundation/eth-address';

import { RELAY_DEPLOYMENTS, getRelayDeployment, getRelayDeployments, readKnownDeployments } from './deployments.js';
import { type RelayManifest, parseRelayManifest, serializeRelayManifest } from './manifest.js';
import { makeRelayManifest } from './test/manifests.js';

describe('relay deployments', () => {
  const rollup = EthAddress.random();
  const otherRollup = EthAddress.random();
  let old: RelayManifest;
  let current: RelayManifest;
  let ofOtherRollup: RelayManifest;
  let ofOtherChain: RelayManifest;
  let table: RelayManifest[];

  beforeAll(async () => {
    const { transaction } = await makeRelayManifest();
    old = await makeRelayManifest({ rollup, release: '6.1.0' });
    current = await makeRelayManifest({ rollup, release: '6.2.0', transaction: { ...transaction!, blockNumber: 900 } });
    ofOtherRollup = await makeRelayManifest({ rollup: otherRollup, rollupVersion: 7, release: '6.2.0' });
    ofOtherChain = await makeRelayManifest({ rollup, l1ChainId: 5, rollupVersion: 8, release: '6.2.0' });
    table = [old, current, ofOtherRollup, ofOtherChain];
  });

  it('finds the release asked for', () => {
    const query = { l1ChainId: 1, rollup, rollupVersion: 6 };
    expect(getRelayDeployment({ ...query, release: '6.1.0' }, table)).toBe(old);
    expect(getRelayDeployment({ ...query, release: '6.2.0' }, table)).toBe(current);
  });

  it('returns all the deployments of a rollup, the newest first', () => {
    expect(getRelayDeployments({ l1ChainId: 1, rollup, rollupVersion: 6 }, table)).toEqual([current, old]);
  });

  it('tells apart two rollups of a chain, and a rollup with the same address on another chain', () => {
    expect(getRelayDeployment({ l1ChainId: 1, rollup: otherRollup, rollupVersion: 7 }, table)).toBe(ofOtherRollup);
    expect(getRelayDeployment({ l1ChainId: 5, rollup, rollupVersion: 8 }, table)).toBe(ofOtherChain);
  });

  it('does not choose between two deployments', () => {
    const query = { l1ChainId: 1, rollup, rollupVersion: 6 };
    expect(() => getRelayDeployment(query, table)).toThrow(
      expect.objectContaining({
        reason: 'ambiguous_deployment',
        message: expect.stringMatching(new RegExp(`${current.vault} of release 6.2.0.*${old.vault} of release 6.1.0`)),
      }),
    );
  });

  it('does not choose between two deployments of the same release', async () => {
    const again = await makeRelayManifest({ rollup, release: '6.2.0' });
    const query = { l1ChainId: 1, rollup, rollupVersion: 6, release: '6.2.0' };
    expect(() => getRelayDeployment(query, [...table, again])).toThrow(
      expect.objectContaining({ reason: 'ambiguous_deployment' }),
    );
  });

  it.each([
    ['another chain', { l1ChainId: 11155111 }, 'unknown_deployment', /No relay contracts are known/],
    ['another rollup', { rollup: EthAddress.random() }, 'unknown_deployment', /No relay contracts are known/],
    ['another rollup version', { rollupVersion: 7 }, 'rollup_version_mismatch', /are for version 6, not 7/],
    [
      'another release',
      { release: '6.3.0' },
      'unknown_deployment',
      /not known for release 6.3.0, only for: 6.2.0, 6.1.0/,
    ],
  ])('fails for %s', (_name, change, reason, message) => {
    const query = { l1ChainId: 1, rollup, rollupVersion: 6, release: '6.2.0', ...change };
    expect(() => getRelayDeployment(query, table)).toThrow(
      expect.objectContaining({ reason, message: expect.stringMatching(message) }),
    );
  });

  it('does not let in a deployment of the development factory', async () => {
    const toJson = (manifest: RelayManifest) => JSON.parse(serializeRelayManifest(manifest));
    const development = await makeRelayManifest({ factoryKind: 'development' });
    expect(readKnownDeployments([toJson(old), toJson(current)])).toEqual([old, current]);
    expect(() => readKnownDeployments([toJson(old), toJson(development)])).toThrow(/from the development factory/);
    // Not by changing what it says either.
    expect(() => readKnownDeployments([{ ...toJson(development), factoryKind: 'production' }])).toThrow(
      /the factory is .* but the production one/,
    );
  });

  it('only knows deployments that were made, and whose addresses are right', async () => {
    for (const manifest of RELAY_DEPLOYMENTS) {
      expect(await parseRelayManifest(serializeRelayManifest(manifest))).toEqual(manifest);
      expect(manifest.transaction).toBeDefined();
    }
    expect(new Set(RELAY_DEPLOYMENTS.map(({ l1ChainId, vault }) => `${l1ChainId}:${vault}`)).size).toEqual(
      RELAY_DEPLOYMENTS.length,
    );
  });
});
