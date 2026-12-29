import {
  type IL1BuilderMetrics,
  type L1Builder,
  type L1BuildersConfig,
  PrivateBundleConfigError,
  type PrivateTransport,
  createPrivateBundleTransport,
} from '@aztec-labs/ethereum/private-bundles';
import { pick } from '@aztec-labs/foundation/collection';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { DateProvider } from '@aztec-labs/foundation/timer';

import type { RelayerL1Config } from './config.js';
import { RelayerConfigError } from './errors.js';

/** Start of the names of the files in the data directory with the key for each default builder. */
export const BUILDER_KEY_FILE_PREFIX = 'relayer-builder-key-';

/** What the builders need that is not in the settings. */
export type BuildersDeps = {
  /** What `loadDefaultBuilders` returned for the same settings. */
  defaultBuilders?: L1Builder[];
  builderMetrics?: IL1BuilderMetrics;
  dateProvider?: DateProvider;
};

/** Returns the builders that the operator listed, or the default ones if there is no list. */
export function getBuilders(
  { l1Builders }: L1BuildersConfig,
  { defaultBuilders }: Pick<BuildersDeps, 'defaultBuilders'>,
): L1Builder[] {
  return l1Builders ?? defaultBuilders ?? [];
}

/**
 * Creates the transport to those builders. Each one only gets what its settings allow.
 * @param node.payee - The payee of the relayer, which gets the refunds of the builders that can send them to it.
 * @param node.accounts - The L1 accounts of all the roles of the node.
 * @throws RelayerConfigError with the setting to fix. It never has a URL nor a key.
 */
export function createBuildersTransport(
  config: RelayerL1Config,
  { payee, accounts }: { payee: EthAddress; accounts: EthAddress[] },
  deps: BuildersDeps,
): PrivateTransport {
  try {
    return createPrivateBundleTransport({
      ...pick(config, 'l1ChainId', 'l1RpcUrls', 'l1DebugRpcUrls'),
      builders: getBuilders(config, deps),
      accounts,
      refundRecipient: payee,
      metrics: deps.builderMetrics,
      dateProvider: deps.dateProvider,
    });
  } catch (err) {
    if (err instanceof PrivateBundleConfigError) {
      const hint = config.l1Builders
        ? ''
        : ` It is a default builder, whose key is in a file of DATA_DIRECTORY that starts with ${BUILDER_KEY_FILE_PREFIX}. ` +
          'Set L1_BUILDER_IDS to choose the builders.';
      throw new RelayerConfigError(`${err.message}${hint}`);
    }
    throw err;
  }
}
