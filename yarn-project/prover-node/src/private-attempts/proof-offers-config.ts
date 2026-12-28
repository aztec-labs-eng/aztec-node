import {
  type L1BuildersConfig,
  type PrivateTransport,
  ProtectTransport,
  createPrivateBundleTransport,
} from '@aztec-labs/ethereum/private-bundles';
import { getPrivateEndpointUrlProblem } from '@aztec-labs/ethereum/private-endpoint';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { DateProvider } from '@aztec-labs/foundation/timer';

import type { SpecificProverNodeConfig } from '../config.js';
import type { ProofOffers } from './private-proof-attempts.js';

/** The settings that say how to offer the proofs of a node that go without exits. */
export type ProofRouteConfig = Pick<
  SpecificProverNodeConfig,
  | 'proverNodeProofRoute'
  | 'proverNodePrivateRpcUrl'
  | 'proverNodePrivateRpcFast'
  | 'proverNodeDiscretionaryFallback'
  | 'proverNodeDisableProofPublish'
> &
  L1BuildersConfig & {
    l1ChainId: number;
    l1RpcUrls: string[];
    l1DebugRpcUrls?: string[];
    dataDirectory?: string;
    /** Part of the submission window that a mandatory proof keeps, with or without exits. */
    relayerProofBundlesMinWindowShare: number;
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
  dateProvider?: DateProvider;
};

/**
 * Checks the settings of the private offers of proofs. Returns undefined if all of them go the ordinary way.
 * @throws ProofRouteConfigError, or PrivateBundleConfigError for a setting of a builder, with what to fix.
 */
export function resolveProofOffers(config: ProofRouteConfig, deps: ProofOffersDeps): ProofOffers | undefined {
  const { joint } = deps;
  const alone = resolveAloneTransport(config, deps);
  if (!alone && !joint) {
    if (config.proverNodeDiscretionaryFallback) {
      throw new ProofRouteConfigError(
        "PROVER_NODE_DISCRETIONARY_FALLBACK has no effect if PROVER_NODE_PROOF_ROUTE is 'ordinary' and " +
          'RELAYER_PROOF_BUNDLES_ENABLED is not set.',
      );
    }
    return undefined;
  }
  const minWindowShare = config.relayerProofBundlesMinWindowShare;
  if (!(minWindowShare >= 0 && minWindowShare <= 1)) {
    throw new ProofRouteConfigError('RELAYER_PROOF_BUNDLES_MIN_WINDOW_SHARE has to be from 0 to 1.');
  }
  return { alone, joint, minWindowShare };
}

function resolveAloneTransport(
  config: ProofRouteConfig,
  { getAccounts, dateProvider }: ProofOffersDeps,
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
    return new ProtectTransport({ url, fast }, undefined, dateProvider);
  }
  const builders = l1Builders.filter(({ uses }) => uses.includes('proof'));
  if (builders.length === 0) {
    throw new ProofRouteConfigError(
      "PROVER_NODE_PROOF_ROUTE is 'builders', so set an L1 builder in L1_BUILDER_IDS that has proof in its " +
        'L1_BUILDER_<ID>_USES.',
    );
  }
  return createPrivateBundleTransport({ ...config, builders, accounts: getAccounts(), dateProvider });
}
