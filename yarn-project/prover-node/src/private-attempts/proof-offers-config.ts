import { defaultL1TxUtilsConfig } from '@aztec-labs/ethereum/l1-tx-utils';
import {
  type IL1BuilderMetrics,
  type L1BuildersConfig,
  type PrivateTransport,
  ProtectTransport,
  createPrivateBundleTransport,
} from '@aztec-labs/ethereum/private-bundles';
import { getPrivateEndpointUrlProblem } from '@aztec-labs/ethereum/private-endpoint';
import { getEnv } from '@aztec-labs/foundation/config/env';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { DateProvider } from '@aztec-labs/foundation/timer';

import {
  DEFAULT_DISPATCH_LEAD_MS,
  DEFAULT_FULL_PROOF_PUBLIC_AFTER_BLOCKS,
  DEFAULT_MAX_EXIT_PLANNING_MS,
  type SpecificProverNodeConfig,
} from '../config.js';
import { PROOF_WITH_PROPOSAL, type ProofOffers } from './private-proof-attempts.js';

/** Earlier settings of what to do after a miss, which there is no choice about any more. */
const REMOVED_SETTINGS = ['PROVER_NODE_DISCRETIONARY_FALLBACK', 'RELAYER_PROOF_BUNDLES_MIN_WINDOW_SHARE'];

/** The settings that say how to offer the proofs of a node that go without exits. */
export type ProofRouteConfig = Pick<
  SpecificProverNodeConfig,
  | 'proverNodeProofRoute'
  | 'proverNodeFullProofPublicAfterBlocks'
  | 'proverNodePrivateRpcUrl'
  | 'proverNodePrivateRpcFast'
  | 'proverNodeDispatchLeadMs'
  | 'proverNodeMaxExitPlanningMs'
  | 'proverNodeDisableProofPublish'
  | 'proverNodeEarlyBlockProving'
  | 'proverNodeSameBlockPublish'
> &
  L1BuildersConfig & {
    l1ChainId: number;
    l1RpcUrls: string[];
    l1DebugRpcUrls?: string[];
    dataDirectory?: string;
    ethereumSlotDuration?: number;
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
  /** Where the proofs with exits go, if the node makes them. */
  joint?: PrivateTransport;
  /**
   * Who gets the refunds of the builders that can send them to someone else: the payee of the relayer, as for the proofs
   * with exits. If the node has no relayer, they go to the key that signs the requests.
   */
  refundRecipient: EthAddress | undefined;
  builderMetrics?: IL1BuilderMetrics;
  dateProvider?: DateProvider;
};

/**
 * Checks the settings of the private offers of proofs. Returns undefined if all of them go the ordinary way.
 * @throws ProofRouteConfigError, or PrivateBundleConfigError for a setting of a builder, with what to fix.
 */
export function resolveProofOffers(config: ProofRouteConfig, deps: ProofOffersDeps): ProofOffers | undefined {
  assertNoRemovedSettings();
  const { joint } = deps;
  const alone = resolveAloneTransport(config, deps);
  const timing = resolveTiming(config, joint !== undefined);
  checkSameBlockPublish(config, alone);
  if (!alone && !joint) {
    return undefined;
  }
  const fullProofPublicAfterBlocks =
    config.proverNodeFullProofPublicAfterBlocks ?? DEFAULT_FULL_PROOF_PUBLIC_AFTER_BLOCKS;
  if (!(Number.isSafeInteger(fullProofPublicAfterBlocks) && fullProofPublicAfterBlocks >= 1)) {
    throw new ProofRouteConfigError('PROVER_NODE_FULL_PROOF_PUBLIC_AFTER_BLOCKS has to be a whole number from 1.');
  }
  return { alone, joint, fullProofPublicAfterBlocks, ...timing };
}

/** An operator who set one counts on something that the node does not do any more. */
function assertNoRemovedSettings(): void {
  const env = getEnv();
  const removed = REMOVED_SETTINGS.filter(name => env[name]);
  if (removed.length > 0) {
    throw new ProofRouteConfigError(
      `These settings do not exist any more, so remove them: ${removed.join(', ')}. A proof that misses its L1 block ` +
        'is offered again for the next one. Only the proof of a full epoch goes to the public pool in the end, after ' +
        'PROVER_NODE_FULL_PROOF_PUBLIC_AFTER_BLOCKS.',
    );
  }
}

function checkSameBlockPublish(
  { proverNodeSameBlockPublish: mode = 'off', proverNodeEarlyBlockProving, proverNodeProofRoute }: ProofRouteConfig,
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
  if (proverNodeProofRoute !== 'builders' || !alone?.getEndpointsFor(PROOF_WITH_PROPOSAL).length) {
    throw new ProofRouteConfigError(
      "PROVER_NODE_SAME_BLOCK_PUBLISH is 'on', so set PROVER_NODE_PROOF_ROUTE to 'builders', and an L1 builder in " +
        'L1_BUILDER_IDS that has proof and proposal in its L1_BUILDER_<ID>_USES, and that takes blobs.',
    );
  }
}

function resolveTiming(
  {
    proverNodeDispatchLeadMs: lead,
    proverNodeMaxExitPlanningMs: maxPlanning,
    ethereumSlotDuration = defaultL1TxUtilsConfig.ethereumSlotDuration!,
  }: ProofRouteConfig,
  hasExits: boolean,
): Pick<ProofOffers, 'dispatchLeadMs' | 'maxExitPlanningMs'> {
  const unused =
    lead !== undefined
      ? 'PROVER_NODE_DISPATCH_LEAD_MS'
      : maxPlanning !== undefined
        ? 'PROVER_NODE_MAX_EXIT_PLANNING_MS'
        : undefined;
  if (!hasExits && unused) {
    throw new ProofRouteConfigError(`${unused} has no effect if RELAYER_PROOF_BUNDLES_ENABLED is not set.`);
  }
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

function resolveAloneTransport(
  config: ProofRouteConfig,
  { getAccounts, refundRecipient, builderMetrics, dateProvider }: ProofOffersDeps,
): PrivateTransport | undefined {
  const {
    proverNodeProofRoute: route = 'ordinary',
    proverNodePrivateRpcUrl: url,
    proverNodePrivateRpcFast: fast = false,
    l1Builders = [],
  } = config;
  const unused = url ? 'PROVER_NODE_PRIVATE_RPC_URL' : fast ? 'PROVER_NODE_PRIVATE_RPC_FAST' : undefined;
  if (route !== 'protect' && unused) {
    throw new ProofRouteConfigError(`${unused} has no effect if PROVER_NODE_PROOF_ROUTE is '${route}'.`);
  }
  if (route === 'ordinary') {
    return undefined;
  }
  if (config.proverNodeDisableProofPublish) {
    throw new ProofRouteConfigError(
      `PROVER_NODE_PROOF_ROUTE is '${route}', which has no effect with PROVER_NODE_DISABLE_PROOF_PUBLISH.`,
    );
  }
  if (!config.dataDirectory) {
    throw new ProofRouteConfigError(
      `PROVER_NODE_PROOF_ROUTE is '${route}', so set DATA_DIRECTORY. The prover records there what it signs, so that it ` +
        'does not repeat it after a restart.',
    );
  }
  if (route === 'protect') {
    if (!url) {
      throw new ProofRouteConfigError("PROVER_NODE_PROOF_ROUTE is 'protect', so set PROVER_NODE_PRIVATE_RPC_URL.");
    }
    const problem = getPrivateEndpointUrlProblem(url.getValue(), config);
    if (problem) {
      throw new ProofRouteConfigError(`PROVER_NODE_PRIVATE_RPC_URL ${problem}`);
    }
    return new ProtectTransport({ url, fast }, undefined, dateProvider, builderMetrics);
  }
  const builders = l1Builders.filter(({ uses }) => uses.includes('proof'));
  if (builders.length === 0) {
    throw new ProofRouteConfigError(
      "PROVER_NODE_PROOF_ROUTE is 'builders', so set an L1 builder in L1_BUILDER_IDS that has proof in its " +
        'L1_BUILDER_<ID>_USES.',
    );
  }
  return createPrivateBundleTransport({
    ...config,
    builders,
    accounts: getAccounts(),
    refundRecipient,
    dateProvider,
    metrics: builderMetrics,
  });
}
