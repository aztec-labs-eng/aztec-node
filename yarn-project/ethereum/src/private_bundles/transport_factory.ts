import type { SecretValue } from '@aztec-labs/foundation/config';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { DateProvider } from '@aztec-labs/foundation/timer';
import type { Hex } from 'viem';
import { privateKeyToAddress } from 'viem/accounts';

import { getPrivateEndpointUrlProblem } from '../private_endpoint.js';
import { BuilderNetTransport } from './buildernet_transport.js';
import type { PrivateBundleTransport } from './transport.js';

/** The relay of Flashbots takes `eth_sendBundle`, but its documentation does not have `droppingTxHashes`. */
const FLASHBOTS_DOMAIN = 'flashbots.net';

/** The settings of the endpoint for bundles are not safe to start with. The message never has the URL or the key. */
export class PrivateBundleConfigError extends Error {
  constructor(problem: string) {
    super(`Cannot send private bundles: ${problem}`);
    this.name = 'PrivateBundleConfigError';
  }
}

/**
 * Checks the settings of an endpoint for bundles and returns its transport. Experimental: no real builder has been tried.
 * @param settings.authKey - Signs the requests and nothing else. The endpoint may pay refunds to its address.
 * @param settings.accounts - Every account that this process can send transactions from.
 * @throws PrivateBundleConfigError with what to fix.
 */
export function createPrivateBundleTransport(settings: {
  url: SecretValue<string>;
  authKey: SecretValue<Hex>;
  accounts: EthAddress[];
  l1ChainId: number;
  l1RpcUrls: string[];
  dateProvider?: DateProvider;
}): PrivateBundleTransport {
  const { url, authKey, accounts, dateProvider } = settings;
  const urlProblem = getPrivateEndpointUrlProblem(url.getValue(), settings);
  if (urlProblem) {
    throw new PrivateBundleConfigError(`the URL of the endpoint ${urlProblem}`);
  }
  // A host name can end in a dot.
  const hostname = new URL(url.getValue()).hostname.replace(/\.$/, '');
  if (hostname === FLASHBOTS_DOMAIN || hostname.endsWith(`.${FLASHBOTS_DOMAIN}`)) {
    throw new PrivateBundleConfigError(
      'the relay of Flashbots cannot leave an exit that fails out of a bundle. Use an endpoint of BuilderNet.',
    );
  }

  const authAddress = getAddressOfKey(authKey);
  if (accounts.some(account => account.toString() === authAddress)) {
    throw new PrivateBundleConfigError(
      `the key that signs the requests is the one of ${authAddress}, which sends transactions. Use a new key for it.`,
    );
  }
  return new BuilderNetTransport({ url, authKey, dateProvider });
}

function getAddressOfKey(key: SecretValue<Hex>): string {
  try {
    return privateKeyToAddress(key.getValue()).toLowerCase();
  } catch {
    // Without the error, which could have the key.
    throw new PrivateBundleConfigError('the key that signs the requests is not a valid private key.');
  }
}
