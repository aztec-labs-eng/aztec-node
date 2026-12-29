import { type PrivateTransport, getFlashbotsRelayUrl, isFlashbotsRelay } from '@aztec-labs/ethereum/private-bundles';
import { getEndpointUrlProblem, getPrivateEndpointUrlProblem } from '@aztec-labs/ethereum/private-endpoint';
import { type EnvVar, SecretValue } from '@aztec-labs/foundation/config';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { EthPrivateKey } from '@aztec-labs/node-keystore/types';
import { privateKeyToAddress } from 'viem/accounts';
import { mainnet } from 'viem/chains';

import type { RelayerConfig, RelayerL1Config } from './config.js';
import { RelayerConfigError } from './errors.js';
import { type BuildersDeps, createBuildersTransport, getBuilders } from './l1-builders.js';

const DEFAULT_PRIVATE_RPC_MAX_BLOCKS = 3;

/** For how many blocks Flashbots says that it tries to include a private transaction. The protocol of L1 has no limit. */
const MAX_PRIVATE_RPC_MAX_BLOCKS = 25;

/** Where the transactions that execute requests go, and nowhere else. */
export type RelayRoute = { type: 'ordinary' } | PrivateRelayRoute | BuildersRelayRoute;

/** Sends each execution at the same time to all the builders that can have it, and only to them, for one block. */
export type BuildersRelayRoute = {
  type: 'builders';
  /** Only has the builders with the `exit` use as endpoints for an execution. */
  transport: PrivateTransport;
};

/** Sends the executions only to an endpoint with the API of Flashbots Protect. */
export type PrivateRelayRoute = {
  type: 'private';
  url: SecretValue<string>;
  /** Whether the endpoint can share the transactions with more builders and searchers. */
  fast: boolean;
  /** Most consecutive L1 blocks to ask the endpoint to try to include each transaction in. */
  maxBlocks: number;
  /** Signs the requests, if the operator has a key for it. */
  authKey?: SecretValue<EthPrivateKey>;
  /** Unset if the endpoint is not the relay of Flashbots, since others may not know what to do with it. */
  refunds?: {
    recipient: EthAddress;
    /** Whether to delegate the gas refunds to the recipient, if the operator said so. */
    delegatesGas?: boolean;
  };
};

/** Says where the executions go, for the logs. Does not have the URL, which can hold credentials. */
export function describeRelayRoute(route: RelayRoute | undefined): string {
  if (!route) {
    return 'The relayer does not execute requests, and only collects what it is owed';
  }
  if (route.type === 'ordinary') {
    return 'The relayer sends executions through the L1 RPC of the node, where everyone can see them';
  }
  if (route.type === 'builders') {
    const ids = route.transport.getEndpointsFor({ type: 'exit', dataBytes: 0 }).join(', ');
    return `The relayer sends each execution to these L1 builders, for the next L1 block, and nowhere else: ${ids}`;
  }
  const blocks = route.maxBlocks === 1 ? 'the next L1 block' : `the next ${route.maxBlocks} L1 blocks at most`;
  return (
    `The relayer sends executions only to a private endpoint, ${route.fast ? 'in' : 'without'} the fast mode, for ` +
    blocks
  );
}

/** How the relayer sends executions, and which ones are worth it. */
export type RelaySenderConfig = {
  route: RelayRoute;
  /** Least that an execution has to earn after its cost and that of its settlement, in wei. */
  minProfitWei: bigint;
};

type RelayRouteConfig = Pick<
  RelayerConfig,
  | 'relayerExecutionRoute'
  | 'relayerPrivateRpcUrl'
  | 'relayerPrivateRpcFast'
  | 'relayerPrivateRpcMaxBlocks'
  | 'relayerPrivateRpcAuthKey'
  | 'relayerPrivateRpcDelegateRefunds'
> &
  RelayerL1Config;

/** What the settings of the sender depend on. */
type RelaySenderAccounts = {
  payee: EthAddress;
  /** The L1 accounts of all the roles of the node. */
  accounts: EthAddress[];
};

/**
 * Checks the settings of the sender.
 * @returns Undefined if the relayer does not execute requests.
 * @throws RelayerConfigError with the setting to fix. It never has the URL, which can hold credentials.
 */
export function resolveRelaySenderConfig(
  config: RelayRouteConfig & Pick<RelayerConfig, 'relayerMinProfitWei'>,
  accounts: RelaySenderAccounts,
  buildersDeps: BuildersDeps = {},
): RelaySenderConfig | undefined {
  const { relayerMinProfitWei: minProfitWei } = config;
  const route = resolveRoute(config, accounts, buildersDeps);
  if (!route) {
    return undefined;
  }
  if (minProfitWei === undefined) {
    throw new RelayerConfigError(
      'set RELAYER_MIN_PROFIT_WEI to the least that an execution has to earn. With 0, it only has to cover its costs. To ' +
        "only collect what the relayer is owed, set RELAYER_EXECUTION_ROUTE to 'none' instead.",
    );
  }
  if (minProfitWei < 0n) {
    throw new RelayerConfigError('RELAYER_MIN_PROFIT_WEI is below 0.');
  }
  return { route, minProfitWei };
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
  { payee, accounts }: RelaySenderAccounts,
  buildersDeps: BuildersDeps,
): RelayRoute | undefined {
  const {
    relayerExecutionRoute: type = 'private',
    relayerPrivateRpcUrl: url,
    relayerPrivateRpcFast: fast,
    relayerPrivateRpcMaxBlocks: configuredMaxBlocks,
    relayerPrivateRpcAuthKey: authKey,
    relayerPrivateRpcDelegateRefunds: delegatesGas,
    l1ChainId,
    l1RpcUrls,
    l1DebugRpcUrls,
  } = config;
  if (type === 'ordinary' && l1ChainId === mainnet.id) {
    throw new RelayerConfigError(
      "RELAYER_EXECUTION_ROUTE is 'ordinary', which is not available on mainnet, where others would copy the " +
        "transactions. Remove it to use the 'private' route.",
    );
  }
  if (type !== 'private') {
    const settings: Partial<Record<EnvVar, unknown>> = {
      RELAYER_PRIVATE_RPC_URL: url,
      RELAYER_PRIVATE_RPC_FAST: fast,
      RELAYER_PRIVATE_RPC_MAX_BLOCKS: configuredMaxBlocks,
      RELAYER_PRIVATE_RPC_AUTH_KEY: authKey,
      RELAYER_PRIVATE_RPC_DELEGATE_REFUNDS: delegatesGas,
    };
    const unused = Object.entries(settings).find(([, value]) => value !== undefined);
    if (unused) {
      throw new RelayerConfigError(`${unused[0]} has no effect if RELAYER_EXECUTION_ROUTE is '${type}'.`);
    }
    switch (type) {
      case 'none':
        return undefined;
      case 'ordinary':
        return { type };
      case 'builders':
        return resolveBuildersRoute(config, accounts, buildersDeps);
    }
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
      "RELAYER_EXECUTION_ROUTE is 'private', and there is no default endpoint for this L1 chain. Set " +
        "RELAYER_PRIVATE_RPC_URL, or set the route to 'ordinary', or to 'none' to only collect what the relayer is owed.",
    );
  }
  const problem = getPrivateEndpointUrlProblem(endpointUrl, { l1ChainId, l1RpcUrls, l1DebugRpcUrls });
  if (problem) {
    throw new RelayerConfigError(`RELAYER_PRIVATE_RPC_URL ${problem}`);
  }
  if (authKey) {
    const identity = privateKeyToAddress(authKey.getValue());
    if (accounts.some(account => account.toString() === identity.toLowerCase())) {
      throw new RelayerConfigError(
        `RELAYER_PRIVATE_RPC_AUTH_KEY is the key of ${identity}, which is an account of the node. Use a new key for it.`,
      );
    }
  }
  const maxBlocks = configuredMaxBlocks ?? DEFAULT_PRIVATE_RPC_MAX_BLOCKS;
  if (!Number.isInteger(maxBlocks) || maxBlocks < 1 || maxBlocks > MAX_PRIVATE_RPC_MAX_BLOCKS) {
    throw new RelayerConfigError(
      `RELAYER_PRIVATE_RPC_MAX_BLOCKS has to be a whole number from 1 to ${MAX_PRIVATE_RPC_MAX_BLOCKS}.`,
    );
  }
  const isFlashbots = isFlashbotsRelay(endpointUrl);
  if (delegatesGas && !isFlashbots) {
    throw new RelayerConfigError(
      'RELAYER_PRIVATE_RPC_DELEGATE_REFUNDS has no effect if RELAYER_PRIVATE_RPC_URL is not the relay of Flashbots.',
    );
  }
  return {
    type,
    url: new SecretValue(endpointUrl),
    fast: fast ?? true,
    maxBlocks,
    authKey,
    refunds: isFlashbots ? { recipient: payee, delegatesGas } : undefined,
  };
}

function resolveBuildersRoute(
  config: RelayRouteConfig,
  accounts: EthAddress[],
  buildersDeps: BuildersDeps,
): BuildersRelayRoute {
  if (!getBuilders(config, buildersDeps).some(({ uses }) => uses.includes('exit'))) {
    throw new RelayerConfigError(
      "RELAYER_EXECUTION_ROUTE is 'builders', which needs an L1 builder in L1_BUILDER_IDS that has exit in its " +
        'L1_BUILDER_<ID>_USES. There are only default builders on Ethereum mainnet, if L1_BUILDER_IDS is not set at all.',
    );
  }
  return { type: 'builders', transport: createBuildersTransport(config, accounts, buildersDeps) };
}
