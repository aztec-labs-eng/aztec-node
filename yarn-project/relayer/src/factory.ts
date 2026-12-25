import type { IL1AttemptStore } from '@aztec-labs/ethereum/l1-attempts';
import {
  type IL1TxStore,
  type L1TxUtilsConfig,
  defaultL1TxUtilsConfig,
  l1TxUtilsConfigMappings,
} from '@aztec-labs/ethereum/l1-tx-utils';
import type { ViemPublicClient } from '@aztec-labs/ethereum/types';
import { getKeys, pick } from '@aztec-labs/foundation/collection';
import { type Logger, createLogger } from '@aztec-labs/foundation/log';
import { DateProvider } from '@aztec-labs/foundation/timer';
import type { KeystoreManager } from '@aztec-labs/node-keystore';
import { createL1AttemptStore, createRelayerL1TxStore } from '@aztec-labs/node-lib/factories';
import { L1TxMetrics } from '@aztec-labs/node-lib/metrics';
import type { L2BlockSource } from '@aztec-labs/stdlib/block';
import type { DataStoreConfig } from '@aztec-labs/stdlib/kv-store';
import { type TelemetryClient, getTelemetryClient } from '@aztec-labs/telemetry-client';

import type { RelayerAccountSourceConfig, RelayerConfig } from './config.js';
import { type NodeDeployment, verifyRelayVault } from './deployment.js';
import { RelayPublisherPool } from './publisher-pool.js';
import { type RelayerComponent, RelayerService } from './relayer-service.js';
import { getRelayRequestLimits, openRelayRequestDatabase } from './request-store.js';
import { type FullTxSource, RelayRequestTracker } from './request-tracker.js';
import { type RelayerSettings, resolveRelayerSettings } from './settings.js';

export type RelayerDeps = {
  /** The L1 public client of the node. */
  l1Client: ViemPublicClient;
  keyStoreManager: KeystoreManager;
  /** The L2 chain of the node. */
  blockSource: L2BlockSource;
  /** The transaction pool of the node. */
  txSource: FullTxSource;
  /** Resolves once the block source has the chain that was on L1 when the node started. */
  waitForInitialSync: () => Promise<void>;
  telemetry?: TelemetryClient;
  dateProvider?: DateProvider;
  log?: Logger;
  /** Opens the store of the L1 attempt journal. Defaults to one in the data directory. */
  openAttemptStore?: () => Promise<IL1AttemptStore>;
  /** Opens the store of the ordinary L1 transactions. Defaults to one in the data directory. */
  openTxStore?: () => Promise<IL1TxStore>;
};

/**
 * Creates the relayer of a node. Does not read L1, open its stores or contact remote signers until the relayer starts.
 * @param settings - What `resolveRelayerSettings` returned for `config`.
 */
export function createRelayer(
  config: RelayerConfig & RelayerAccountSourceConfig & Omit<DataStoreConfig, 'rollupAddress'> & L1TxUtilsConfig,
  settings: RelayerSettings,
  node: NodeDeployment,
  deps: RelayerDeps,
): RelayerService {
  const {
    l1Client,
    keyStoreManager,
    blockSource,
    txSource,
    waitForInitialSync,
    telemetry = getTelemetryClient(),
    dateProvider = new DateProvider(),
    log = createLogger('relayer'),
    openAttemptStore = () => createL1AttemptStore(config, log.getBindings()),
    openTxStore = () => createRelayerL1TxStore(config, log.createChild('l1-tx-utils')),
  } = deps;

  const publisherPool = new RelayPublisherPool({
    client: l1Client,
    signers: keyStoreManager.createRelayerSigners()?.signers ?? [],
    payee: settings.payee,
    config: getPublisherConfig(config),
    openAttemptStore,
    openTxStore,
    metrics: new L1TxMetrics(telemetry.getMeter('L1TxUtils'), 'relayer', log.createChild('l1-tx-metrics')),
    dateProvider,
    log: log.createChild('publisher-pool'),
  });
  const requestTracker = new RelayRequestTracker({
    blockSource,
    txSource,
    openDatabase: () => openRelayRequestDatabase(config, log.getBindings()),
    limits: getRelayRequestLimits(config),
    telemetry,
    dateProvider,
    log: log.createChild('request-tracker'),
  });
  const components: RelayerComponent[] = [requestTracker, publisherPool];

  const verifyDeployment = async () => {
    const deployment = await verifyRelayVault(l1Client, settings.vault, node, log);
    await keyStoreManager.validateRelayerSigners();
    // Before that, the last final block that the node knows can be much older than the one on L1.
    await waitForInitialSync();
    return deployment;
  };

  const checkKeyStore = (reloaded: KeystoreManager) => {
    resolveRelayerSettings(config, reloaded);
  };

  return new RelayerService({ settings, checkKeyStore, verifyDeployment, components, telemetry, dateProvider, log });
}

function getPublisherConfig(config: L1TxUtilsConfig) {
  return {
    ...pick(config, ...getKeys(l1TxUtilsConfigMappings)),
    ethereumSlotDuration: config.ethereumSlotDuration ?? defaultL1TxUtilsConfig.ethereumSlotDuration,
    // A transaction without a timeout would keep its account in use forever, so 0 does not disable it here.
    txTimeoutMs: config.txTimeoutMs || defaultL1TxUtilsConfig.txTimeoutMs,
    // A cancellation costs a fee, and the nonce can be used again without one.
    cancelTxOnTimeout: false,
    // For tests of other roles.
    enableDelayer: false,
  };
}
