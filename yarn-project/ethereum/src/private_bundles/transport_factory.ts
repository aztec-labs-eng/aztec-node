import type { SecretValue } from '@aztec-labs/foundation/config';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { DateProvider } from '@aztec-labs/foundation/timer';
import type { Hex } from 'viem';
import { privateKeyToAddress } from 'viem/accounts';

import { getPrivateEndpointUrlProblem } from '../private_endpoint.js';
import { type L1Builder, PrivateBundleConfigError } from './builder_settings.js';
import { BuildersTransport } from './builders_transport.js';
import type { IL1BuilderMetrics, PrivateTransport } from './transport.js';

/**
 * Checks the settings of the builders against those of the node, and returns the transport for all of them. Experimental:
 * no real builder has been tried.
 * @param settings.accounts - Every account that this process can send transactions from.
 * @param settings.refundRecipient - Who gets the refunds of the builders that can send them to someone else.
 * @throws PrivateBundleConfigError with what to fix.
 */
export function createPrivateBundleTransport(settings: {
  builders: L1Builder[];
  accounts: EthAddress[];
  l1ChainId: number;
  l1RpcUrls: string[];
  l1DebugRpcUrls?: string[];
  dateProvider?: DateProvider;
  metrics?: IL1BuilderMetrics;
  refundRecipient?: EthAddress;
}): PrivateTransport {
  const { builders, accounts, dateProvider, metrics, refundRecipient } = settings;
  for (const { id, url } of builders) {
    const problem = getPrivateEndpointUrlProblem(url.getValue(), settings);
    if (problem) {
      throw new PrivateBundleConfigError(`L1_BUILDER_${id}_URL ${problem}`);
    }
  }
  for (const { id, authKey } of builders) {
    const authAddress = getAddressOfKey(id, authKey);
    if (accounts.some(account => account.toString() === authAddress)) {
      throw new PrivateBundleConfigError(
        `L1_BUILDER_${id}_AUTH_KEY is the key of ${authAddress}, which sends transactions. Use a new key for it.`,
      );
    }
  }
  return new BuildersTransport(builders, { refundRecipient, dateProvider, metrics });
}

function getAddressOfKey(id: string, key: SecretValue<Hex>): string {
  try {
    return privateKeyToAddress(key.getValue()).toLowerCase();
  } catch {
    // Without the error, which could have the key.
    throw new PrivateBundleConfigError(`L1_BUILDER_${id}_AUTH_KEY is not a valid private key.`);
  }
}
