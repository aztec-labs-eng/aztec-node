import { getPublicClient } from '@aztec-labs/ethereum/client';
import { compactArray } from '@aztec-labs/foundation/collection';
import type { Logger } from '@aztec-labs/foundation/log';
import type { DateProvider } from '@aztec-labs/foundation/timer';
import type { KeystoreManager } from '@aztec-labs/node-keystore';
import { L1BuilderMetrics } from '@aztec-labs/node-lib/metrics';
import { type ProofOffers, type ProofRoutes, resolveProofOffers, resolveProofRoutes } from '@aztec-labs/prover-node';
import {
  type PrivateRpcIdentityConfig,
  type RelayerSettings,
  getRelayerWork,
  loadBuilders,
  resolvePrivateRpcIdentityConfig,
  resolveRelayerSettings,
} from '@aztec-labs/relayer';
import type { TelemetryClient } from '@aztec-labs/telemetry-client';
import type { PrivateKeyAccount } from 'viem/accounts';

import type { AztecNodeConfig } from './aztec-node/config.js';

/** Resolved relayer, proof-offer, and private-endpoint settings of a node. */
type NodeRelaySettings = {
  proofRoutes: ProofRoutes | undefined;
  relayerSettings: RelayerSettings | undefined;
  proofOffers: ProofOffers | undefined;
  identityConfig: PrivateRpcIdentityConfig | undefined;
};

/**
 * Checks the settings of the relayer, private proof offers, and L1 builders of a node, sharing one builder transport
 * instance across standalone exits, joint proof bundles, and standalone proofs.
 */
export async function resolveNodeRelaySettings(
  config: AztecNodeConfig,
  keyStoreManager: KeystoreManager | undefined,
  deps: {
    getL1ChainId?: () => Promise<number>;
    getPrivateRpcIdentity?: () => PrivateKeyAccount;
    telemetry?: TelemetryClient;
    dateProvider?: DateProvider;
    log: Logger;
  },
): Promise<NodeRelaySettings> {
  const {
    getL1ChainId = () => getPublicClient(config).getChainId(),
    getPrivateRpcIdentity,
    telemetry,
    dateProvider,
    log,
  } = deps;
  const proofRoutes = config.enableProverNode
    ? resolveProofRoutes(config, { hasFastProofs: getRelayerWork(config.relayerMode).provesForTips })
    : undefined;
  const builders = await loadBuilders(config, {
    sendsProofs: proofRoutes?.mandatory === 'builders' || proofRoutes?.discretionary === 'builders',
    getL1ChainId,
    log: log.createChild('l1-builders'),
  });
  const builderMetrics = telemetry
    ? new L1BuilderMetrics(
        telemetry.getMeter('L1Builders'),
        builders.map(({ id }) => id),
      )
    : undefined;
  const builderDeps = { builders, builderMetrics, dateProvider };
  const relayerSettings = resolveRelayerSettings(config, keyStoreManager, builderDeps);
  const executionRoute = relayerSettings?.execution?.sender.route;
  const joint = relayerSettings?.execution?.proofBundles?.transport;
  const getAccounts = () => keyStoreManager?.getAllAddresses() ?? [];
  const payee = relayerSettings?.payee;
  const proofOffers =
    proofRoutes &&
    resolveProofOffers(config, proofRoutes, {
      ...builderDeps,
      getAccounts,
      buildersTransport: joint ?? (executionRoute?.type === 'builders' ? executionRoute.transport : undefined),
      joint,
      getPrivateRpcIdentity,
      refundRecipient: payee,
    });
  const identityConfig = resolvePrivateRpcIdentityConfig(config, {
    urls: compactArray([
      executionRoute?.type === 'protect' ? executionRoute.url : undefined,
      proofRoutes?.privateRpc?.url,
    ]),
    payee,
    getAccounts,
  });
  return { proofRoutes, relayerSettings, proofOffers, identityConfig };
}
