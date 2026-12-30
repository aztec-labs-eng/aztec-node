import { EthAddress } from '@aztec-labs/foundation/eth-address';

import {
  RELAY_DEFAULT_DEPLOYMENTS,
  RELAY_DEPLOYMENTS,
  type RelayDefault,
  getDefaultRelayDeployment,
  getRelayDeployment,
  getRelayDeployments,
  readDefaultDeployments,
  readKnownDeployments,
} from './deployments.js';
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

  describe('defaults', () => {
    const query = { l1ChainId: 1, rollup, rollupVersion: 6 };

    const toDefault = ({ l1ChainId, rollup, rollupVersion, vault }: RelayManifest): RelayDefault => ({
      l1ChainId,
      rollup,
      rollupVersion,
      vault,
    });

    it('are the ones that were chosen, in any order of the deployments and of the defaults', () => {
      for (const chosen of [old, current]) {
        const defaults = [chosen, ofOtherRollup, ofOtherChain].map(toDefault);
        for (const deployments of [table, table.toReversed()]) {
          for (const list of [defaults, defaults.toReversed()]) {
            const found = readDefaultDeployments(list, deployments);
            expect(getDefaultRelayDeployment(query, found)).toBe(chosen);
            expect(getDefaultRelayDeployment(ofOtherRollup, found)).toBe(ofOtherRollup);
            expect(getDefaultRelayDeployment(ofOtherChain, found)).toBe(ofOtherChain);
          }
        }
      }
    });

    it('are none for a rollup whose only deployment, or whose newest one, nobody chose', () => {
      expect(getDefaultRelayDeployment(query, readDefaultDeployments([], [current]))).toBeUndefined();
      const defaults = readDefaultDeployments([toDefault(ofOtherChain)], table);
      expect(getDefaultRelayDeployment(query, defaults)).toBeUndefined();
      expect(getDefaultRelayDeployment(query, [])).toBeUndefined();
    });

    it.each([
      ['another chain', { l1ChainId: 11155111 }],
      ['another rollup', { rollup: EthAddress.random() }],
      ['another rollup version', { rollupVersion: 7 }],
    ])('are not for %s', (_name, change) => {
      const defaults = readDefaultDeployments([toDefault(current)], table);
      expect(getDefaultRelayDeployment({ ...query, ...change }, defaults)).toBeUndefined();
    });

    it.each<[string, () => RelayDefault[], () => RelayManifest[]]>([
      ['is not known', () => [{ ...query, vault: EthAddress.random() }], () => table],
      ['is only known on another chain', () => [{ ...toDefault(current), l1ChainId: 5 }], () => table],
      ['is of another rollup', () => [{ ...toDefault(current), rollup: otherRollup }], () => table],
      ['is of another rollup version', () => [{ ...toDefault(current), rollupVersion: 7 }], () => table],
      ['is known twice', () => [toDefault(current)], () => [...table, current]],
      ['was not deployed', () => [toDefault(current)], () => [{ ...current, transaction: undefined }]],
      ['is one of two for its rollup', () => [toDefault(old), toDefault(current)], () => table],
      ['is repeated', () => [toDefault(current), toDefault(current)], () => table],
    ])('cannot have a vault that %s', (_name, getDefaults, getDeployments) => {
      expect(() => readDefaultDeployments(getDefaults(), getDeployments())).toThrow(
        expect.objectContaining({ reason: 'invalid_default_deployment' }),
      );
    });

    it('of this release are known deployments, one for each rollup', () => {
      expect(readDefaultDeployments(RELAY_DEFAULT_DEPLOYMENTS.map(toDefault), RELAY_DEPLOYMENTS)).toEqual(
        RELAY_DEFAULT_DEPLOYMENTS,
      );
      for (const deployment of RELAY_DEFAULT_DEPLOYMENTS) {
        expect(getDefaultRelayDeployment(deployment)).toBe(deployment);
      }
    });
  });
});
