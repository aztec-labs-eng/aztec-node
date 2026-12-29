import { type L1Builder, type L1BuildersConfig, getDefaultL1Builders } from '@aztec-labs/ethereum/private-bundles';
import { SecretValue } from '@aztec-labs/foundation/config';
import type { Logger } from '@aztec-labs/foundation/log';
import { join } from 'path';

import type { RelayerConfig, RelayerL1Config, RelayerStorageConfig } from './config.js';
import { RelayerConfigError } from './errors.js';
import { loadIdentityKey } from './key-file.js';
import { BUILDER_KEY_FILE_PREFIX } from './l1-builders.js';
import { getRelayerWork } from './relayer-mode.js';

/**
 * Returns the builders that get the proofs with exits, or the executions alone, if the operator turned one of them on
 * without a list. Each has a key of its own that stays in the data directory. Returns undefined if the relayer does not
 * execute requests, if both are off, if the operator has a list, also an empty one, or if this release knows no builders
 * for the L1 chain.
 * @param deps.getL1ChainId - Asks the L1 RPC which chain it is on. Only called if there are defaults for that of the node.
 * @throws RelayerConfigError if the L1 RPC is on another chain, whose transactions the builders must not get.
 */
export async function loadDefaultBuilders(
  config: Pick<RelayerConfig, 'relayerMode' | 'relayerProofBundlesEnabled' | 'relayerExecutionRoute'> &
    RelayerStorageConfig &
    Pick<RelayerL1Config, 'l1ChainId'> &
    L1BuildersConfig,
  { getL1ChainId, log }: { getL1ChainId: () => Promise<number>; log: Logger },
): Promise<L1Builder[] | undefined> {
  const { l1ChainId, dataDirectory } = config;
  const areUsed = config.relayerProofBundlesEnabled || config.relayerExecutionRoute === 'builders';
  if (!getRelayerWork(config.relayerMode).executes || !areUsed || config.l1Builders || !dataDirectory) {
    return undefined;
  }
  const known = getDefaultL1Builders(l1ChainId);
  if (known.length === 0) {
    return undefined;
  }
  const actual = await getL1ChainId();
  if (actual !== l1ChainId) {
    throw new RelayerConfigError(
      `L1_CHAIN_ID is ${l1ChainId}, but the ETHEREUM_HOSTS are on chain ${actual}. The default ` +
        'builders only get anything if both are the same.',
    );
  }

  const builders: L1Builder[] = [];
  for (const builder of known) {
    const keyFile = join(dataDirectory, `${BUILDER_KEY_FILE_PREFIX}${builder.id.toLowerCase()}`);
    const { key } = await loadIdentityKey(keyFile, `the builder ${builder.id}`, log);
    builders.push({ ...builder, authKey: new SecretValue(key) });
  }
  log.info(
    `L1_BUILDER_IDS is not set, so what the relayer has for builders goes to the default ones: ` +
      builders.map(({ id }) => id).join(', '),
  );
  return builders;
}
