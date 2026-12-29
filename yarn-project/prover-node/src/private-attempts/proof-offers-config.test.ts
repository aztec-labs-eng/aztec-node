import {
  type L1Builder,
  PROTECT_ENDPOINT_ID,
  PrivateBundleConfigError,
  RecordedOffer,
  createPrivateBundleTransport,
} from '@aztec-labs/ethereum/private-bundles';
import { FakeBundleBuilder } from '@aztec-labs/ethereum/test';
import { SecretValue } from '@aztec-labs/foundation/config';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { Hex } from 'viem';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';
import { foundry, mainnet, sepolia } from 'viem/chains';

import { specificProverNodeConfigMappings } from '../config.js';
import {
  type ProofRouteConfig,
  ProofRouteConfigError,
  describeProofRoutes,
  getInactiveProofSettings,
  resolveProofOffers,
  resolveProofRoutes,
} from './proof-offers-config.js';

describe('settings of the private offers of proofs', () => {
  const authKey = generatePrivateKey();
  const url = new SecretValue('https://private.example/secret-path');
  const makeBuilder = (overrides: Partial<L1Builder> = {}): L1Builder => ({
    id: 'A',
    url: new SecretValue('https://builder.example/secret-path'),
    authKey: new SecretValue<Hex>(authKey),
    uses: ['proof'],
    droppingTxHashes: true,
    blobs: false,
    ...overrides,
  });
  const base: ProofRouteConfig = {
    l1ChainId: foundry.id,
    l1RpcUrls: ['http://l1-node:8545'],
    dataDirectory: '/data',
  };
  /** Without a relayer that asks for proofs, unless a test says so. */
  type Options = {
    builders?: L1Builder[];
    accounts?: EthAddress[];
    hasJoint?: boolean;
    hasFastProofs?: boolean;
    refundRecipient?: EthAddress;
  };
  const protect: Partial<ProofRouteConfig> = { proverNodeProofRoute: 'protect', proverNodePrivateRpcUrl: url };
  const builders: Partial<ProofRouteConfig> = { proverNodeProofRoute: 'builders' };

  const resolveAll = (
    overrides: Partial<ProofRouteConfig>,
    {
      builders = [makeBuilder()],
      accounts = [],
      hasJoint = false,
      hasFastProofs = false,
      refundRecipient,
    }: Options = {},
  ) => {
    const config = { ...base, ...overrides };
    const joint = hasJoint
      ? createPrivateBundleTransport({ ...base, builders: [makeBuilder({ uses: ['joint'] })], accounts: [] })
      : undefined;
    const routes = resolveProofRoutes(config, { hasFastProofs });
    const offers = resolveProofOffers(config, routes, {
      getAccounts: () => accounts,
      builders,
      joint,
      refundRecipient,
    });
    return { config, routes, offers };
  };
  const resolve = (...args: Parameters<typeof resolveAll>) => resolveAll(...args).offers;
  const getAlone = (offers: ReturnType<typeof resolve>) => {
    const { mandatory, discretionary } = offers?.alone ?? {};
    const shape = { type: 'proof' as const, dataBytes: 1 };
    return { mandatory: mandatory?.getEndpointsFor(shape), discretionary: discretionary?.getEndpointsFor(shape) };
  };

  it('are off by default without a relayer that asks for proofs', () => {
    expect(resolve({})).toBeUndefined();
  });

  it('only keep the proofs that latency tips pay for private by default', () => {
    for (const chain of [mainnet, sepolia]) {
      const { routes, offers } = resolveAll({ l1ChainId: chain.id }, { hasFastProofs: true });
      expect(getAlone(offers)).toEqual({ mandatory: undefined, discretionary: [PROTECT_ENDPOINT_ID] });
      expect(routes).toMatchObject({ mandatory: 'public', discretionary: 'protect', privateRpc: { fast: true } });
      expect(routes.privateRpc!.url.getValue()).toMatch(/^https:\/\/relay.*\.flashbots\.net$/);
    }
  });

  it('need an endpoint, or another route, on a chain without a relay of Flashbots', () => {
    const resolveWrong = () => resolve({}, { hasFastProofs: true });
    expect(resolveWrong).toThrow(ProofRouteConfigError);
    expect(resolveWrong).toThrow(/PROVER_NODE_FAST_PROOF_ROUTE is 'protect'.*PROVER_NODE_PRIVATE_RPC_URL.*'public'/);
    expect(resolve({ proverNodeFastProofRoute: 'public' }, { hasFastProofs: true })).toBeUndefined();
    expect(resolve({ proverNodePrivateRpcUrl: url }, { hasFastProofs: true })).toBeDefined();
  });

  it('send the proofs of each class where its route says', () => {
    const other = makeBuilder({ id: 'B', url: new SecretValue('https://other.example'), uses: ['joint'] });
    const options = { builders: [makeBuilder(), other], hasFastProofs: true };
    const getRoutes = (mandatory: 'public' | 'protect' | 'builders', fast: 'public' | 'protect' | 'builders') => {
      const hasUrl = mandatory === 'protect' || fast === 'protect';
      const routes = { proverNodeProofRoute: mandatory, proverNodeFastProofRoute: fast };
      return getAlone(resolve({ ...routes, proverNodePrivateRpcUrl: hasUrl ? url : undefined }, options));
    };
    const endpoints = { public: undefined, protect: [PROTECT_ENDPOINT_ID], builders: ['A'] };
    for (const mandatory of ['public', 'protect', 'builders'] as const) {
      for (const fast of ['public', 'protect', 'builders'] as const) {
        expect(getRoutes(mandatory, fast)).toEqual({ mandatory: endpoints[mandatory], discretionary: endpoints[fast] });
      }
    }
  });

  it.each<[string, EthAddress | undefined]>([
    ['the payee of the relayer', EthAddress.random()],
    ['the key of the requests if the node has no relayer', undefined],
  ])('leave the refunds of a proof without exits to %s', async (_, payee) => {
    const builder = await FakeBundleBuilder.start();
    try {
      const settings = builder.getSettings({ refundIdentity: true });
      const { alone } = resolve(builders, { builders: [settings], refundRecipient: payee })!;
      const proof = { role: 'proof' as const, hash: '0x12' as const, sender: EthAddress.random() };
      const offer = new RecordedOffer(
        { type: 'proof', id: 'proof', endpointIds: ['TEST'], targetBlockNumber: 7n, transactions: [proof] },
        ['0x02'],
      );
      await expect(alone.mandatory!.submit(offer, { targetTimeMs: Date.now() + 60_000 })).resolves.toMatchObject({
        status: 'accepted',
      });
      const [{ refundIdentity }] = builder.bundles;
      expect(refundIdentity && EthAddress.fromString(refundIdentity)).toEqual(payee);
    } finally {
      await builder.stop();
    }
  });

  it('send the proofs with exits to the builders whatever the route is', () => {
    for (const route of [{}, protect, builders]) {
      const { joint } = resolve(route, { hasJoint: true })!;
      expect(joint!.getEndpointsFor({ type: 'proof', hasExits: true, dataBytes: 1 })).toEqual(['A']);
    }
    expect(getAlone(resolve({}, { hasJoint: true })).mandatory).toBeUndefined();
  });

  it.each<[string, Partial<ProofRouteConfig>, RegExp]>([
    ['a lead of nothing', { proverNodeDispatchLeadMs: 0 }, /DISPATCH_LEAD_MS/],
    ['a lead of a whole slot', { proverNodeDispatchLeadMs: 12_000, ethereumSlotDuration: 12 }, /DISPATCH_LEAD_MS/],
    ['a negative wait', { proverNodeMaxExitPlanningMs: -1 }, /MAX_EXIT_PLANNING_MS/],
    ['a wait that is too long', { proverNodeMaxExitPlanningMs: 4001 }, /MAX_EXIT_PLANNING_MS/],
  ])('reject %s', (_, config, message) => {
    expect(() => resolve(config, { hasJoint: true })).toThrow(ProofRouteConfigError);
    expect(() => resolve(config, { hasJoint: true })).toThrow(message);
  });

  it('take any lead, however short', () => {
    const timing = { proverNodeDispatchLeadMs: 1, proverNodeMaxExitPlanningMs: 0 };
    expect(resolve(timing, { hasJoint: true })).toMatchObject({ dispatchLeadMs: 1, maxExitPlanningMs: 0 });
  });

  it.each<[string, Partial<ProofRouteConfig>, RegExp, Options?]>([
    ['the private RPC without a URL', { ...protect, proverNodePrivateRpcUrl: undefined }, /_PRIVATE_RPC_URL/],
    ['a URL that is empty', { ...protect, proverNodePrivateRpcUrl: new SecretValue(' ') }, /_RPC_URL is empty/],
    [
      'a URL without its route',
      { proverNodeFastProofRoute: 'public', proverNodePrivateRpcUrl: url },
      /_PRIVATE_RPC_URL has no effect/,
    ],
    [
      'a URL with the route of the builders',
      { ...builders, proverNodeFastProofRoute: 'builders', proverNodePrivateRpcUrl: url },
      /_URL has no effect/,
    ],
    [
      'the fast mode without its route',
      { proverNodeFastProofRoute: 'public', proverNodePrivateRpcFast: false },
      /_FAST has no effect/,
    ],
    ['the L1 RPC', { ...protect, l1RpcUrls: ['https://private.example/other'] }, /ETHEREUM_HOSTS/],
    ['the debug RPC', { ...protect, l1DebugRpcUrls: ['https://private.example/x'] }, /ETHEREUM_DEBUG_HOSTS/],
    [
      'an insecure endpoint on mainnet',
      { ...protect, l1ChainId: mainnet.id, proverNodePrivateRpcUrl: new SecretValue('http://a.example/secret-path') },
      /https/,
    ],
    ['the builders without any', builders, /PROVER_NODE_PROOF_ROUTE.*L1_BUILDER_IDS/, { builders: [] }],
    [
      'the builders for the proofs of tips without any',
      { proverNodeFastProofRoute: 'builders' },
      /PROVER_NODE_FAST_PROOF_ROUTE.*L1_BUILDER_IDS/,
      { builders: [], hasFastProofs: true },
    ],
    ['the builders without one for proofs', builders, /_USES/, { builders: [makeBuilder({ uses: ['joint'] })] }],
    ['a prover that does not publish', { ...protect, proverNodeDisableProofPublish: true }, /DISABLE_PROOF_PUBLISH/],
    ['a node that keeps nothing on disk', { ...protect, dataDirectory: undefined }, /DATA_DIRECTORY/],
    [
      'no blocks before the public pool',
      { ...protect, proverNodeFullProofPublicAfterBlocks: 0 },
      /PUBLIC_AFTER_BLOCKS/,
    ],
    ['part of a block', { ...protect, proverNodeFullProofPublicAfterBlocks: 1.5 }, /PUBLIC_AFTER_BLOCKS/],
    ['blocks that are not a number', { ...protect, proverNodeFullProofPublicAfterBlocks: NaN }, /PUBLIC_AFTER_BLOCKS/],
  ])('reject %s, without saying any secret', (_, config, message, options = {}) => {
    expect(() => resolve(config, options)).toThrow(ProofRouteConfigError);
    expect(() => resolve(config, options)).toThrow(message);
    expect(() => resolve(config, options)).toThrow(/^(?!.*secret-path)/s);
  });

  it('say what to set instead of the route of an earlier version', () => {
    const { proverNodeProofRoute, proverNodeFastProofRoute } = specificProverNodeConfigMappings;
    expect(() => proverNodeProofRoute.parseEnv!('ordinary')).toThrow(/PROVER_NODE_PROOF_ROUTE.*'public'/);
    expect(() => proverNodeFastProofRoute.parseEnv!('fast')).toThrow(/public, protect, builders/);
    expect(proverNodeProofRoute.parseEnv!('public')).toEqual('public');
  });

  it('are refused with a setting that does not exist any more, whatever the route is', () => {
    const name = 'PROVER_NODE_DISCRETIONARY_FALLBACK';
    const before = process.env[name];
    process.env[name] = 'ordinary';
    try {
      expect(() => resolve({})).toThrow(ProofRouteConfigError);
      expect(() => resolve(protect)).toThrow(name);
    } finally {
      if (before === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = before;
      }
    }
    expect(() => resolve({})).not.toThrow();
  });

  describe('that do nothing', () => {
    const complete: Partial<ProofRouteConfig> = {
      proverNodeFastProofRoute: 'protect',
      proverNodePrivateRpcUrl: url,
      proverNodePrivateRpcFast: false,
      proverNodeFullProofPublicAfterBlocks: 3,
      proverNodeDispatchLeadMs: 1000,
      proverNodeMaxExitPlanningMs: 1000,
    };
    const getInactive = (overrides: Partial<ProofRouteConfig>, options?: Options) => {
      const { config, routes, offers } = resolveAll(overrides, options);
      return getInactiveProofSettings(config, routes, offers);
    };

    it('are not an error once nothing asks for the proofs of tips and there are no bundles, and are listed', () => {
      expect(getInactive(complete, { hasFastProofs: true, hasJoint: true })).toEqual([]);
      expect(getInactive(complete)).toEqual([
        'PROVER_NODE_FAST_PROOF_ROUTE',
        'PROVER_NODE_PRIVATE_RPC_URL',
        'PROVER_NODE_PRIVATE_RPC_FAST',
        'PROVER_NODE_FULL_PROOF_PUBLIC_AFTER_BLOCKS',
        'PROVER_NODE_DISPATCH_LEAD_MS',
        'PROVER_NODE_MAX_EXIT_PLANNING_MS',
      ]);
      expect(getInactive({ proverNodeFastProofRoute: 'builders', proverNodeSameBlockPublish: 'on' })).toEqual([
        'PROVER_NODE_FAST_PROOF_ROUTE',
        'PROVER_NODE_SAME_BLOCK_PUBLISH',
      ]);
    });

    it('are none if nothing is set', () => {
      expect(getInactive({})).toEqual([]);
    });
  });

  describe('in the logs', () => {
    const describeAll = (overrides: Partial<ProofRouteConfig>, options: Options) => {
      const { config, routes, offers } = resolveAll(overrides, options);
      return describeProofRoutes(config, routes, offers);
    };

    it('have the servers and the builders, and no secrets', () => {
      const lines = describeAll({ ...protect, proverNodeFastProofRoute: 'builders' }, { hasFastProofs: true });
      const text = lines.map(({ message }) => message).join('\n');
      expect(text).toMatch(/private\.example, in the fast mode/);
      expect(text).toMatch(/latency tips pay for go to the L1 builders A/);
      expect(text).not.toMatch(/secret-path/);
    });

    it.each<[string, Partial<ProofRouteConfig>, string[]]>([
      ['by default', { proverNodePrivateRpcUrl: url }, []],
      ['if both are the same', protect, []],
      ['if the operator sets both', { ...builders, proverNodeFastProofRoute: 'public' }, []],
      ['if they are public', { proverNodeProofRoute: 'public', proverNodePrivateRpcUrl: url }, ['info']],
      ['if they go to builders', { ...builders, proverNodePrivateRpcUrl: url }, ['warn']],
    ])('say that the first route is not for the proofs of tips, %s', (_, config, expected) => {
      const lines = describeAll(config, { hasFastProofs: true });
      const notes = lines.filter(({ message }) => message.includes('is not for the proofs that latency tips pay for'));
      expect(notes.map(({ level }) => level)).toEqual(expected);
      expect(notes.every(({ message }) => message.includes('private.example'))).toBe(true);
    });
  });

  describe('to publish a proof in the block of a proposal', () => {
    const sameBlock: Partial<ProofRouteConfig> = {
      proverNodeFastProofRoute: 'builders',
      proverNodeSameBlockPublish: 'on',
      proverNodeEarlyBlockProving: true,
    };
    const options: Options = {
      builders: [makeBuilder({ uses: ['proof', 'proposal'], blobs: true })],
      hasFastProofs: true,
    };

    it('are taken with a builder for both, and with early proving', () => {
      expect(getAlone(resolve(sameBlock, options))).toEqual({ mandatory: undefined, discretionary: ['A'] });
    });

    it.each<[string, Partial<ProofRouteConfig>, RegExp, Options?]>([
      ['proofs that wait for the checkpoint', { proverNodeEarlyBlockProving: false }, /EARLY_BLOCK_PROVING/],
      ['no builder for proposals', {}, /_USES/, { builders: [makeBuilder({ blobs: true })] }],
      ['the public route', { proverNodeFastProofRoute: 'public' }, /FAST_PROOF_ROUTE/],
      ['the private RPC', { proverNodeFastProofRoute: undefined, proverNodePrivateRpcUrl: url }, /FAST_PROOF_ROUTE/],
      ['no data directory', { dataDirectory: undefined }, /DATA_DIRECTORY/],
    ])('are refused with %s', (_, config, message, overrides = {}) => {
      const resolveWrong = (mode: 'on' | 'off') =>
        resolve({ ...sameBlock, ...config, proverNodeSameBlockPublish: mode }, { ...options, ...overrides });
      expect(() => resolveWrong('on')).toThrow(ProofRouteConfigError);
      expect(() => resolveWrong('on')).toThrow(message);
      expect(() => resolveWrong('off')).not.toThrow(/SAME_BLOCK_PUBLISH/);
    });
  });

  it('reject a builder with the key of an account of the node', () => {
    const accounts = [EthAddress.fromString(privateKeyToAddress(authKey))];
    expect(() => resolve(builders, { accounts })).toThrow(PrivateBundleConfigError);
    expect(() => resolve(builders, { accounts })).toThrow(/L1_BUILDER_A_AUTH_KEY/);
  });
});
