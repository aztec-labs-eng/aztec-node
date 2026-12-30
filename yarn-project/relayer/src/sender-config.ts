import { type PrivateTransport, getFlashbotsRelayUrl, isFlashbotsRelay } from '@aztec-labs/ethereum/private-bundles';
import { getEndpointUrlProblem, getPrivateEndpointUrlProblem } from '@aztec-labs/ethereum/private-endpoint';
import { type EnvVar, SecretValue } from '@aztec-labs/foundation/config';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { RelayCodecError, type RelayPriorityFeeSettings, resolveRelayPriorityFeeSettings } from '@aztec-labs/relay-lib';
import { mainnet } from 'viem/chains';

import type { RelayerConfig, RelayerL1Config } from './config.js';
import { RelayerConfigError } from './errors.js';
import { type BuildersDeps, createBuildersTransport } from './l1-builders.js';

const DEFAULT_PRIVATE_RPC_MAX_BLOCKS = 3;

/** For how many blocks Flashbots says that it tries to include a private transaction. The protocol of L1 has no limit. */
const MAX_PRIVATE_RPC_MAX_BLOCKS = 25;

/** Where the transactions that execute requests go, and nowhere else. */
export type RelayRoute = { type: 'public' } | ProtectRelayRoute | BuildersRelayRoute;

/** Sends each execution at the same time to all the builders that can have it, and only to them, for one block. */
export type BuildersRelayRoute = {
  type: 'builders';
  /** Only has the builders with the `exit` use as endpoints for an execution. */
  transport: PrivateTransport;
};

/** Sends the executions only to an endpoint with the API of Flashbots Protect. */
export type ProtectRelayRoute = {
  type: 'protect';
  url: SecretValue<string>;
  /** Whether the endpoint can share the transactions with more builders and searchers. */
  fast: boolean;
  /** Most consecutive L1 blocks to ask the endpoint to try to include each transaction in. */
  maxBlocks: number;
  /** Gets the MEV refunds. Unset if the endpoint is not the relay of Flashbots, since others may not take it. */
  mevRefundRecipient?: EthAddress;
};

/** Says where the executions go, for the logs. Has the server, but nothing of its URL that can hold credentials. */
export function describeRelayRoute(route: RelayRoute): string {
  if (route.type === 'public') {
    return 'The relayer sends executions through the L1 RPC of the node, where everyone can see them';
  }
  if (route.type === 'builders') {
    const ids = route.transport.getEndpointsFor({ type: 'exit', dataBytes: 0 }).join(', ');
    return `The relayer sends each execution to these L1 builders, for the next L1 block, and nowhere else: ${ids}`;
  }
  const blocks = route.maxBlocks === 1 ? 'the next L1 block' : `the next ${route.maxBlocks} L1 blocks at most`;
  return (
    `The relayer sends executions only to a private endpoint, ${new URL(route.url.getValue()).host}, ` +
    `${route.fast ? 'in' : 'without'} the fast mode, for ${blocks}`
  );
}

/** How the relayer sends executions, and which ones are worth it. */
export type RelaySenderConfig = {
  route: RelayRoute;
  /** Least that an execution has to earn after its cost and that of its settlement, in wei. */
  minProfitWei: bigint;
  /** Fee-history settings for execution priority fee estimation. */
  priorityFee: RelayPriorityFeeSettings;
};

type RelayRouteConfig = Pick<
  RelayerConfig,
  'relayerExecutionRoute' | 'relayerPrivateRpcUrl' | 'relayerPrivateRpcFast' | 'relayerPrivateRpcMaxBlocks'
> &
  RelayerL1Config;

/** What the settings of the sender depend on. */
type RelaySenderAccounts = {
  payee: EthAddress;
  /** The L1 accounts of all the roles of the node. */
  accounts: EthAddress[];
};

/**
 * Checks the settings of the sender, for a relayer that executes requests.
 * @throws RelayerConfigError with the setting to fix. It never has the URL, which can hold credentials.
 */
export function resolveRelaySenderConfig(
  config: RelayRouteConfig &
    Pick<RelayerConfig, 'relayerMinProfitWei'> &
    Partial<Pick<RelayerConfig, 'relayerExecutionPriorityFeePercentile' | 'relayerExecutionPriorityFeeBlockCount'>>,
  accounts: RelaySenderAccounts,
  buildersDeps: BuildersDeps = {},
): RelaySenderConfig {
  const {
    relayerMinProfitWei: minProfitWei,
    relayerExecutionPriorityFeePercentile: percentile,
    relayerExecutionPriorityFeeBlockCount: blockCount,
  } = config;
  const route = resolveRoute(config, accounts, buildersDeps);
  if (minProfitWei < 0n) {
    throw new RelayerConfigError('RELAYER_MIN_PROFIT_WEI is below 0.');
  }
  const priorityFee = resolveSenderPriorityFee(percentile, blockCount);
  return { route, minProfitWei, priorityFee };
}

function resolveSenderPriorityFee(
  percentile: number | undefined,
  blockCount: number | undefined,
): RelayPriorityFeeSettings {
  try {
    resolveRelayPriorityFeeSettings({ percentile });
  } catch (err) {
    if (err instanceof RelayCodecError) {
      throw new RelayerConfigError(`RELAYER_EXECUTION_PRIORITY_FEE_PERCENTILE is invalid: ${err.message}.`);
    }
    throw err;
  }
  try {
    return resolveRelayPriorityFeeSettings({ percentile, blockCount });
  } catch (err) {
    if (err instanceof RelayCodecError) {
      throw new RelayerConfigError(`RELAYER_EXECUTION_PRIORITY_FEE_BLOCK_COUNT is invalid: ${err.message}.`);
    }
    throw err;
  }
}

/**
 * Parses the URL of a server that the operator chose, which can hold credentials in its path or its query.
 * @throws RelayerConfigError without the URL.
 */
export function parseEndpointUrl(setting: EnvVar, url: SecretValue<string>): URL {
  const problem = getEndpointUrlProblem(url.getValue());
  if (problem) {
    throw new RelayerConfigError(`${setting} ${problem}`);
  }
  return new URL(url.getValue());
}

function resolveRoute(
  config: RelayRouteConfig,
  senderAccounts: RelaySenderAccounts,
  buildersDeps: BuildersDeps,
): RelayRoute {
  const { payee } = senderAccounts;
  const {
    relayerExecutionRoute: type = 'protect',
    relayerPrivateRpcUrl: url,
    relayerPrivateRpcFast: fast,
    relayerPrivateRpcMaxBlocks: configuredMaxBlocks,
    l1ChainId,
    l1RpcUrls,
    l1DebugRpcUrls,
  } = config;
  if (type === 'public' && l1ChainId === mainnet.id) {
    throw new RelayerConfigError(
      "RELAYER_EXECUTION_ROUTE is 'public', which is not available on mainnet, where others would copy the " +
        "transactions. Remove it to use the 'protect' route.",
    );
  }
  if (type !== 'protect') {
    const settings: Partial<Record<EnvVar, unknown>> = {
      RELAYER_PRIVATE_RPC_URL: url,
      RELAYER_PRIVATE_RPC_FAST: fast,
      RELAYER_PRIVATE_RPC_MAX_BLOCKS: configuredMaxBlocks,
    };
    const unused = Object.entries(settings).find(([, value]) => value !== undefined);
    if (unused) {
      throw new RelayerConfigError(`${unused[0]} has no effect if RELAYER_EXECUTION_ROUTE is '${type}'.`);
    }
    return type === 'public' ? { type } : resolveBuildersRoute(config, senderAccounts, buildersDeps);
  }

  if (url?.getValue().trim() === '') {
    throw new RelayerConfigError(
      'RELAYER_PRIVATE_RPC_URL is empty. Set it to the URL of a private endpoint, or remove it to use the relay of ' +
        'Flashbots, on the L1 chains that have one.',
    );
  }
  const endpointUrl = url?.getValue() ?? getFlashbotsRelayUrl(l1ChainId);
  if (!endpointUrl) {
    throw new RelayerConfigError(
      "RELAYER_EXECUTION_ROUTE is 'protect', and there is no default endpoint for this L1 chain. Set " +
        "RELAYER_PRIVATE_RPC_URL, or set the route to 'public'.",
    );
  }
  const problem = getPrivateEndpointUrlProblem(endpointUrl, { l1ChainId, l1RpcUrls, l1DebugRpcUrls });
  if (problem) {
    throw new RelayerConfigError(`RELAYER_PRIVATE_RPC_URL ${problem}`);
  }
  const maxBlocks = configuredMaxBlocks ?? DEFAULT_PRIVATE_RPC_MAX_BLOCKS;
  if (!Number.isInteger(maxBlocks) || maxBlocks < 1 || maxBlocks > MAX_PRIVATE_RPC_MAX_BLOCKS) {
    throw new RelayerConfigError(
      `RELAYER_PRIVATE_RPC_MAX_BLOCKS has to be a whole number from 1 to ${MAX_PRIVATE_RPC_MAX_BLOCKS}.`,
    );
  }
  return {
    type,
    url: new SecretValue(endpointUrl),
    fast: fast ?? true,
    maxBlocks,
    mevRefundRecipient: isFlashbotsRelay(endpointUrl) ? payee : undefined,
  };
}

function resolveBuildersRoute(
  config: RelayRouteConfig,
  accounts: RelaySenderAccounts,
  buildersDeps: BuildersDeps,
): BuildersRelayRoute {
  if (!buildersDeps.builders?.some(({ uses }) => uses.includes('exit'))) {
    throw new RelayerConfigError(
      "RELAYER_EXECUTION_ROUTE is 'builders', which needs an L1 builder in L1_BUILDER_IDS that has exit in its " +
        'L1_BUILDER_<ID>_USES. There are only default builders on Ethereum mainnet, if L1_BUILDER_IDS is not set at all.',
    );
  }
  return { type: 'builders', transport: createBuildersTransport(config, accounts, buildersDeps) };
}
