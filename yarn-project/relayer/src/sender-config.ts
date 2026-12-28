import { getFlashbotsRelayUrl } from '@aztec-labs/ethereum/private-bundles';
import { getEndpointUrlProblem, getPrivateEndpointUrlProblem } from '@aztec-labs/ethereum/private-endpoint';
import { type EnvVar, SecretValue } from '@aztec-labs/foundation/config';
import { mainnet } from 'viem/chains';

import type { RelayerConfig, RelayerL1Config } from './config.js';
import { RelayerConfigError } from './errors.js';

/** Where the transactions that execute requests go, and nowhere else. */
export type RelayRoute =
  | { type: 'ordinary' }
  /** With `fast`, the endpoint can share the transactions with more builders and searchers. */
  | { type: 'private'; url: SecretValue<string>; fast: boolean };

/** Says where the executions go, for the logs. Does not have the URL, which can hold credentials. */
export function describeRelayRoute(route: RelayRoute | undefined): string {
  if (!route) {
    return 'The relayer does not execute requests, and only collects what it is owed';
  }
  if (route.type === 'ordinary') {
    return 'The relayer sends executions through the L1 RPC of the node, where everyone can see them';
  }
  return `The relayer sends executions only to a private endpoint, ${route.fast ? 'in' : 'without'} the fast mode`;
}

/** How the relayer sends executions, and which ones are worth it. */
export type RelaySenderConfig = {
  route: RelayRoute;
  /** Least that an execution has to earn after its cost and that of its settlement, in wei. */
  minProfitWei: bigint;
};

type RelayRouteConfig = Pick<
  RelayerConfig,
  'relayerExecutionRoute' | 'relayerPrivateRpcUrl' | 'relayerPrivateRpcFast'
> &
  RelayerL1Config;

/**
 * Checks the settings of the sender.
 * @returns Undefined if the relayer does not execute requests.
 * @throws RelayerConfigError with the setting to fix. It never has the URL, which can hold credentials.
 */
export function resolveRelaySenderConfig(
  config: RelayRouteConfig & Pick<RelayerConfig, 'relayerMinProfitWei'>,
): RelaySenderConfig | undefined {
  const { relayerMinProfitWei: minProfitWei } = config;
  const route = resolveRoute(config);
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

function resolveRoute({
  relayerExecutionRoute: type,
  relayerPrivateRpcUrl: url,
  relayerPrivateRpcFast: fast,
  l1ChainId,
  l1RpcUrls,
  l1DebugRpcUrls,
}: RelayRouteConfig): RelayRoute | undefined {
  if (type === 'ordinary' && l1ChainId === mainnet.id) {
    throw new RelayerConfigError(
      "RELAYER_EXECUTION_ROUTE is 'ordinary', which is not available on mainnet, where others would copy the " +
        "transactions. Remove it to use the 'private' route.",
    );
  }
  if (type !== 'private') {
    const unused = url ? 'RELAYER_PRIVATE_RPC_URL' : fast !== undefined ? 'RELAYER_PRIVATE_RPC_FAST' : undefined;
    if (unused) {
      throw new RelayerConfigError(`${unused} has no effect if RELAYER_EXECUTION_ROUTE is '${type}'.`);
    }
    return type === 'none' ? undefined : { type };
  }

  const endpointUrl = url?.getValue() || getFlashbotsRelayUrl(l1ChainId);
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
  return { type, url: new SecretValue(endpointUrl), fast: fast ?? true };
}
