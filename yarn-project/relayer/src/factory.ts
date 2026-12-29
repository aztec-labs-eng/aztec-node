import { BaseFeeHistory } from '@aztec-labs/ethereum/base-fee-history';
import {
  type IL1TxStore,
  type L1TxUtilsConfig,
  defaultL1TxUtilsConfig,
  l1TxUtilsConfigMappings,
} from '@aztec-labs/ethereum/l1-tx-utils';
import type { PublisherFunder } from '@aztec-labs/ethereum/publisher-funder';
import type { ViemPublicClient } from '@aztec-labs/ethereum/types';
import { compactArray, getKeys, pick } from '@aztec-labs/foundation/collection';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type Logger, createLogger } from '@aztec-labs/foundation/log';
import { DateProvider } from '@aztec-labs/foundation/timer';
import type { KeystoreManager } from '@aztec-labs/node-keystore';
import { createL1AttemptStore, createRelayerL1TxStore } from '@aztec-labs/node-lib/factories';
import { L1TxMetrics } from '@aztec-labs/node-lib/metrics';
import { computeProofForwarderAddress, computeSubmissionGuardAddress } from '@aztec-labs/relay-deployment';
import type { L2BlockSource } from '@aztec-labs/stdlib/block';
import type {
  DiscretionaryProofSource,
  EpochProvingJobSource,
  RelayerVault,
} from '@aztec-labs/stdlib/interfaces/server';
import type { DataStoreConfig } from '@aztec-labs/stdlib/kv-store';
import {
  Attributes,
  type TelemetryClient,
  TelemetryClientWithAttributes,
  getTelemetryClient,
} from '@aztec-labs/telemetry-client';

import { AccountClaims } from './account-claims.js';
import { AccountingTracker, openAccountingDatabase } from './accounting-tracker.js';
import { createArgsLookups } from './args-lookups.js';
import { RelayCallAssembler } from './call-assembler.js';
import { CallScreener } from './call-screener.js';
import { RelayCallSimulator } from './call-simulator.js';
import { CallTracer } from './call-tracer.js';
import type { RelayerAccountSourceConfig, RelayerAccountsConfig, RelayerProverConfig } from './config.js';
import { type NodeDeployment, verifyGuardedProofs, verifyRelayVault } from './deployment.js';
import { EarlyLookups } from './early-lookups.js';
import { ExecutionFollower, getAccountUsage } from './execution-follower.js';
import { ExitMeasurement } from './exit-measurement.js';
import { RelayExitPlanner } from './exit-planner.js';
import { openInFlightLedger } from './in-flight-ledger.js';
import { InFlightTracker } from './in-flight-tracker.js';
import { L1RelaySender } from './l1-relay-sender.js';
import { CanonicalL1State, L1BlockView } from './l1-state.js';
import { DEFAULT_EXECUTION_AUTHORITY_ID } from './latency-tips.js';
import { MessageWitnessFinder } from './message-witnesses.js';
import {
  AccountingMetrics,
  InFlightMetrics,
  PartialProofMetrics,
  ProofExitMetrics,
  ProofLatencyMetrics,
  RelaySenderMetrics,
  RelayerInfoMetrics,
  SettlementMetrics,
} from './metrics.js';
import { OxideChain, type OxideChainDeps, type RelayerWorldState } from './oxide-chain.js';
import { PartialProofs } from './partial-proofs.js';
import { PayeeScreener } from './payee-screener.js';
import { PendingRequests, type PendingTxSource, createWorthCheck } from './pending-requests.js';
import type { PrivateRpcIdentity } from './private-rpc-identity.js';
import { ProjectedWitnessFinder } from './projected-witnesses.js';
import { ProofExits } from './proof-exits.js';
import { ProofLatency } from './proof-latency.js';
import { ProofPricer } from './proof-pricer.js';
import { ProvableCheckpoints } from './provable-checkpoints.js';
import { RelayPublisherPool } from './publisher-pool.js';
import { MempoolTransport, createRelayTransport } from './relay-transport.js';
import { RelayWorker } from './relay-worker.js';
import { computeRelayerId } from './relayer-identity.js';
import { type RelayerComponent, RelayerService } from './relayer-service.js';
import { RequestReservations } from './request-reservations.js';
import { getRelayRequestLimits, openRelayRequestDatabase } from './request-store.js';
import { type FullTxSource, RelayRequestTracker } from './request-tracker.js';
import type { RelayScreeningConfig } from './screening-config.js';
import { ScreeningService } from './screening-service.js';
import { SentTransactions } from './sent-transactions.js';
import {
  type ExecutionSettings,
  type RelayerSettings,
  checkPayeeIsNotVault,
  resolveRelayerAccounts,
} from './settings.js';
import { SettlementTracker } from './settlement-tracker.js';
import { SettlementWorker } from './settlement-worker.js';
import { describeRelayerSettings } from './start-log.js';
import { VaultSender } from './vault-sender.js';
import { WaitingExits } from './waiting-exits.js';

/**
 * How many times the screening service can be asked about all the addresses of a relay request. Its answers last for some
 * minutes and the tries of a request that is not executed are more and more apart, so few need that many.
 */
const ANSWERS_PER_SCREENED_ADDRESS = 16;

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
  const maxInFlightWei = settings.execution?.maxInFlightWei;
  const { proverIds, maxGasPrice } = settings.settlement;
  const id = settings.id ?? computeRelayerId(node, { vault: vault.address, payee: settings.payee, proverIds });
  const telemetry = new TelemetryClientWithAttributes(nodeTelemetry, { [Attributes.RELAYER_ID]: id });
  const sentTransactions =
    settings.accounting &&
    (deps.sentTransactions ?? new SentTransactions(settings.accounting.accounts, log.createChild('sent-transactions')));

  await using stores = new AsyncDisposableStack();
  const attemptStore = await createL1AttemptStore(config, log.getBindings());
  stores.defer(() => attemptStore.close());
  const ledgerOptions = {
    limit: maxInFlightWei,
    l1ChainId: node.l1ChainId,
    now: dateProvider.now(),
    // Also if exits cannot pay for proofs now, since those of an earlier run can still be mined.
    getGuardedSpend: prover && (() => prover.getGuardedSpend()),
  };
  const ledger = await openInFlightLedger(config, ledgerOptions, log.getBindings());
  stores.defer(() => ledger.close());
  const database = await openRelayRequestDatabase(config, log.getBindings());
  stores.defer(() => database.close());

  const senderMetrics = new RelaySenderMetrics(telemetry, () => getAccountUsage(publisherPool));
  const publisherPool: RelayPublisherPool = new RelayPublisherPool({
    client: l1Client,
    signers: keyStoreManager.createRelayerSigners()?.signers ?? [],
    payee: settings.payee,
    config: publisherConfig,
    attemptStore: sentTransactions?.observe(attemptStore, vault.address) ?? attemptStore,
    openTxStore,
    metrics: new L1TxMetrics(nodeTelemetry.getMeter('L1TxUtils'), 'relayer', log.createChild('l1-tx-metrics')),
    balanceMetrics: senderMetrics,
    funder: deps.funder,
    dateProvider,
    log: log.createChild('publisher-pool'),
  });
  const requestTracker = new RelayRequestTracker({
    blockSource,
    txSource,
    database,
    limits: getRelayRequestLimits(config),
    payee: settings.payee,
    proverIds,
    onChange: changes => {
      worker?.onRequestsChanged(changes);
      settlementWorker.onRequestsChanged(changes);
      partialProofs?.onRequestsChanged(changes);
    },
    telemetry,
    dateProvider,
    log: log.createChild('request-tracker'),
  });
  const accounting =
    settings.accounting &&
    sentTransactions &&
    new AccountingTracker({
      client: l1Client,
      vault: vault.address,
      rollup: node.rollupAddress,
      ...settings.accounting,
      payee: settings.payee,
      proverIds,
      tracker: requestTracker,
      sent: sentTransactions,
      openDatabase: () => openAccountingDatabase(config, log.getBindings()),
      dateProvider,
      log: log.createChild('accounting'),
    });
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

  const contracts = { vault: vault.address, rollup: node.rollupAddress, outbox: node.outboxAddress };
  const getL1State = () => CanonicalL1State.latest(l1Client, contracts, publisherConfig.ethereumSlotDuration);
  const getFinalL1State = () => CanonicalL1State.finalized(l1Client, contracts, publisherConfig.ethereumSlotDuration);
  const checkpoints = new ProvableCheckpoints(blockSource, settings.provesNextCheckpoint ?? false);
  const reservations = new RequestReservations(requestTracker, publisherPool);
  const claims = new AccountClaims();
  if (settings.execution?.policy.usesMempool && !pendingTxSource) {
    throw new Error('The relayer needs the mempool of the node to execute requests from it');
  }
  const inFlight: InFlightTracker = new InFlightTracker({
    ledger,
    limit: maxInFlightWei,
    reservations,
    pool: publisherPool,
    tracker: requestTracker,
    witnessFinder: new MessageWitnessFinder(blockSource),
    blockSource,
    getL1View: block => new L1BlockView(l1Client, contracts.outbox, block),
    getFinalL1View: () => L1BlockView.finalized(l1Client, contracts.outbox),
    isSigning: (id): boolean => execution?.sender.isSigning(id) ?? false,
    onUnpayable: executions => accounting?.addUnpaid(executions),
    metrics: new InFlightMetrics(telemetry, () => inFlight.getStatus()),
    dateProvider,
    log: log.createChild('in-flight-tracker'),
  });
  const follower = new ExecutionFollower({
    pool: publisherPool,
    reservations,
    tracker: requestTracker,
    inFlight,
    getL1State,
    metrics: senderMetrics,
    latency:
      provingJobs &&
      new ProofLatency({
        l1Client,
        rollup: node.rollupAddress,
        blockSource,
        metrics: new ProofLatencyMetrics(telemetry),
        log: log.createChild('proof-latency'),
      }),
    dateProvider,
    log: log.createChild('execution-follower'),
  });
  const screening =
    settings.screening && createScreening(settings.screening, { dateProvider, log: log.createChild('screening') });
  if (settings.execution?.sender.route.type === 'protect' && !privateRpcIdentity) {
    throw new Error('The relayer needs the identity of the node for its private endpoint');
  }
  const forwarder = config.relayProofForwarderAddress ?? computeProofForwarderAddress(vault.address);
  const createWorker = ({
    policy,
    worker: workerConfig,
    sender: senderConfig,
    lookups: lookupConfig,
    proofBundles,
  }: ExecutionSettings) => {
    const hasProofBundles = proofBundles !== undefined;
    const earlySource = lookupConfig.appServers || lookupConfig.oxide || hasProofBundles ? provingJobs : undefined;
    // Has the only client for the servers of apps, since its limits are for all the requests to them together.
    const lookups = createArgsLookups(lookupConfig, {
      policy,
      tracker: requestTracker,
      chain: new OxideChain({ blockSource, worldState, messageSource }),
      outbox: node.outboxAddress,
      getL1State,
      hasEarlyLookups: earlySource !== undefined,
      telemetry,
      dateProvider,
      log: log.createChild('outbound'),
    });
    const assembler = new RelayCallAssembler(blockSource, settings.payee, node);
    const pending: PendingRequests | undefined =
      policy.usesMempool && pendingTxSource
        ? new PendingRequests({
            txSource: pendingTxSource,
            blockSource,
            executionAuthorityIds: workerConfig.executionAuthorityIds,
            policy,
            canExecuteNew: () => inFlight.hasRoom() && !requestTracker.requests.isFull,
            isWorthIt: createWorthCheck(getL1State, payment => sender.checkPayment(payment), dateProvider),
            dateProvider,
            log: log.createChild('pending-requests'),
          })
        : undefined;
    const sender: L1RelaySender = new L1RelaySender({
      pool: publisherPool,
      claims,
      tracker: requestTracker,
      policy,
      spendLimit: inFlight,
      pending,
      checkpoints: blockSource,
      transport: createRelayTransport(senderConfig.route, {
        client: l1Client,
        getIdentity: privateRpcIdentity && (() => privateRpcIdentity.getAccount()),
        slotDurationS: publisherConfig.ethereumSlotDuration,
        dateProvider,
      }),
      privateWindow:
        senderConfig.route.type === 'public'
          ? undefined
          : {
              maxBlocks: senderConfig.route.type === 'protect' ? senderConfig.route.maxBlocks : 1,
              slotDurationS: publisherConfig.ethereumSlotDuration,
            },
      minProfitWei: senderConfig.minProfitWei,
      maxSettlementGasPrice: maxGasPrice,
      baseFees,
      metrics: senderMetrics,
      dateProvider,
      log: log.createChild('sender'),
    });
    const simulator = new RelayCallSimulator(screening?.calls);
    const worker = new RelayWorker({
      tracker: requestTracker,
      reservations,
      policy,
      assembler,
      lookups,
      simulator,
      pending,
      sender,
      blockSource,
      getL1State,
      config: workerConfig,
      telemetry,
      dateProvider,
      log: log.createChild('worker'),
    });
    const witnessFinder = new ProjectedWitnessFinder(blockSource, new MessageWitnessFinder(blockSource), checkpoints);
    const earlyLookups =
      earlySource &&
      new EarlyLookups({
        tracker: requestTracker,
        provingJobs: earlySource,
        worker,
        assembler,
        witnessFinder,
        lookups,
        sender,
        blockSource,
        hasProofBundles,
        isRefused: target => screening?.calls.isRefused(target) ?? false,
        getL1State,
        dateProvider,
        log: log.createChild('early-lookups'),
      });
    const exitPlanner =
      proofBundles &&
      new RelayExitPlanner({
        tracker: requestTracker,
        reservations,
        worker,
        assembler,
        witnessFinder,
        lookups,
        startLookups: earlyLookups && (() => earlyLookups.sync()),
        simulator,
        inFlight,
        sender,
        blockSource,
        getL1State,
        guarded:
          settings.exitShare === undefined
            ? undefined
            : {
                guard: computeSubmissionGuardAddress(forwarder),
                forwarder,
                payee: settings.payee,
                getTerms: async (proof, state) => await partialProofs?.getGuardedTerms(proof, state),
              },
        maxSimulationGas: proofBundles.maxSimulationGas,
        dateProvider,
        telemetry,
        log: log.createChild('exit-planner'),
      });
    return { sender, pending, worker, earlyLookups, exitPlanner };
  };
  const execution = settings.execution && createWorker(settings.execution);
  const worker: RelayWorker | undefined = execution?.worker;

  const vaultSender = new VaultSender({
    pool: publisherPool,
    claims,
    accounts: settings.publishers,
    transport: new MempoolTransport(l1Client),
    vault: vault.address,
    executions: worker,
    log: log.createChild('vault-sender'),
  });
  const settlements = new SettlementTracker({
    tracker: requestTracker,
    reservations,
    witnessFinder: new MessageWitnessFinder(blockSource),
    blockSource,
    inFlight,
    vault: vault.address,
    dateProvider,
    log: log.createChild('settlement-tracker'),
  });
  const settlementWorker: SettlementWorker = new SettlementWorker({
    tracker: requestTracker,
    settlements,
    sender: vaultSender,
    baseFees,
    payeeScreener: screening?.payees,
    pool: publisherPool,
    getL1State,
    getFinalL1State,
    vault: vault.address,
    config: settings.settlement,
    metrics: new SettlementMetrics(telemetry, () => settlementWorker.getOwed()),
    dateProvider,
    log: log.createChild('settlement-worker'),
  });

  const exitMeasurement =
    settings.measuresExits && settings.partialProofs && worker && prover
      ? new ExitMeasurement({
          tracker: requestTracker,
          worker,
          reservations,
          inFlight,
          prover,
          pool: publisherPool,
          baseFees,
          maxSettlementGasPrice: maxGasPrice,
          isOurs: settlements.isOurs,
          blockSource,
          config: settings.partialProofs,
          metrics: new ProofExitMetrics(telemetry),
          log: log.createChild('exit-measurement'),
        })
      : undefined;
  const proofExits =
    settings.exitShare !== undefined && settings.execution && settings.partialProofs && worker
      ? new ProofExits({
          waiting: new WaitingExits({ tracker: requestTracker, worker, reservations, inFlight }),
          pool: publisherPool,
          baseFees,
          blockSource,
          proverId: settings.partialProofs.proverId,
          minProfitWei: settings.partialProofs.minProfitWei,
          minExitProfitWei: settings.execution.sender.minProfitWei,
          maxSettlementGasPrice: maxGasPrice,
          provingTimeS: settings.partialProofs.provingTimeS,
          accountCount: settings.publishers.length,
          share: settings.exitShare,
        })
      : undefined;
  const partialProofs: PartialProofs | undefined =
    settings.partialProofs && provingJobs && prover
      ? new PartialProofs({
          tracker: requestTracker,
          executionAuthorityIds: settings.executionAuthorityIds,
          provingJobs,
          prover,
          pricer: new ProofPricer({
            proverId: settings.partialProofs.proverId,
            isOurs: settlements.isOurs,
            maxGasPrice,
            pool: publisherPool,
            baseFees,
          }),
          blockSource,
          checkpoints,
          getL1State,
          config: settings.partialProofs,
          metrics: new PartialProofMetrics(telemetry),
          exits: proofExits,
          observer: exitMeasurement,
          dateProvider,
          log: log.createChild('partial-proofs'),
        })
      : undefined;

  new RelayerInfoMetrics(
    telemetry,
    { mode: settings.mode, rollupVersion: node.rollupVersion, maxSettlementGasPrice: maxGasPrice },
    () => ({ head: settlementWorker.getHead(), lowBaseFee: baseFees.getRecent() }),
    dateProvider,
  );
  log.info(`The metrics of the relayer have the name ${id}`, { id });

  // Stopped in reverse, so that each one stops before what it uses.
  const components: RelayerComponent[] = [
    ...(sentTransactions && !deps.sentTransactions ? [toComponent(sentTransactions)] : []),
    requestTracker,
    publisherPool,
    ...compactArray([privateRpcIdentity]),
    // After the journal has said which transactions there are.
    ...compactArray([accounting]),
    inFlight,
    follower,
    ...compactArray([execution?.pending, execution?.worker, execution?.earlyLookups, execution?.exitPlanner]),
    settlementWorker,
    ...compactArray([exitMeasurement, partialProofs]),
  ];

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
  };

  describeRelayerSettings(settings, vault).forEach(({ message, context }) => log.info(message, context));

  return new RelayerService({
    settings,
    vault,
    checkKeyStore,
    verifyDeployment,
    components,
    stores: stores.move(),
    publishedProofCounter: requestTracker,
    collector: settlementWorker,
    exitPlanner: execution?.exitPlanner,
    telemetry,
    dateProvider,
    log,
  });
}

/** Returns the transactions as a part of the relayer that starts with nothing to do, for one without other roles. */
function toComponent(sentTransactions: SentTransactions): RelayerComponent {
  return { name: 'sent-transactions', start: () => Promise.resolve(), stop: () => sentTransactions.stop() };
}

/** Creates what screens the executions and the settlements, with the list and the service that the operator chose. */
export function createScreening(
  { maxAddresses, denylist, service: serviceConfig, tracer }: RelayScreeningConfig,
  { dateProvider, log }: { dateProvider: DateProvider; log: Logger },
): { calls: CallScreener; payees: PayeeScreener } {
  const maxAnswersPerRequest = ANSWERS_PER_SCREENED_ADDRESS * maxAddresses;
  const service = serviceConfig && new ScreeningService(serviceConfig, dateProvider, { maxAnswersPerRequest });
  return {
    calls: new CallScreener({ maxAddresses, denylist, service, tracer: tracer && new CallTracer(tracer) }),
    payees: new PayeeScreener({ denylist, service, dateProvider, log }),
  };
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
