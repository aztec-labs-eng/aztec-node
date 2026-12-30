import { defaultL1TxUtilsConfig } from '@aztec-labs/ethereum/l1-tx-utils';
import {
  type IL1BuilderMetrics,
  type L1Builder,
  type PrivateTransport,
  ProtectTransport,
  createPrivateBundleTransport,
  getFlashbotsRelayUrl,
  isFlashbotsRelay,
} from '@aztec-labs/ethereum/private-bundles';
import { getPrivateEndpointUrlProblem } from '@aztec-labs/ethereum/private-endpoint';
import { type EnvVar, SecretValue } from '@aztec-labs/foundation/config';
import { getEnv } from '@aztec-labs/foundation/config/env';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { DateProvider } from '@aztec-labs/foundation/timer';
import type { PrivateKeyAccount } from 'viem/accounts';

import {
  DEFAULT_DISPATCH_LEAD_MS,
  DEFAULT_FULL_PROOF_PUBLIC_AFTER_BLOCKS,
  DEFAULT_MAX_EXIT_PLANNING_MS,
  type ProofRoute,
  type SpecificProverNodeConfig,
} from '../config.js';
import { PROOF_WITH_PROPOSAL, type ProofOffers } from './private-proof-attempts.js';

/** The settings that say how to offer the proofs of a node. */
export type ProofRouteConfig = Pick<
  SpecificProverNodeConfig,
  | 'proverNodeProofRoute'
  | 'proverNodeFastProofRoute'
  | 'proverNodeFullProofPublicAfterBlocks'
  | 'proverNodePrivateRpcUrl'
  | 'proverNodePrivateRpcFast'
  | 'proverNodeDispatchLeadMs'
  | 'proverNodeMaxExitPlanningMs'
  | 'proverNodeDisableProofPublish'
  | 'proverNodeEarlyBlockProving'
  | 'proverNodeSameBlockPublish'
> & {
  l1ChainId: number;
  l1RpcUrls: string[];
  l1DebugRpcUrls?: string[];
  dataDirectory?: string;
  ethereumSlotDuration?: number;
};

/** Where the proofs of a node go if they have no exits. */
export type ProofRoutes = {
  /** For the proofs of full epochs, and for those that the operator asks for. */
  mandatory: ProofRoute;
  /** For the proofs that latency tips pay for. Unset if nothing in the node asks for them. */
  discretionary?: ProofRoute;
  /** The endpoint of the `protect` route, if one of them is that. */
  privateRpc?: { url: SecretValue<string>; fast: boolean };
};

/** The settings of the route of proofs are not safe to start with. The message never has a URL nor a key. */
export class ProofRouteConfigError extends Error {
  constructor(problem: string) {
    super(`Cannot start the prover: ${problem}`);
    this.name = 'ProofRouteConfigError';
  }
}

export type ProofOffersDeps = {
  /** Returns every account that this process can send transactions from. Can be slow, so it is only called if needed. */
  getAccounts: () => EthAddress[];
  /** The builders that can get something from the node, with their keys. */
  builders?: L1Builder[];
  /** Already validated for the same accounts, builder pool and refund recipient. */
  buildersTransport?: PrivateTransport;
  /** Where the proofs with exits go, if the node makes them. */
  joint?: PrivateTransport;
  /** Returns the account that signs the requests of the `protect` route. Only called once there is a proof to send. */
  getPrivateRpcIdentity?: () => PrivateKeyAccount;
  /**
   * Gets the MEV refunds of Flashbots, and those of the builders that can send them to someone else: the payee of the
   * relayer, as for the proofs with exits. If the node has no relayer, the builders pay the key that signs the requests.
   */
  refundRecipient: EthAddress | undefined;
  builderMetrics?: IL1BuilderMetrics;
  dateProvider?: DateProvider;
};

/**
 * Checks the settings of the routes of the proofs that go without exits.
 * @param opts.hasFastProofs - Whether something in the node asks for proofs that latency tips pay for. If not, their route
 *   does nothing, whatever it is.
 * @throws ProofRouteConfigError with what to fix.
 */
export function resolveProofRoutes(
  config: ProofRouteConfig,
  { hasFastProofs }: { hasFastProofs: boolean },
): ProofRoutes {
  assertNoRemovedSettings();
  const { proverNodeProofRoute: mandatory = 'public', proverNodeFastProofRoute: fastRoute = 'protect' } = config;
  if (mandatory !== 'public' && config.proverNodeDisableProofPublish) {
    throw new ProofRouteConfigError(
      `PROVER_NODE_PROOF_ROUTE is '${mandatory}', which has no effect with PROVER_NODE_DISABLE_PROOF_PUBLISH.`,
    );
  }
  const discretionary = hasFastProofs ? fastRoute : undefined;
  const routes = { mandatory, discretionary };
  const privateSetting = getSettingOf(routes, route => route !== 'public');
  if (privateSetting && !config.dataDirectory) {
    throw new ProofRouteConfigError(
      `${privateSetting} is not 'public', so set DATA_DIRECTORY. The prover records there what it signs, so that it ` +
        'does not repeat it after a restart.',
    );
  }
  const protectSetting = getSettingOf(routes, route => route === 'protect');
  if (protectSetting) {
    return { ...routes, privateRpc: resolvePrivateRpc(config, protectSetting) };
  }
  const { proverNodePrivateRpcUrl: url, proverNodePrivateRpcFast: fast } = config;
  const unused = url ? 'PROVER_NODE_PRIVATE_RPC_URL' : fast !== undefined ? 'PROVER_NODE_PRIVATE_RPC_FAST' : undefined;
  // The route of the proofs that nothing asks for does not count, so that a change of mode is only that.
  if (unused && fastRoute !== 'protect') {
    throw new ProofRouteConfigError(
      `${unused} has no effect if neither PROVER_NODE_PROOF_ROUTE nor PROVER_NODE_FAST_PROOF_ROUTE is 'protect'.`,
    );
  }
  return routes;
}

/**
 * Checks the settings of the private offers of proofs. Returns undefined if all of them go the ordinary way.
 * @param routes - What `resolveProofRoutes` returned for the same settings.
 * @throws ProofRouteConfigError, or PrivateBundleConfigError for a setting of a builder, with what to fix.
 */
export function resolveProofOffers(
  config: ProofRouteConfig,
  routes: ProofRoutes,
  deps: ProofOffersDeps,
): ProofOffers | undefined {
  const { joint } = deps;
  const transports: Record<ProofRoute, PrivateTransport | undefined> = {
    public: undefined,
    protect: routes.privateRpc && createProtectTransport(routes.privateRpc, deps),
    builders: createBuildersTransport(config, routes, deps),
  };
  const alone = {
    mandatory: transports[routes.mandatory],
    discretionary: routes.discretionary && transports[routes.discretionary],
  };
  const timing = resolveTiming(config);
  if (routes.discretionary) {
    checkSameBlockPublish(config, alone.discretionary);
  }
  const fullProofPublicAfterBlocks =
    config.proverNodeFullProofPublicAfterBlocks ?? DEFAULT_FULL_PROOF_PUBLIC_AFTER_BLOCKS;
  if (!(Number.isSafeInteger(fullProofPublicAfterBlocks) && fullProofPublicAfterBlocks >= 1)) {
    throw new ProofRouteConfigError('PROVER_NODE_FULL_PROOF_PUBLIC_AFTER_BLOCKS has to be a whole number from 1.');
  }
  return alone.mandatory || alone.discretionary || joint
    ? { alone, joint, fullProofPublicAfterBlocks, ...timing }
    : undefined;
}

/** An operator who set it counts on something that the node does not do any more. */
function assertNoRemovedSettings(): void {
  if (getEnv().PROVER_NODE_DISCRETIONARY_FALLBACK) {
    throw new ProofRouteConfigError(
      'PROVER_NODE_DISCRETIONARY_FALLBACK does not exist any more, so remove it. A proof that misses its L1 block is ' +
        'offered again for the next one. Only the proof of a full epoch goes to the public pool in the end, after ' +
        'PROVER_NODE_FULL_PROOF_PUBLIC_AFTER_BLOCKS.',
    );
  }
}

/** Returns the name of the first setting of a route that passes the check. */
function getSettingOf(
  { mandatory, discretionary }: ProofRoutes,
  check: (route: ProofRoute) => boolean,
): EnvVar | undefined {
  if (check(mandatory)) {
    return 'PROVER_NODE_PROOF_ROUTE';
  }
  return discretionary && check(discretionary) ? 'PROVER_NODE_FAST_PROOF_ROUTE' : undefined;
}

function resolvePrivateRpc(config: ProofRouteConfig, setting: EnvVar): NonNullable<ProofRoutes['privateRpc']> {
  const { proverNodePrivateRpcUrl: configured, proverNodePrivateRpcFast: fast = true, l1ChainId } = config;
  if (configured?.getValue().trim() === '') {
    throw new ProofRouteConfigError(
      'PROVER_NODE_PRIVATE_RPC_URL is empty. Set it to the URL of a private endpoint, or remove it to use the relay of ' +
        'Flashbots, on the L1 chains that have one.',
    );
  }
  const url = configured?.getValue() ?? getFlashbotsRelayUrl(l1ChainId);
  if (!url) {
    throw new ProofRouteConfigError(
      `${setting} is 'protect', and there is no default endpoint for this L1 chain. Set PROVER_NODE_PRIVATE_RPC_URL, or ` +
        `set ${setting} to 'public'.`,
    );
  }
  const problem = getPrivateEndpointUrlProblem(url, config);
  if (problem) {
    throw new ProofRouteConfigError(`PROVER_NODE_PRIVATE_RPC_URL ${problem}`);
  }
  return { url: new SecretValue(url), fast };
}

function createProtectTransport(
  { url, fast }: NonNullable<ProofRoutes['privateRpc']>,
  { getPrivateRpcIdentity: getIdentity, refundRecipient, builderMetrics, dateProvider }: ProofOffersDeps,
): PrivateTransport {
  const mevRefundRecipient = isFlashbotsRelay(url.getValue()) ? refundRecipient : undefined;
  return new ProtectTransport({ url, fast, getIdentity, mevRefundRecipient }, undefined, dateProvider, builderMetrics);
}

/** Returns the transport to the builders for proofs alone, or undefined if no route goes to them. */
function createBuildersTransport(
  config: ProofRouteConfig,
  routes: ProofRoutes,
  { getAccounts, builders = [], buildersTransport, refundRecipient, builderMetrics, dateProvider }: ProofOffersDeps,
): PrivateTransport | undefined {
  const setting = getSettingOf(routes, route => route === 'builders');
  if (!setting) {
    return undefined;
  }
  const forProofs = builders.filter(({ uses }) => uses.includes('proof'));
  if (forProofs.length === 0) {
    throw new ProofRouteConfigError(
      `${setting} is 'builders', so set an L1 builder in L1_BUILDER_IDS that has proof in its L1_BUILDER_<ID>_USES. No ` +
        'default builder takes proofs without exits.',
    );
  }
  return (
    buildersTransport ??
    createPrivateBundleTransport({
      ...config,
      builders: forProofs,
      accounts: getAccounts(),
      refundRecipient,
      dateProvider,
      metrics: builderMetrics,
    })
  );
}

function checkSameBlockPublish(
  { proverNodeSameBlockPublish: mode = 'off', proverNodeEarlyBlockProving }: ProofRouteConfig,
  alone: PrivateTransport | undefined,
): void {
  if (mode === 'off') {
    return;
  }
  if (!proverNodeEarlyBlockProving) {
    throw new ProofRouteConfigError(
      "PROVER_NODE_SAME_BLOCK_PUBLISH is 'on', so set PROVER_NODE_EARLY_BLOCK_PROVING. Without it, no proof is ready " +
        'before L1 has its last checkpoint.',
    );
  }
  if (!alone?.getEndpointsFor(PROOF_WITH_PROPOSAL).length) {
    throw new ProofRouteConfigError(
      "PROVER_NODE_SAME_BLOCK_PUBLISH is 'on', so set PROVER_NODE_FAST_PROOF_ROUTE to 'builders', and an L1 builder in " +
        'L1_BUILDER_IDS that has proof and proposal in its L1_BUILDER_<ID>_USES, and that takes blobs.',
    );
  }
}

function resolveTiming({
  proverNodeDispatchLeadMs: lead,
  proverNodeMaxExitPlanningMs: maxPlanning,
  ethereumSlotDuration = defaultL1TxUtilsConfig.ethereumSlotDuration!,
}: ProofRouteConfig): Pick<ProofOffers, 'dispatchLeadMs' | 'maxExitPlanningMs'> {
  const dispatchLeadMs = lead ?? DEFAULT_DISPATCH_LEAD_MS;
  const maxExitPlanningMs = maxPlanning ?? DEFAULT_MAX_EXIT_PLANNING_MS;
  if (lead !== undefined && !(lead > 0 && lead < ethereumSlotDuration * 1000)) {
    throw new ProofRouteConfigError('PROVER_NODE_DISPATCH_LEAD_MS has to be more than 0, and less than an L1 slot.');
  }
  if (!(maxExitPlanningMs >= 0 && maxExitPlanningMs <= DEFAULT_MAX_EXIT_PLANNING_MS)) {
    throw new ProofRouteConfigError(
      `PROVER_NODE_MAX_EXIT_PLANNING_MS has to be from 0 to ${DEFAULT_MAX_EXIT_PLANNING_MS}.`,
    );
  }
  return { dispatchLeadMs, maxExitPlanningMs };
}

/**
 * Returns the names of the settings of the prover that the operator set, and that do nothing with the others. They are not
 * an error, since a change of the mode of the relayer is enough for it.
 */
export function getInactiveProofSettings(
  config: ProofRouteConfig,
  { mandatory, discretionary, privateRpc }: ProofRoutes,
  offers: ProofOffers | undefined,
): EnvVar[] {
  const { proverNodePrivateRpcUrl: url, proverNodePrivateRpcFast: fast } = config;
  const canOfferMandatory = mandatory !== 'public' || offers?.joint !== undefined;
  const inactive: [EnvVar, boolean][] = [
    ['PROVER_NODE_FAST_PROOF_ROUTE', config.proverNodeFastProofRoute !== undefined && !discretionary],
    ['PROVER_NODE_PRIVATE_RPC_URL', url !== undefined && !privateRpc],
    ['PROVER_NODE_PRIVATE_RPC_FAST', fast !== undefined && !privateRpc],
    ['PROVER_NODE_SAME_BLOCK_PUBLISH', config.proverNodeSameBlockPublish === 'on' && !discretionary],
    [
      'PROVER_NODE_FULL_PROOF_PUBLIC_AFTER_BLOCKS',
      config.proverNodeFullProofPublicAfterBlocks !== undefined && !canOfferMandatory,
    ],
    ['PROVER_NODE_DISPATCH_LEAD_MS', config.proverNodeDispatchLeadMs !== undefined && !offers?.joint],
    ['PROVER_NODE_MAX_EXIT_PLANNING_MS', config.proverNodeMaxExitPlanningMs !== undefined && !offers?.joint],
  ];
  return inactive.filter(([, isInactive]) => isInactive).map(([name]) => name);
}

/** Says where the proofs of a node go, for the logs. Has the servers, but nothing of a URL that can hold credentials. */
export function describeProofRoutes(
  config: Pick<ProofRouteConfig, 'proverNodeProofRoute' | 'proverNodeFastProofRoute'>,
  { mandatory, discretionary, privateRpc }: ProofRoutes,
  offers: ProofOffers | undefined,
): { level: 'info' | 'warn'; message: string }[] {
  const describe = (route: ProofRoute, transport: PrivateTransport | undefined) => {
    switch (route) {
      case 'public':
        return 'the L1 RPC of the node, where everyone can see them';
      case 'protect':
        return `${new URL(privateRpc!.url.getValue()).host}, ${privateRpc!.fast ? 'in' : 'without'} the fast mode`;
      case 'builders':
        return `the L1 builders ${transport?.getEndpointsFor({ type: 'proof', dataBytes: 0 }).join(', ')}`;
    }
  };
  const lines: { level: 'info' | 'warn'; message: string }[] = [
    {
      level: 'info',
      message: `The proofs of full epochs, and those that the operator asks for, go to ${describe(mandatory, offers?.alone.mandatory)}`,
    },
  ];
  if (offers?.joint) {
    const ids = offers.joint.getEndpointsFor({ type: 'proof', dataBytes: 0, hasExits: true }).join(', ');
    lines.push({
      level: 'info',
      message: `Any proof that has exits goes with them to the L1 builders ${ids}, before that`,
    });
  }
  if (offers && (offers.joint || mandatory !== 'public')) {
    lines.push({
      level: 'info',
      message:
        `The proof of a full epoch goes to the public pool after ${offers.fullProofPublicAfterBlocks} L1 blocks without ` +
        "it, or when about 2 minutes are left. No other proof does, unless its route is 'public'",
    });
  }
  if (!discretionary) {
    return lines;
  }
  const target = describe(discretionary, offers?.alone.discretionary);
  lines.push({ level: 'info', message: `The proofs that latency tips pay for go to ${target}` });
  if (
    config.proverNodeFastProofRoute === undefined &&
    config.proverNodeProofRoute !== undefined &&
    mandatory !== discretionary
  ) {
    lines.push({
      // With builders, the operator chose who sees the proofs, and this is somebody else.
      level: mandatory === 'builders' ? 'warn' : 'info',
      message:
        `PROVER_NODE_PROOF_ROUTE is '${mandatory}', and is not for the proofs that latency tips pay for, which go to ` +
        `${target}. Set PROVER_NODE_FAST_PROOF_ROUTE to choose their route`,
    });
  }
  return lines;
}
