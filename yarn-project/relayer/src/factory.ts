import { BaseFeeHistory } from '@aztec-labs/ethereum/base-fee-history';
import {
  type IL1TxStore,
  type L1TxUtilsConfig,
  defaultL1TxUtilsConfig,
  l1TxUtilsConfigMappings,
} from '@aztec-labs/ethereum/l1-tx-utils';
import type { PublisherFunder } from '@aztec-labs/ethereum/publisher-funder';
import type { ViemPublicClient } from '@aztec-labs/ethereum/types';
import { getKeys, pick } from '@aztec-labs/foundation/collection';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type Logger, createLogger } from '@aztec-labs/foundation/log';
import { DateProvider } from '@aztec-labs/foundation/timer';
import type { KeystoreManager } from '@aztec-labs/node-keystore';
import { createRelayerL1TxStore } from '@aztec-labs/node-lib/factories';
import { L1TxMetrics } from '@aztec-labs/node-lib/metrics';
import { computeProofForwarderAddress, computeSubmissionGuardAddress } from '@aztec-labs/relay-deployment';
import type { L2BlockSource } from '@aztec-labs/stdlib/block';
import type {
  DiscretionaryProofSource,
  EpochProvingJobSource,
  RelayerVault,
} from '@aztec-labs/stdlib/interfaces/server';
import type { DataStoreConfig } from '@aztec-labs/stdlib/kv-store';
import { type TelemetryClient, getTelemetryClient } from '@aztec-labs/telemetry-client';

import { assembleRelayer } from './assembly.js';
import type { RelayerAccountSourceConfig, RelayerAccountsConfig, RelayerProverConfig } from './config.js';
import { type NodeDeployment, verifyGuardedProofs, verifyRelayVault } from './deployment.js';
import { RelayerConfigError } from './errors.js';
import { DEFAULT_EXECUTION_AUTHORITY_ID } from './latency-tips.js';
import { AccountingMetrics, RelayerInfoMetrics, createRelayerTelemetry } from './metrics.js';
import { OxideChain, type OxideChainDeps, type RelayerWorldState } from './oxide-chain.js';
import type { PendingTxSource } from './pending-requests.js';
import type { PrivateRpcIdentity } from './private-rpc-identity.js';
import { RelayerService } from './relayer-service.js';
import type { FullTxSource } from './request-tracker.js';
import type { SentTransactions } from './sent-transactions.js';
import { type RelayerSettings, checkPayeeIsNotVault, resolveRelayerAccounts } from './settings.js';
import { describeRelayerSettings } from './start-log.js';

export { createScreening } from './assembly.js';

export type RelayerDeps = {
  /** The L1 public client of the node. */
  l1Client: ViemPublicClient;
  keyStoreManager: KeystoreManager;
  /** The L2 chain of the node. */
  blockSource: L2BlockSource;
  /** The messages from L1 that the node knows. */
  messageSource: OxideChainDeps['messageSource'];
  /** The state trees of the node. */
  worldState: RelayerWorldState;
  /** The transaction pool of the node. */
  txSource: FullTxSource;
  /** The transactions that no block has. Needed if the settings say to execute their requests, and not used otherwise. */
  pendingTxSource?: PendingTxSource;
  /**
   * The jobs of the prover of the node, if it has one, to look up arguments while they run. Without it, requests are only
   * prepared once their proof is on L1.
   */
  provingJobs?: EpochProvingJobSource;
  /** The same prover, to ask it for proofs of part of an epoch. Needed if the settings say so. */
  prover?: DiscretionaryProofSource;
  /** Resolves once the block source has the chain that was on L1 when the node started. */
  waitForInitialSync: () => Promise<void>;
  telemetry?: TelemetryClient;
  dateProvider?: DateProvider;
  log?: Logger;
  /** Opens the store of the ordinary L1 transactions. Defaults to one in the data directory. */
  openTxStore?: () => Promise<IL1TxStore>;
  /**
   * What the other roles of the node send, for the accounting. If they send from its accounts and it is not told, the
   * accounting is not complete. Whoever gives it has to stop it, after those roles. Not used if the settings turn the
   * accounting off.
   */
  sentTransactions?: SentTransactions;
  /** Tops up the L1 accounts. Whoever gives it starts it before the relayer and stops it after. */
  funder?: PublisherFunder;
  /** The base fees of the last day on L1, to share them with the rest of the node. */
  baseFees?: BaseFeeHistory;
  /**
   * Signs the requests to the private endpoints of the node, which can also get proofs. Needed if the executions go to
   * one. The relayer sends its gas refunds to the payee.
   */
  privateRpcIdentity?: PrivateRpcIdentity;
};

/**
 * Creates the relayer of a node, over what it has in the data directory. Does not read L1 or contact remote signers until
 * the relayer starts, and those can fail without any effect on the node.
 * @param settings - What `resolveRelayerSettings` returned for `config`.
 * @param vault - What `resolveRelayerVault` returned for `config` and the rollup of the node.
 * @throws If it cannot read what it signed before, what that can cost, or its requests.
 */
export async function createRelayer(
  config: RelayerAccountsConfig &
    RelayerAccountSourceConfig &
    Pick<RelayerProverConfig, 'proverId'> &
    Omit<DataStoreConfig, 'rollupAddress'> &
    L1TxUtilsConfig & {
      /** The contract that the operator chose for the proofs, if it is not the one of the vault. */
      relayProofForwarderAddress?: EthAddress;
    },
  settings: RelayerSettings,
  vault: RelayerVault,
  node: NodeDeployment,
  deps: RelayerDeps,
): Promise<RelayerService> {
  const {
    l1Client,
    keyStoreManager,
    blockSource,
    messageSource,
    worldState,
    txSource,
    pendingTxSource,
    provingJobs,
    prover,
    waitForInitialSync,
    privateRpcIdentity,
    telemetry: nodeTelemetry = getTelemetryClient(),
    dateProvider = new DateProvider(),
    log = createLogger('relayer'),
    baseFees = new BaseFeeHistory({ client: l1Client, dateProvider, log: log.createChild('base-fees') }),
    openTxStore = () => createRelayerL1TxStore(config, log.createChild('l1-tx-utils')),
  } = deps;
  const publisherConfig = getPublisherConfig(config);
  const { proverIds, maxGasPrice } = settings.settlement;
  const { id, telemetry } = createRelayerTelemetry(nodeTelemetry, settings, vault, node);
  if (settings.execution?.sender.route.type === 'protect' && !privateRpcIdentity) {
    throw new Error('The relayer needs the identity of the node for its private endpoint');
  }
  const forwarder = config.relayProofForwarderAddress ?? computeProofForwarderAddress(vault.address);
  const contracts = { vault: vault.address, rollup: node.rollupAddress, outbox: node.outboxAddress };
  const guarded =
    settings.exitShare === undefined ? undefined : { guard: computeSubmissionGuardAddress(forwarder), forwarder };
  await using stores = new AsyncDisposableStack();
  const { accounting, components, settlementWorker, exitPlanner, inFlight, getL1State, worker } = await assembleRelayer(
    config,
    stores,
    settings,
    node,
    contracts,
    {
      l1Client,
      signers: keyStoreManager.createRelayerSigners()?.signers ?? [],
      publisherConfig,
      blockSource,
      oxideChain: new OxideChain({ blockSource, worldState, messageSource }),
      txSource,
      pendingTxSource,
      provingJobs,
      prover,
      privateRpcIdentity,
      telemetry,
      dateProvider,
      log,
      baseFees,
      guarded,
      openTxStore,
      metrics: new L1TxMetrics(nodeTelemetry.getMeter('L1TxUtils'), 'relayer', log.createChild('l1-tx-metrics')),
      funder: deps.funder,
      sentTransactions: deps.sentTransactions,
    },
  );
  if (accounting) {
    new AccountingMetrics(telemetry, () => accounting.getSnapshot());
  }
  if (settings.accounting?.hasOtherProvers) {
    log.warn(
      'The relayer earns the tips of a prover of another node, and cannot know what its proofs cost. Its metrics never ' +
        'say that its accounting is complete',
      { proverIds },
    );
  }

  new RelayerInfoMetrics(
    telemetry,
    { mode: settings.mode, rollupVersion: node.rollupVersion, maxSettlementGasPrice: maxGasPrice },
    () => ({ head: settlementWorker.getHead(), lowBaseFee: baseFees.getRecent() }),
    dateProvider,
  );
  log.info(`The metrics of the relayer have the name ${id}`, { id });

  const verifyDeployment = async () => {
    const deployment = await verifyRelayVault(l1Client, vault, node, log);
    if (settings.exitShare !== undefined) {
      const executor = await (await getL1State()).getExecutor(DEFAULT_EXECUTION_AUTHORITY_ID);
      await verifyGuardedProofs(
        l1Client,
        { ...contracts, forwarder, executor: executor && EthAddress.fromString(executor) },
        keyStoreManager.createProverSigners()?.signers.map(({ address }) => address) ?? [],
      );
    }
    await keyStoreManager.validateRelayerSigners();
    // Before that, the last final block that the node knows can be much older than the one on L1.
    await waitForInitialSync();
    return deployment;
  };

  const checkKeyStore = (reloaded: KeystoreManager) => {
    const { payee } = resolveRelayerAccounts(config, reloaded);
    checkPayeeIsNotVault(config, payee, vault.address);
    if (!payee.equals(settings.payee)) {
      throw new RelayerConfigError('The relayer payee changed. Restart the node to apply this change.');
    }
  };

  describeRelayerSettings(settings, vault).forEach(({ message, context }) => log.info(message, context));

  return new RelayerService({
    settings,
    vault,
    checkKeyStore,
    verifyDeployment,
    components,
    stores: stores.move(),
    collector: settlementWorker,
    execution: worker,
    exitPlanner,
    proofSpendLimit: inFlight,
    telemetry,
    dateProvider,
    log,
  });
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
