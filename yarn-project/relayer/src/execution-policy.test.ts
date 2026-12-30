import { times } from '@aztec-labs/foundation/collection';
import { getDefaultConfig } from '@aztec-labs/foundation/config';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type ExecutionPayload, RelayPayloadType } from '@aztec-labs/relay-lib';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { Buffer } from 'buffer';

import { type RelayerConfig, relayerConfigMappings } from './config.js';
import { type ExecutionPolicy, resolveExecutionPolicy } from './execution-policy.js';
import { toRelayResult } from './rejection.js';
import { makeExecutionPayload, makeOxidePayload, makeOxideWithdrawal } from './test/requests.js';

describe('ExecutionPolicy', () => {
  const [portal, otherPortal] = times(2, () => EthAddress.random());

  const resolve = (overrides: Partial<RelayerConfig> = {}) =>
    resolveExecutionPolicy({ ...getDefaultConfig(relayerConfigMappings), ...overrides });

  const makeWithdrawal = (from: EthAddress, overrides: Partial<ExecutionPayload> = {}): ExecutionPayload => ({
    ...makeOxidePayload(makeOxideWithdrawal({ portal: from }), Fr.random(), 'https://fleet.example/'),
    ...overrides,
  });

  const payloads: Record<string, ExecutionPayload> = {
    vanilla: makeExecutionPayload(),
    resolver: {
      ...makeExecutionPayload(),
      payloadType: RelayPayloadType.L1_RESOLVER,
      handlerData: EthAddress.random().toBuffer(),
    },
    http: {
      ...makeExecutionPayload(),
      payloadType: RelayPayloadType.PLAIN_HTTP,
      handlerData: Buffer.from('https://app.example/'),
    },
    oxide: makeWithdrawal(portal),
  };

  /** Returns why a payload is not executed, or undefined if it is. */
  const getRejection = async (policy: ExecutionPolicy, payload: ExecutionPayload) => {
    const app = AztecAddress.fromNumberUnsafe(4);
    const result = await toRelayResult(() => Promise.resolve(policy.assertAllows({ app, payload })));
    return result.status === 'rejected' ? result.rejection : undefined;
  };

  const getAllowed = async (policy: ExecutionPolicy) => {
    const kinds = Object.entries(payloads);
    const rejections = await Promise.all(kinds.map(([, payload]) => getRejection(policy, payload)));
    return kinds.flatMap(([kind], i) => (rejections[i] ? [] : [kind]));
  };

  it('executes all the kinds by default', async () => {
    await expect(getAllowed(resolve())).resolves.toEqual(['vanilla', 'resolver', 'http', 'oxide']);
  });

  it('turns each kind on and off whatever the others are', async () => {
    const switches = [
      'relayerVanillaEnabled',
      'relayerL1ResolversEnabled',
      'relayerAppServersEnabled',
      'relayerOxideEnabled',
    ] as const;
    for (const combination of times(2 ** switches.length, i => switches.map((_, bit) => (i & (1 << bit)) !== 0))) {
      const config = Object.fromEntries(switches.map((name, i) => [name, combination[i]]));
      const expected = Object.keys(payloads).filter((_, i) => combination[i]);
      await expect(getAllowed(resolve(config))).resolves.toEqual(expected);
    }
  });

  it.each([0, 0x00010002, 0x00040001, 0xffffffff])('never executes payloads of type %i', async payloadType => {
    const all = resolve({ relayerAppServersEnabled: true, relayerOxideEnabled: true });
    const rejection = await getRejection(all, { ...makeExecutionPayload(), payloadType });
    expect(rejection).toMatchObject({ code: 'payload-not-allowed', retry: 'never' });
  });

  describe('timing', () => {
    const [app, other] = [5, 6].map(AztecAddress.fromNumberUnsafe);

    it('rejects an invalid update as a whole and leaves all execution restrictions in place', () => {
      const policy = resolve({ relayerAllowedApps: [app], relayerVanillaEnabled: false });
      const original = policy.getConfig();
      const override = { app, timing: 'mempool' as const };
      expect(() =>
        policy.updateConfig(
          {
            relayerExecutionTiming: 'l2-block',
            relayerExecutionTimingByApp: [override, override],
          },
          true,
        ),
      ).toThrow('more than once');
      expect(() => policy.updateConfig({ relayerExecutionTiming: 'mempool' }, false)).toThrow(
        'pending transaction source',
      );
      expect(policy.getConfig()).toEqual(original);
      policy.updateConfig({ relayerExecutionTimingByApp: [{ ...override, app: other }] }, true);
      expect(policy.usesMempool).toBe(false);
      expect(() => policy.assertAllows({ app: other, payload: payloads.vanilla })).toThrow('does not allow the app');
      expect(() => policy.assertAllows({ app, payload: payloads.vanilla })).toThrow('payloads of type');
    });

    it('is the general one unless the app has its own', () => {
      const relayerExecutionTimingByApp = [{ app, timing: 'mempool' as const }];
      const policy = resolve({ relayerExecutionTimingByApp });
      expect([app, other].map(app => policy.getTiming(app))).toEqual(['mempool', 'l1-checkpoint']);
      const inBlock = resolve({ relayerExecutionTimingByApp, relayerExecutionTiming: 'l2-block' });
      expect([app, other].map(app => inBlock.getTiming(app))).toEqual(['mempool', 'l2-block']);
    });

    it.each<[string, Partial<RelayerConfig>, boolean]>([
      ['by default', {}, false],
      ['in general', { relayerExecutionTiming: 'mempool' }, true],
      ['for one app', { relayerExecutionTimingByApp: [{ app, timing: 'mempool' }] }, true],
      [
        'for an app that is not allowed',
        { relayerExecutionTimingByApp: [{ app, timing: 'mempool' }], relayerAllowedApps: [other] },
        false,
      ],
      [
        'in general, but for no app that is allowed',
        {
          relayerExecutionTiming: 'mempool',
          relayerExecutionTimingByApp: [{ app, timing: 'l2-block' }],
          relayerAllowedApps: [app],
        },
        false,
      ],
    ])('only needs the mempool if an app that is allowed can use it: %s', (_, config, expected) => {
      expect(resolve(config).usesMempool).toBe(expected);
    });

    it('does not allow an app, and says which ones have it for nothing', async () => {
      const policy = resolve({
        relayerAllowedApps: [app],
        relayerExecutionTimingByApp: [app, other].map(app => ({ app, timing: 'mempool' as const })),
      });
      const result = toRelayResult(() =>
        Promise.resolve(policy.assertAllows({ app: other, payload: payloads.vanilla })),
      );
      await expect(result).resolves.toMatchObject({ status: 'rejected' });
      expect(policy.getAppsWithUnusedTiming()).toEqual([other.toString()]);
    });
  });

  describe('with only the withdrawals from some portals of Oxide', () => {
    const onlyListed = resolve({
      relayerVanillaEnabled: false,
      relayerL1ResolversEnabled: false,
      relayerAppServersEnabled: false,
      relayerOxideEnabled: true,
      relayerAllowedOxidePortals: [EthAddress.random(), portal],
    });

    it('executes those, and not those from another portal with the same adapter', async () => {
      await expect(getAllowed(onlyListed)).resolves.toEqual(['oxide']);
      const rejection = await getRejection(onlyListed, makeWithdrawal(otherPortal));
      expect(rejection).toMatchObject({ code: 'payload-not-allowed', retry: 'never' });
    });

    it('does not execute a withdrawal from a listed portal in a payload of another kind', async () => {
      const { target, selector, fixedArgs } = makeWithdrawal(portal);
      const call = { target, selector, fixedArgs };
      const wrapped = { fixedArgs: Buffer.concat([Buffer.alloc(32), makeWithdrawal(portal).fixedArgs]) };
      for (const kind of ['vanilla', 'resolver', 'http']) {
        for (const overrides of [call, wrapped]) {
          const rejection = await getRejection(onlyListed, { ...payloads[kind], ...overrides });
          expect(rejection).toMatchObject({ code: 'payload-not-allowed', retry: 'never' });
        }
      }
    });
  });

  it('does not limit the calls to the adapter in payloads of the other kinds that are on', async () => {
    const policy = resolve({ relayerOxideEnabled: true, relayerAllowedOxidePortals: [portal] });
    const { target, selector, fixedArgs } = makeWithdrawal(otherPortal);
    await expect(getRejection(policy, { ...payloads.vanilla, target, selector, fixedArgs })).resolves.toBeUndefined();
  });

  describe.each([
    ['with a list of portals', [portal]],
    ['without one', undefined],
  ])('%s', (_, relayerAllowedOxidePortals) => {
    const { fixedArgs, selector } = makeWithdrawal(portal);

    it.each<[string, Partial<ExecutionPayload>]>([
      ['for another contract', { target: EthAddress.random() }],
      ['for the portal itself', { target: portal }],
      ['of another function', { selector: selector ^ 1 }],
      ['with more data', { fixedArgs: Buffer.concat([fixedArgs, Buffer.alloc(32)]) }],
      ['with less data', { fixedArgs: fixedArgs.subarray(0, -32) }],
      ['with no data', { fixedArgs: Buffer.alloc(0) }],
    ])('does not execute a withdrawal whose call is %s', async (_, overrides) => {
      const policy = resolve({ relayerOxideEnabled: true, relayerAllowedOxidePortals });
      const rejection = await getRejection(policy, makeWithdrawal(portal, overrides));
      expect(rejection).toMatchObject({ code: 'invalid-request', retry: 'never' });
    });
  });
});
