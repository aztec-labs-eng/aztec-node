import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { padHex } from 'viem';

import { computeL1Fixtures } from './l1_fixtures.js';
import {
  type L2FixtureParams,
  type ScenarioAppKind,
  computeL2TokenFixtures,
  computeScenarioApp,
} from './l2_fixtures.js';

describe('L2 contracts of a test deployment', () => {
  const params: L2FixtureParams = {
    operator: AztecAddress.fromBigIntUnsafe(1n),
    deployment: { ledger: AztecAddress.fromBigIntUnsafe(2n), vault: EthAddress.fromNumber(3) },
    recovery: EthAddress.fromNumber(4),
    serverHost: 'relay.test',
    salt: new Fr(5),
  };
  const l1 = computeL1Fixtures({
    operator: EthAddress.fromNumber(6),
    recipient: EthAddress.fromNumber(7),
    rollup: EthAddress.fromNumber(8),
    serverHost: 'relay.test',
    salt: padHex('0x09', { size: 32 }),
  });

  const compute = async (kind: ScenarioAppKind, overrides: Partial<L2FixtureParams> = {}) =>
    computeScenarioApp({ ...params, ...overrides }, kind, l1, await computeL2TokenFixtures(params, l1));

  it('gives each app only what it needs', async () => {
    const { bridge } = await computeL2TokenFixtures(params, l1);
    const none = {
      sweep: EthAddress.ZERO,
      target: EthAddress.ZERO,
      resolver: EthAddress.ZERO,
      bridge: AztecAddress.ZERO,
    };
    const cases = [
      ['sweep', { ...none, sweep: l1.sweep.address }],
      ['server', { ...none, target: l1.answers.address }],
      ['resolver', { ...none, target: l1.answers.address, resolver: l1.resolver.address }],
      ['exit', { ...none, target: l1.portal.address, bridge: bridge.instance.address }],
      ['ledger-only', none],
    ] as const;
    for (const [kind, expected] of cases) {
      const [config, url] = (await compute(kind)).constructorArgs;
      expect(config).toMatchObject(expected);
      expect(url).toEqual(kind === 'server' ? expect.stringMatching(/^https:\/\/relay\.test\/0+\/$/) : '');
    }
  });

  it('has addresses that depend on who can use the contracts and on who gets paid', async () => {
    const { instance } = await compute('sweep');
    const changes = [
      { operator: AztecAddress.fromBigIntUnsafe(9n) },
      { recovery: EthAddress.fromNumber(9) },
      { salt: new Fr(9) },
    ];
    for (const change of changes) {
      expect((await compute('sweep', change)).instance.address).not.toEqual(instance.address);
    }
  });

  it('has a token of its own for each portal, since the bridge of another one keeps its token', async () => {
    const { token, bridge } = await computeL2TokenFixtures(params, l1);
    const portal = { ...l1.portal, address: EthAddress.fromNumber(9) };
    const other = await computeL2TokenFixtures(params, { portal });
    expect(other.token.instance.address).not.toEqual(token.instance.address);
    expect(other.bridge.instance.address).not.toEqual(bridge.instance.address);
  });
});
