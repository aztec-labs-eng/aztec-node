import type { EnvVar, SecretValue } from '@aztec-labs/foundation/config';
import { mainnet } from 'viem/chains';

import type { RelayerConfig, RelayerL1Config } from './config.js';
import { RelayerConfigError } from './errors.js';

/** Where the transactions that execute requests go, and nowhere else. */
export type RelayRoute = { type: 'ordinary' } | { type: 'private'; url: SecretValue<string> };

/** How the relayer sends executions, and which ones are worth it. */
export type RelaySenderConfig = {
  route: RelayRoute;
  /** Least that an execution has to earn, in wei. */
  minProfitWei: bigint;
};

/**
 * Checks the settings of the sender.
 * @returns Undefined if the relayer does not execute requests.
 * @throws RelayerConfigError with the setting to fix. It never has the URL, which can hold credentials.
 */
export function resolveRelaySenderConfig(
  config: Pick<RelayerConfig, 'relayerExecutionRoute' | 'relayerPrivateRpcUrl' | 'relayerMinProfitWei'> &
    RelayerL1Config,
): RelaySenderConfig | undefined {
  const { relayerMinProfitWei: minProfitWei } = config;
  const route = resolveRoute(config);
  if (!route) {
    return undefined;
  }
  if (minProfitWei === undefined) {
    throw new RelayerConfigError(
      'set RELAYER_MIN_PROFIT_WEI to the least that an execution has to earn. With 0, it only has to cover its cost.',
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
  const parsed = URL.parse(url.getValue());
  if (!parsed || !['http:', 'https:'].includes(parsed.protocol)) {
    throw new RelayerConfigError(`${setting} is not an HTTP URL.`);
  }
  if (parsed.username || parsed.password) {
    throw new RelayerConfigError(`${setting} cannot have a user or a password.`);
  }
  return parsed;
}

function resolveRoute({
  relayerExecutionRoute: type,
  relayerPrivateRpcUrl: url,
  l1ChainId,
  l1RpcUrls,
}: Pick<RelayerConfig, 'relayerExecutionRoute' | 'relayerPrivateRpcUrl'> & RelayerL1Config): RelayRoute | undefined {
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
    if (url) {
      throw new RelayerConfigError(`RELAYER_PRIVATE_RPC_URL has no effect if RELAYER_EXECUTION_ROUTE is '${type}'.`);
    }
    return type === 'none' ? undefined : { type };
  }

  if (!url) {
    throw new RelayerConfigError("RELAYER_EXECUTION_ROUTE is 'private', so set RELAYER_PRIVATE_RPC_URL.");
  }
  const parsed = parseEndpointUrl('RELAYER_PRIVATE_RPC_URL', url);
  if (isMainnet && parsed.protocol !== 'https:') {
    throw new RelayerConfigError('RELAYER_PRIVATE_RPC_URL has to use https on mainnet.');
  }
  // An ordinary RPC may show transactions to everyone, and the setting is easy to fill in with the wrong URL.
  if (l1RpcUrls.some(rpcUrl => URL.parse(rpcUrl)?.host === parsed.host)) {
    throw new RelayerConfigError('RELAYER_PRIVATE_RPC_URL is on the same server as one of the ETHEREUM_HOSTS.');
  }
  return { type, url };
}
