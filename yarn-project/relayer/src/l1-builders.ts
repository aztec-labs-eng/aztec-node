import {
  type IL1BuilderMetrics,
  type L1Builder,
  PrivateBundleConfigError,
  type PrivateTransport,
  createPrivateBundleTransport,
} from '@aztec-labs/ethereum/private-bundles';
import { pick } from '@aztec-labs/foundation/collection';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { DateProvider } from '@aztec-labs/foundation/timer';

import type { RelayerL1Config } from './config.js';
import { RelayerConfigError } from './errors.js';

/** Start of the names of the files in the data directory with the keys that the node creates, one for each builder. */
export const BUILDER_KEY_FILE_PREFIX = 'relayer-builder-key-';

/** What the builders need that is not in the settings. */
export type BuildersDeps = {
  /** What `loadBuilders` returned for the same settings. */
  builders?: L1Builder[];
  builderMetrics?: IL1BuilderMetrics;
  dateProvider?: DateProvider;
};

/**
 * Creates the transport to those builders. Each one only gets what its settings allow.
 * @param node.payee - The payee of the relayer, which gets the refunds of the builders that can send them to it.
 * @param node.accounts - The L1 accounts of all the roles of the node.
 * @throws RelayerConfigError with the setting to fix. It never has a URL nor a key.
 */
export function createBuildersTransport(
  config: RelayerL1Config,
  { payee, accounts }: { payee: EthAddress; accounts: EthAddress[] },
  { builders = [], builderMetrics, dateProvider }: BuildersDeps,
): PrivateTransport {
  try {
    return createPrivateBundleTransport({
      ...pick(config, 'l1ChainId', 'l1RpcUrls', 'l1DebugRpcUrls'),
      builders,
      accounts,
      refundRecipient: payee,
      metrics: builderMetrics,
      dateProvider,
    });
  } catch (err) {
    if (err instanceof PrivateBundleConfigError) {
      const hasAllKeys = config.l1Builders?.every(({ authKey }) => authKey);
      const hint = hasAllKeys
        ? ''
        : ` The key of a builder without that setting is in a file of DATA_DIRECTORY that starts with ${BUILDER_KEY_FILE_PREFIX}.`;
      throw new RelayerConfigError(`${err.message}${hint}`);
    }
    throw err;
  }
}
