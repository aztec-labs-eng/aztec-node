import type { BaseFeeHistory } from '@aztec-labs/ethereum/base-fee-history';
import type { IL1AttemptStore } from '@aztec-labs/ethereum/l1-attempts';
import { compactArray } from '@aztec-labs/foundation/collection';
import type { Logger } from '@aztec-labs/foundation/log';
import type { DateProvider } from '@aztec-labs/foundation/timer';
import { createL1AttemptStore, createRelayerL1TxStore } from '@aztec-labs/node-lib/factories';
import type { ChainDataSource } from '@aztec-labs/oxide-relay';
import type { L2BlockSource } from '@aztec-labs/stdlib/block';
import type { DataStoreConfig } from '@aztec-labs/stdlib/kv-store';
import type { TelemetryClient } from '@aztec-labs/telemetry-client';

import { AccountClaims } from './account-claims.js';
import { AccountingTracker, openAccountingDatabase } from './accounting-tracker.js';
import { createArgsLookups } from './args-lookups.js';
import { RelayCallAssembler } from './call-assembler.js';
import { CallScreener } from './call-screener.js';
import { type RelayCallScreener, RelayCallSimulator } from './call-simulator.js';
import { CallTracer } from './call-tracer.js';
import type { NodeDeployment } from './deployment.js';
import { EarlyLookups } from './early-lookups.js';
import { ExecutionFollower, getAccountUsage } from './execution-follower.js';
import type { ExecutionPolicy } from './execution-policy.js';
import { ExitMeasurement } from './exit-measurement.js';
import { type GuardedProofDeps, RelayExitPlanner } from './exit-planner.js';
import type { RelayerDeps } from './factory.js';
import { openInFlightLedger } from './in-flight-ledger.js';
import { InFlightTracker } from './in-flight-tracker.js';
import { L1RelaySender } from './l1-relay-sender.js';
import { CanonicalL1State, L1BlockView, type RelayL1Contracts } from './l1-state.js';
import type { InclusionSource } from './lookup-inputs.js';
import { type MessageSource, MessageWitnessFinder } from './message-witnesses.js';
import {
  InFlightMetrics,
  PartialProofMetrics,
  ProofExitMetrics,
  ProofLatencyMetrics,
  RelaySenderMetrics,
  SettlementMetrics,
} from './metrics.js';
import { PartialProofs } from './partial-proofs.js';
import { PayeeScreener } from './payee-screener.js';
import { PendingRequests, createWorthCheck } from './pending-requests.js';
import { ProjectedWitnessFinder, type ProjectionSource } from './projected-witnesses.js';
import { ProofExits } from './proof-exits.js';
import { ProofLatency } from './proof-latency.js';
import { ProofPricer } from './proof-pricer.js';
import { type CheckpointSource, ProvableCheckpoints } from './provable-checkpoints.js';
import type { OpenConnection } from './public-connection.js';
import { RelayPublisherPool, type RelayPublisherPoolDeps } from './publisher-pool.js';
import { MempoolTransport, createRelayTransport } from './relay-transport.js';
import { RelayWorker } from './relay-worker.js';
import type { RelayerComponent } from './relayer-service.js';
import { RequestReservations } from './request-reservations.js';
import { getRelayRequestLimits, openRelayRequestDatabase } from './request-store.js';
import { RelayRequestTracker, type RelayRequestTrackerDeps } from './request-tracker.js';
import type { RelayScreeningConfig } from './screening-config.js';
import { ScreeningService } from './screening-service.js';
import { SentTransactions } from './sent-transactions.js';
import type { ExecutionSettings, RelayerSettings } from './settings.js';
import { SettlementTracker } from './settlement-tracker.js';
import { SettlementWorker } from './settlement-worker.js';
import { VaultSender } from './vault-sender.js';
import { WaitingExits } from './waiting-exits.js';

/** Opens the publisher journal and constructs the pool that owns the relayer's L1 accounts. */
export async function openRelayPublisherPool(
  config: DataStoreConfig,
  stores: AsyncDisposableStack,
  publisher: Omit<RelayPublisherPoolDeps, 'attemptStore' | 'balanceMetrics' | 'openTxStore'> & {
    telemetry: TelemetryClient;
    openTxStore?: RelayPublisherPoolDeps['openTxStore'];
    wrapAttemptStore?: (store: IL1AttemptStore) => IL1AttemptStore;
  },
) {
  const { telemetry, openTxStore, wrapAttemptStore, ...deps } = publisher;
  const attemptStore = await createL1AttemptStore(config, deps.log.getBindings());
  stores.defer(() => attemptStore.close());
  const senderMetrics = new RelaySenderMetrics(telemetry, () => getAccountUsage(pool));
  const pool: RelayPublisherPool = new RelayPublisherPool({
    ...deps,
    attemptStore: wrapAttemptStore?.(attemptStore) ?? attemptStore,
    openTxStore: openTxStore ?? (() => createRelayerL1TxStore(config, deps.log)),
    balanceMetrics: senderMetrics,
  });
  return { pool, senderMetrics };
}

type RelayChain = MessageSource &
  InclusionSource &
  CheckpointSource &
  ProjectionSource &
  Pick<L2BlockSource, 'getCheckpointData' | 'getProposedCheckpointData'>;
type AssemblyExecution = Omit<ExecutionSettings, 'proofBundles'> & {
  proofBundles?: { maxSimulationGas: bigint; prepareEarly?: boolean };
};
type AssemblySettings = Omit<RelayerSettings, 'id' | 'mode' | 'inactive' | 'execution'> & {
  execution?: AssemblyExecution;
};
type AssemblyDeps = Pick<
  RelayerDeps,
  | 'l1Client'
  | 'blockSource'
  | 'txSource'
  | 'pendingTxSource'
  | 'provingJobs'
  | 'prover'
  | 'sentTransactions'
  | 'privateRpcIdentity'
  | 'funder'
  | 'openTxStore'
> & {
  dateProvider: DateProvider;
  log: Logger;
  telemetry: TelemetryClient;
  baseFees: Pick<BaseFeeHistory, 'getLowBaseFee' | 'peekLowBaseFee'>;
  signers: RelayPublisherPoolDeps['signers'];
  publisherConfig: RelayPublisherPoolDeps['config'];
  metrics?: RelayPublisherPoolDeps['metrics'];
  oxideChain: ChainDataSource;
  guarded?: Pick<GuardedProofDeps, 'guard' | 'forwarder'>;
  chain?: RelayChain;
  connect?: OpenConnection;
  requestLimits?: RelayRequestTrackerDeps['limits'];
  pollIntervalMs?: number;
  signTimeoutMs?: number;
  senderPolicy?: ExecutionPolicy;
  callScreener?: RelayCallScreener;
  exitTelemetry?: TelemetryClient;
  minExitProfitWei?: bigint;
};

/** Puts together the components of the relayer without starting them. */
export async function assembleRelayer(
  config: DataStoreConfig,
  stores: AsyncDisposableStack,
  settings: AssemblySettings,
  node: Pick<NodeDeployment, 'l1ChainId' | 'rollupVersion' | 'rollupAddress'>,
  contracts: RelayL1Contracts,
  deps: AssemblyDeps,
) {
  const {
    l1Client,
    blockSource,
    chain = blockSource,
    txSource,
    pendingTxSource,
    provingJobs,
    prover,
    privateRpcIdentity,
    telemetry,
    dateProvider,
    log,
    baseFees,
    publisherConfig,
    pollIntervalMs,
    signTimeoutMs,
  } = deps;
  const { vault } = contracts;
  const { maxInFlightWei } = settings;
  const { proverIds, maxGasPrice } = settings.settlement;
  const sentTransactions =
    settings.accounting &&
    (deps.sentTransactions ?? new SentTransactions(settings.accounting.accounts, log.createChild('sent-transactions')));

  const ledgerOptions = { limit: maxInFlightWei, l1ChainId: node.l1ChainId };
  const ledger = await openInFlightLedger(config, ledgerOptions, log.getBindings());
  stores.defer(() => ledger.close());
  const database = await openRelayRequestDatabase(config, log.getBindings());
  stores.defer(() => database.close());

  const { pool: publisherPool, senderMetrics } = await openRelayPublisherPool(config, stores, {
    client: l1Client,
    signers: deps.signers,
    payee: settings.payee,
    config: publisherConfig,
    priorityFee: settings.execution?.sender.priorityFee,
    wrapAttemptStore: sentTransactions && (store => sentTransactions.observe(store, vault)),
    openTxStore: deps.openTxStore,
    metrics: deps.metrics,
    telemetry,
    funder: deps.funder,
    dateProvider,
    log: log.createChild('publisher-pool'),
  });
  const requestTracker = new RelayRequestTracker({
    blockSource,
    txSource,
    database,
    limits: deps.requestLimits ?? getRelayRequestLimits(config),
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
    pollIntervalMs,
  });
  const accounting =
    settings.accounting &&
    sentTransactions &&
    new AccountingTracker({
      client: l1Client,
      vault,
      rollup: node.rollupAddress,
      ...settings.accounting,
      payee: settings.payee,
      proverIds,
      tracker: requestTracker,
      sent: sentTransactions,
      openDatabase: () => openAccountingDatabase(config, log.getBindings()),
      dateProvider,
      log: log.createChild('accounting'),
      pollIntervalMs,
    });
  const getL1State = () => CanonicalL1State.latest(l1Client, contracts, publisherConfig.ethereumSlotDuration);
  const getFinalL1State = () => CanonicalL1State.finalized(l1Client, contracts, publisherConfig.ethereumSlotDuration);
  const checkpoints = new ProvableCheckpoints(chain, settings.provesNextCheckpoint ?? false);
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
    witnessFinder: new MessageWitnessFinder(chain),
    blockSource,
    getL1View: block => new L1BlockView(l1Client, contracts.outbox, block),
    getLatestL1View: () => L1BlockView.latest(l1Client, contracts.outbox),
    getFinalL1View: () => L1BlockView.finalized(l1Client, contracts.outbox),
    isSigning: (id): boolean => execution?.sender.isSigning(id) ?? false,
    onUnpayable: executions => accounting?.addUnpaid(executions),
    metrics: new InFlightMetrics(telemetry, () => inFlight.getStatus()),
    dateProvider,
    log: log.createChild('in-flight-tracker'),
    pollIntervalMs,
  });
  const paymentWitnessFinder = new MessageWitnessFinder(chain);
  const follower = new ExecutionFollower({
    pool: publisherPool,
    reservations,
    tracker: requestTracker,
    inFlight,
    getL1State,
    witnessFinder: paymentWitnessFinder,
    blockSource: chain,
    metrics: senderMetrics,
    latency:
      provingJobs &&
      new ProofLatency({
        l1Client,
        rollup: node.rollupAddress,
        blockSource: chain,
        metrics: new ProofLatencyMetrics(telemetry),
        log: log.createChild('proof-latency'),
      }),
    dateProvider,
    log: log.createChild('execution-follower'),
    pollIntervalMs,
  });
  const screening =
    settings.screening && createScreening(settings.screening, { dateProvider, log: log.createChild('screening') });
  const createWorker = ({
    policy,
    worker: workerConfig,
    sender: senderConfig,
    lookups: lookupConfig,
    proofBundles,
  }: AssemblyExecution) => {
    const hasProofBundles = proofBundles !== undefined;
    const earlySource = lookupConfig.appServers || lookupConfig.oxide || hasProofBundles ? provingJobs : undefined;
    // Has the only client for the servers of apps, since its limits are for all the requests to them together.
    const lookups = createArgsLookups(lookupConfig, {
      policy,
      tracker: requestTracker,
      chain: deps.oxideChain,
      connect: deps.connect,
      outbox: contracts.outbox,
      getL1State,
      hasEarlyLookups: earlySource !== undefined,
      telemetry,
      dateProvider,
      log: log.createChild('outbound'),
    });
    const assembler = new RelayCallAssembler(chain, settings.payee, node, {
      atomicExecutionEnabled: workerConfig.atomicExecutionEnabled,
    });
    const pending: PendingRequests | undefined = pendingTxSource
      ? new PendingRequests({
          txSource: pendingTxSource,
          blockSource,
          executionAuthorityIds: workerConfig.executionAuthorityIds,
          policy,
          canExecuteNew: () => inFlight.hasRoom() && !requestTracker.requests.isFull,
          isWorthIt: createWorthCheck(getL1State, payment => sender.checkPayment(payment), dateProvider),
          dateProvider,
          log: log.createChild('pending-requests'),
          pollIntervalMs,
        })
      : undefined;
    const sender: L1RelaySender = new L1RelaySender({
      pool: publisherPool,
      claims,
      tracker: requestTracker,
      policy: deps.senderPolicy ?? policy,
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
      signTimeoutMs,
    });
    const simulator = new RelayCallSimulator(deps.callScreener ?? screening?.calls);
    const worker = new RelayWorker({
      tracker: requestTracker,
      reservations,
      policy,
      assembler,
      witnessFinder: paymentWitnessFinder,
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
      pollIntervalMs,
    });
    const witnessFinder = new ProjectedWitnessFinder(chain, new MessageWitnessFinder(chain), checkpoints);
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
        blockSource: chain,
        hasProofBundles: proofBundles?.prepareEarly ?? hasProofBundles,
        isRefused: target => screening?.calls.isRefused(target) ?? false,
        getL1State,
        dateProvider,
        log: log.createChild('early-lookups'),
        pollIntervalMs,
      });
    const exitPlanner =
      proofBundles &&
      new RelayExitPlanner({
        tracker: requestTracker,
        reservations,
        worker,
        pool: publisherPool,
        assembler,
        witnessFinder,
        lookups,
        startLookups: earlyLookups && (() => earlyLookups.sync()),
        simulator,
        inFlight,
        sender,
        blockSource: chain,
        getL1State,
        guarded: deps.guarded && {
          ...deps.guarded,
          payee: settings.payee,
          getTerms: async (proof, state) => await partialProofs?.getGuardedTerms(proof, state),
        },
        maxSimulationGas: proofBundles.maxSimulationGas,
        dateProvider,
        telemetry,
        log: log.createChild('exit-planner'),
        signTimeoutMs,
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
    vault,
    executions: worker,
    log: log.createChild('vault-sender'),
  });
  const settlements = new SettlementTracker({
    tracker: requestTracker,
    reservations,
    witnessFinder: new MessageWitnessFinder(chain),
    blockSource: chain,
    inFlight,
    vault,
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
    vault,
    config: settings.settlement,
    metrics: new SettlementMetrics(telemetry, () => settlementWorker.getOwed()),
    dateProvider,
    log: log.createChild('settlement-worker'),
    pollIntervalMs,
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
          witnessFinder: paymentWitnessFinder,
          blockSource,
          config: settings.partialProofs,
          metrics: new ProofExitMetrics(deps.exitTelemetry ?? telemetry),
          log: log.createChild('exit-measurement'),
        })
      : undefined;
  const proofExits =
    settings.exitShare !== undefined && settings.execution && settings.partialProofs && worker
      ? new ProofExits({
          waiting: new WaitingExits({ tracker: requestTracker, worker, reservations, inFlight }),
          pool: publisherPool,
          baseFees,
          proverId: settings.partialProofs.proverId,
          minProfitWei: settings.partialProofs.minProfitWei,
          minExitProfitWei: deps.minExitProfitWei ?? settings.execution.sender.minProfitWei,
          maxSettlementGasPrice: maxGasPrice,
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
          blockSource: chain,
          checkpoints,
          getL1State,
          config: settings.partialProofs,
          metrics: new PartialProofMetrics(telemetry),
          exits: proofExits,
          observer: exitMeasurement,
          dateProvider,
          log: log.createChild('partial-proofs'),
          pollIntervalMs,
        })
      : undefined;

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

  return {
    tracker: requestTracker,
    pool: publisherPool,
    follower,
    inFlight,
    pending: execution?.pending,
    worker,
    earlyLookups: execution?.earlyLookups,
    exitPlanner: execution?.exitPlanner,
    settlementWorker,
    exitMeasurement,
    partialProofs,
    accounting,
    components,
    getL1State,
  };
}

/** Returns the transactions as a part of the relayer that starts with nothing to do, for one without other roles. */
function toComponent(sentTransactions: SentTransactions): RelayerComponent {
  return { name: 'sent-transactions', start: () => Promise.resolve(), stop: () => sentTransactions.stop() };
}

/**
 * How many times the screening service can be asked about all the addresses of a relay request. Its answers last for some
 * minutes and the tries of a request that is not executed are more and more apart, so few need that many.
 */
const ANSWERS_PER_SCREENED_ADDRESS = 16;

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
