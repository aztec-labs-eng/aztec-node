import {
  type L1Builder,
  type L1BuilderUse,
  type L1BuildersConfig,
  type ListedL1Builder,
  getDefaultL1Builders,
} from '@aztec-labs/ethereum/private-bundles';
import { compactArray } from '@aztec-labs/foundation/collection';
import { SecretValue } from '@aztec-labs/foundation/config';
import type { Logger } from '@aztec-labs/foundation/log';
import { join } from 'path';

import type { RelayerConfig, RelayerL1Config, RelayerProverConfig, RelayerStorageConfig } from './config.js';
import { RelayerConfigError } from './errors.js';
import { loadIdentityKey } from './key-file.js';
import { BUILDER_KEY_FILE_PREFIX } from './l1-builders.js';
import { getProofBundlesProblem } from './proof-bundles-config.js';
import { getRelayerWork } from './relayer-mode.js';

/**
 * Returns the builders that can get something from the node: those that the operator listed or, without a list, the ones
 * that this release knows for the L1 chain. Each one without a key gets one of its own, which stays in the data directory.
 * @param opts.sendsProofs - Whether proofs without exits go to builders.
 * @param opts.getL1ChainId - Asks the L1 RPC which chain it is on. Only called if the default builders can get something.
 * @throws RelayerConfigError if the L1 RPC is on another chain, whose transactions the default builders must not get.
 */
export async function loadBuilders(
  config: Pick<
    RelayerConfig,
    'relayerMode' | 'relayerProofBundlesEnabled' | 'relayerExecutionRoute' | 'relayerScreeningMethod'
  > &
    RelayerStorageConfig &
    RelayerProverConfig &
    Pick<RelayerL1Config, 'l1ChainId'> &
    L1BuildersConfig,
  { sendsProofs, getL1ChainId, log }: { sendsProofs: boolean; getL1ChainId: () => Promise<number>; log: Logger },
): Promise<L1Builder[]> {
  const { l1ChainId, dataDirectory, l1Builders: listed } = config;
  const { executes } = getRelayerWork(config.relayerMode);
  const hasBundles = executes && config.relayerProofBundlesEnabled !== false && !getProofBundlesProblem(config);
  const uses = compactArray<L1BuilderUse>([
    sendsProofs ? 'proof' : undefined,
    executes && config.relayerExecutionRoute === 'builders' ? 'exit' : undefined,
    hasBundles ? 'joint' : undefined,
  ]);
  const known: ListedL1Builder[] = listed ?? getDefaultL1Builders(l1ChainId);
  // Without a place for the keys, other checks stop the node.
  const builders = known.filter(
    ({ uses: allowed, authKey }) => allowed.some(use => uses.includes(use)) && (authKey || dataDirectory),
  );
  if (builders.length === 0) {
    return [];
  }
  if (!listed) {
    const actual = await getL1ChainId();
    if (actual !== l1ChainId) {
      throw new RelayerConfigError(
        `L1_CHAIN_ID is ${l1ChainId}, but the ETHEREUM_HOSTS are on chain ${actual}. The default ` +
          'builders only get anything if both are the same.',
      );
    }
    log.info(
      `L1_BUILDER_IDS is not set, so what the relayer has for builders goes to the default ones: ` +
        builders.map(({ id }) => id).join(', '),
    );
  }

  const loadKey = async (id: string) => {
    const keyFile = join(dataDirectory!, `${BUILDER_KEY_FILE_PREFIX}${id.toLowerCase()}`);
    const { key } = await loadIdentityKey(keyFile, `the builder ${id}`, log);
    return new SecretValue(key);
  };
  const loaded: L1Builder[] = [];
  for (const { authKey, ...builder } of builders) {
    loaded.push({ ...builder, authKey: authKey ?? (await loadKey(builder.id)) });
  }
  return loaded;
}
