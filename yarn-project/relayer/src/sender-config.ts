import { getEndpointUrlProblem, getPrivateEndpointUrlProblem } from '@aztec-labs/ethereum/private-endpoint';
import type { EnvVar, SecretValue } from '@aztec-labs/foundation/config';
import { mainnet } from 'viem/chains';

import type { RelayerConfig, RelayerL1Config } from './config.js';
import { RelayerConfigError } from './errors.js';

/** Where the transactions that execute requests go, and nowhere else. */
export type RelayRoute =
  | { type: 'ordinary' }
  /** With `fast`, the endpoint can share the transactions with more builders and searchers. */
  | { type: 'private'; url: SecretValue<string>; fast: boolean };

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
      'set RELAYER_MIN_PROFIT_WEI to the least that an execution has to earn. With 0, it only has to cover its costs.',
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
  const isMainnet = l1ChainId === mainnet.id;
  if (type === undefined) {
    throw new RelayerConfigError(
      isMainnet
        ? "set RELAYER_EXECUTION_ROUTE to 'private', and RELAYER_PRIVATE_RPC_URL to a private endpoint."
        : "set RELAYER_EXECUTION_ROUTE to 'private' or 'ordinary', or to 'none' to only collect what the relayer is owed.",
    );
  }
  if (type === 'ordinary' && isMainnet) {
    throw new RelayerConfigError(
      "RELAYER_EXECUTION_ROUTE is 'ordinary', which is not available on mainnet, where others would copy the " +
        "transactions. Set it to 'private', and RELAYER_PRIVATE_RPC_URL to a private endpoint.",
    );
  }
  if (type !== 'private') {
    const unused = url ? 'RELAYER_PRIVATE_RPC_URL' : fast ? 'RELAYER_PRIVATE_RPC_FAST' : undefined;
    if (unused) {
      throw new RelayerConfigError(`${unused} has no effect if RELAYER_EXECUTION_ROUTE is '${type}'.`);
    }
    return type === 'none' ? undefined : { type };
  }

  if (!url) {
    throw new RelayerConfigError("RELAYER_EXECUTION_ROUTE is 'private', so set RELAYER_PRIVATE_RPC_URL.");
  }
  const problem = getPrivateEndpointUrlProblem(url.getValue(), { l1ChainId, l1RpcUrls, l1DebugRpcUrls });
  if (problem) {
    throw new RelayerConfigError(`RELAYER_PRIVATE_RPC_URL ${problem}`);
  }
  return { type, url, fast };
}
