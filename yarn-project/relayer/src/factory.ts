import type { ViemPublicClient } from '@aztec-labs/ethereum/types';
import { type Logger, createLogger } from '@aztec-labs/foundation/log';
import type { DateProvider } from '@aztec-labs/foundation/timer';
import type { KeystoreManager } from '@aztec-labs/node-keystore';
import type { TelemetryClient } from '@aztec-labs/telemetry-client';

import type { RelayerAccountSourceConfig, RelayerConfig } from './config.js';
import { type NodeDeployment, verifyRelayVault } from './deployment.js';
import { type RelayerComponent, RelayerService } from './relayer-service.js';
import { type RelayerSettings, resolveRelayerSettings } from './settings.js';

export type RelayerDeps = {
  /** The L1 public client of the node. */
  l1Client: ViemPublicClient;
  keyStoreManager: KeystoreManager;
  telemetry?: TelemetryClient;
  dateProvider?: DateProvider;
  log?: Logger;
};

/**
 * Creates the relayer of a node. Does not read L1 or contact remote signers until the relayer starts.
 * @param settings - What `resolveRelayerSettings` returned for `config`.
 */
export function createRelayer(
  config: RelayerConfig & RelayerAccountSourceConfig,
  settings: RelayerSettings,
  node: NodeDeployment,
  deps: RelayerDeps,
): RelayerService {
  const { l1Client, keyStoreManager, telemetry, dateProvider, log = createLogger('relayer') } = deps;
  const components: RelayerComponent[] = [];

  const verifyDeployment = async () => {
    const deployment = await verifyRelayVault(l1Client, settings.vault, node, log);
    await keyStoreManager.validateRelayerSigners();
    return deployment;
  };

  const checkKeyStore = (reloaded: KeystoreManager) => {
    resolveRelayerSettings(config, reloaded);
  };

  return new RelayerService({ settings, checkKeyStore, verifyDeployment, components, telemetry, dateProvider, log });
}
