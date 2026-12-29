import {
  type L1Builder,
  PROTECT_ENDPOINT_ID,
  PrivateBundleConfigError,
  createPrivateBundleTransport,
} from '@aztec-labs/ethereum/private-bundles';
import { SecretValue } from '@aztec-labs/foundation/config';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { Hex } from 'viem';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';
import { foundry, mainnet } from 'viem/chains';

import { type ProofRouteConfig, ProofRouteConfigError, resolveProofOffers } from './proof-offers-config.js';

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
    relayerProofBundlesMinWindowShare: 0.25,
  };
  const protect: Partial<ProofRouteConfig> = { proverNodeProofRoute: 'protect', proverNodePrivateRpcUrl: url };
  const builders: Partial<ProofRouteConfig> = { proverNodeProofRoute: 'builders', l1Builders: [makeBuilder()] };

  const resolve = (config: Partial<ProofRouteConfig>, accounts: EthAddress[] = [], hasJoint = false) => {
    const joint = hasJoint
      ? createPrivateBundleTransport({ ...base, builders: [makeBuilder({ uses: ['joint'] })], accounts: [] })
      : undefined;
    return resolveProofOffers({ ...base, ...config }, { getAccounts: () => accounts, joint });
  };
  const getAlone = (offers: ReturnType<typeof resolve>) =>
    offers?.alone?.getEndpointsFor({ type: 'proof', dataBytes: 1 }) ?? [];

  it('are off by default', () => {
    expect(resolve({})).toBeUndefined();
    expect(resolve({ l1Builders: [makeBuilder()] })).toBeUndefined();
  });

  it('send the proofs without exits where the route says', () => {
    expect(getAlone(resolve(protect))).toEqual([PROTECT_ENDPOINT_ID]);
    const other = makeBuilder({ id: 'B', url: new SecretValue('https://other.example'), uses: ['joint'] });
    expect(getAlone(resolve({ ...builders, l1Builders: [makeBuilder(), other] }))).toEqual(['A']);
  });

  it('send the proofs with exits to the builders whatever the route is', () => {
    for (const route of [{}, protect, builders]) {
      const { joint } = resolve(route, [], true)!;
      expect(joint!.getEndpointsFor({ type: 'proof', hasExits: true, dataBytes: 1 })).toEqual(['A']);
    }
    expect(getAlone(resolve({}, [], true))).toEqual([]);
  });

  it.each<[string, Partial<ProofRouteConfig>, RegExp]>([
    ['less than what an endpoint needs', { proverNodeDispatchLeadMs: 749 }, /DISPATCH_LEAD_MS/],
    ['a lead of a whole slot', { proverNodeDispatchLeadMs: 12_000, ethereumSlotDuration: 12 }, /DISPATCH_LEAD_MS/],
    ['a negative wait', { proverNodeMaxExitPlanningMs: -1 }, /MAX_EXIT_PLANNING_MS/],
    ['a wait that is too long', { proverNodeMaxExitPlanningMs: 4001 }, /MAX_EXIT_PLANNING_MS/],
  ])('reject %s', (_, config, message) => {
    expect(() => resolve(config, [], true)).toThrow(ProofRouteConfigError);
    expect(() => resolve(config, [], true)).toThrow(message);
  });

  it('take any time that an endpoint can use', () => {
    const timing = { proverNodeDispatchLeadMs: 750, proverNodeMaxExitPlanningMs: 0 };
    expect(resolve(timing, [], true)).toMatchObject({ dispatchLeadMs: 750, maxExitPlanningMs: 0 });
  });

  it.each<[string, Partial<ProofRouteConfig>, RegExp]>([
    ['the lead without exits', { ...protect, proverNodeDispatchLeadMs: 2000 }, /_LEAD_MS has no effect/],
    ['the wait for exits without them', { ...protect, proverNodeMaxExitPlanningMs: 0 }, /_PLANNING_MS has no effect/],
    ['the private RPC without its URL', { ...protect, proverNodePrivateRpcUrl: undefined }, /_PRIVATE_RPC_URL/],
    ['a URL without its route', { proverNodePrivateRpcUrl: url }, /_PRIVATE_RPC_URL has no effect/],
    ['a URL with the route of the builders', { ...builders, proverNodePrivateRpcUrl: url }, /_URL has no effect/],
    ['the fast mode without its route', { proverNodePrivateRpcFast: true }, /_FAST has no effect/],
    ['the L1 RPC', { ...protect, l1RpcUrls: ['https://private.example/other'] }, /ETHEREUM_HOSTS/],
    ['the debug RPC', { ...protect, l1DebugRpcUrls: ['https://private.example/x'] }, /ETHEREUM_DEBUG_HOSTS/],
    [
      'an insecure endpoint on mainnet',
      { ...protect, l1ChainId: mainnet.id, proverNodePrivateRpcUrl: new SecretValue('http://a.example/secret-path') },
      /https/,
    ],
    ['the builders without any', { ...builders, l1Builders: undefined }, /L1_BUILDER_IDS/],
    ['the builders without one for proofs', { ...builders, l1Builders: [makeBuilder({ uses: ['joint'] })] }, /_USES/],
    ['a prover that does not publish', { ...protect, proverNodeDisableProofPublish: true }, /DISABLE_PROOF_PUBLISH/],
    ['a node that keeps nothing on disk', { ...protect, dataDirectory: undefined }, /DATA_DIRECTORY/],
    ['more than the whole window', { ...protect, relayerProofBundlesMinWindowShare: 1.1 }, /MIN_WINDOW_SHARE/],
    ['a share that is not a number', { ...protect, relayerProofBundlesMinWindowShare: NaN }, /MIN_WINDOW_SHARE/],
  ])('reject %s, without saying any secret', (_, config, message) => {
    expect(() => resolve(config)).toThrow(ProofRouteConfigError);
    expect(() => resolve(config)).toThrow(message);
    expect(() => resolve(config)).toThrow(/^(?!.*secret-path)/s);
  });

  describe('to publish a proof in the block of a proposal', () => {
    const withProposal = makeBuilder({ uses: ['proof', 'proposal'], blobs: true });
    const sameBlock: Partial<ProofRouteConfig> = {
      proverNodeProofRoute: 'builders',
      proverNodeSameBlockPublish: 'on',
      proverNodeEarlyBlockProving: true,
      l1Builders: [withProposal],
    };

    it('are taken with a builder for both, and with early proving', () => {
      expect(getAlone(resolve(sameBlock))).toEqual(['A']);
    });

    it.each<[string, Partial<ProofRouteConfig>, RegExp]>([
      ['proofs that wait for the checkpoint', { proverNodeEarlyBlockProving: false }, /EARLY_BLOCK_PROVING/],
      ['no builder for proposals', { l1Builders: [makeBuilder({ blobs: true })] }, /_USES/],
      ['the usual route', { proverNodeProofRoute: 'ordinary' }, /PROOF_ROUTE/],
      ['the private RPC', { ...protect, l1Builders: undefined }, /PROOF_ROUTE/],
      ['no data directory', { dataDirectory: undefined }, /DATA_DIRECTORY/],
    ])('are refused with %s', (_, config, message) => {
      expect(() => resolve({ ...sameBlock, ...config })).toThrow(ProofRouteConfigError);
      expect(() => resolve({ ...sameBlock, ...config })).toThrow(message);
      expect(() => resolve({ ...sameBlock, ...config, proverNodeSameBlockPublish: 'off' })).not.toThrow(
        /SAME_BLOCK_PUBLISH/,
      );
    });
  });

  it('reject a builder with the key of an account of the node', () => {
    const accounts = [EthAddress.fromString(privateKeyToAddress(authKey))];
    expect(() => resolve(builders, accounts)).toThrow(PrivateBundleConfigError);
    expect(() => resolve(builders, accounts)).toThrow(/L1_BUILDER_A_AUTH_KEY/);
  });
});
