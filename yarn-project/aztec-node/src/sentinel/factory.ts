import type { EpochCache } from '@aztec-labs/epoch-cache';
import { createLogger } from '@aztec-labs/foundation/log';
import { createStore } from '@aztec-labs/kv-store/lmdb-v2';
import type { P2PClient } from '@aztec-labs/p2p';
import type { L2BlockSource } from '@aztec-labs/stdlib/block';
import type { CheckpointReexecutionTracker } from '@aztec-labs/stdlib/checkpoint';
import type { ChainConfig } from '@aztec-labs/stdlib/config';
import type { SlasherConfig, ValidatorClientConfig } from '@aztec-labs/stdlib/interfaces/server';
import type { DataStoreConfig } from '@aztec-labs/stdlib/kv-store';
import type { InboxEndpointReader } from '@aztec-labs/validator-client';

import type { SentinelConfig } from './config.js';
import { Sentinel } from './sentinel.js';
import { SentinelStore } from './store.js';

export async function createSentinel(
  epochCache: EpochCache,
  archiver: L2BlockSource,
  p2p: P2PClient,
  reexecutionTracker: CheckpointReexecutionTracker,
  inbox: InboxEndpointReader,
  config: SentinelConfig &
    DataStoreConfig &
    SlasherConfig &
    Pick<ChainConfig, 'l1ChainId' | 'rollupAddress'> &
    Pick<ValidatorClientConfig, 'disableValidator'>,
  logger = createLogger('node:sentinel'),
): Promise<Sentinel | undefined> {
  const runsValidator = !config.disableValidator;
  if (!runsValidator && !config.sentinelEnabled) {
    logger.verbose('Sentinel is disabled');
    return undefined;
  }
  if (runsValidator) {
    logger.info('Enabling sentinel since this node runs a validator');
  } else {
    logger.info('Enabling sentinel from SENTINEL_ENABLED configuration');
  }

  const kvStore = await createStore('sentinel', SentinelStore.SCHEMA_VERSION, config, logger.getBindings());
  const storeHistoryLength = config.sentinelHistoryLengthInEpochs * epochCache.getL1Constants().epochDuration;
  const storeHistoricEpochPerformanceLength = config.sentinelHistoricEpochPerformanceLengthInEpochs;
  const sentinelStore = new SentinelStore(kvStore, {
    historyLength: storeHistoryLength,
    historicEpochPerformanceLength: storeHistoricEpochPerformanceLength,
  });
  return new Sentinel(epochCache, archiver, p2p, sentinelStore, reexecutionTracker, inbox, config, logger);
}
