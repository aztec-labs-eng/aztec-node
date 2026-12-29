import { getPublicClient } from '@aztec-labs/ethereum/client';
import type { EthSigner } from '@aztec-labs/ethereum/eth-signer';
import type { SignedBundleTransaction } from '@aztec-labs/ethereum/private-bundles';
import type { PublisherFunder } from '@aztec-labs/ethereum/publisher-funder';
import { type RecordingRpcServer, startRecordingRpcServer } from '@aztec-labs/ethereum/test';
import { compactArray } from '@aztec-labs/foundation/collection';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type Logger, createLogger } from '@aztec-labs/foundation/log';
import { retryFastUntil } from '@aztec-labs/foundation/retry';
import type { ManualDateProvider } from '@aztec-labs/foundation/timer';
import { RelayExecutorAbi, RelayVaultAbi } from '@aztec-labs/l1-contracts.js';
import { type EthPrivateKey, KeystoreManager } from '@aztec-labs/node-keystore';
import { createL1AttemptStore, createRelayerL1TxStore } from '@aztec-labs/node-lib/factories';
import { RelayPayloadType } from '@aztec-labs/relay-lib';
import type { L2BlockSource } from '@aztec-labs/stdlib/block';
import type { DiscretionaryProofSource, EpochProvingJobSource } from '@aztec-labs/stdlib/interfaces/server';
import type { Tx } from '@aztec-labs/stdlib/tx';
import { type TelemetryClient, getTelemetryClient } from '@aztec-labs/telemetry-client';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  type Hex,
  type TransactionSerializedEIP1559,
  decodeFunctionData,
  keccak256,
  parseGwei,
  parseTransaction,
  recoverTransactionAddress,
} from 'viem';
import { privateKeyToAddress } from 'viem/accounts';
import { z } from 'zod';

import { AccountClaims } from '../account-claims.js';
import { type AccountingSnapshot, AccountingTracker, openAccountingDatabase } from '../accounting-tracker.js';
import { createArgsLookups } from '../args-lookups.js';
import { RelayCallAssembler } from '../call-assembler.js';
import { type RelayCallScreener, RelayCallSimulator } from '../call-simulator.js';
import { EarlyLookups } from '../early-lookups.js';
import { ExecutionFollower, getAccountUsage } from '../execution-follower.js';
import { ExitMeasurement } from '../exit-measurement.js';
import { type GuardedProofDeps, RelayExitPlanner } from '../exit-planner.js';
import { createScreening } from '../factory.js';
import { openInFlightLedger } from '../in-flight-ledger.js';
import { InFlightTracker } from '../in-flight-tracker.js';
import { L1RelaySender } from '../l1-relay-sender.js';
import { CanonicalL1State, L1BlockView } from '../l1-state.js';
import { MessageWitnessFinder } from '../message-witnesses.js';
import {
  InFlightMetrics,
  PartialProofMetrics,
  ProofExitMetrics,
  ProofLatencyMetrics,
  RelaySenderMetrics,
  SettlementMetrics,
} from '../metrics.js';
import { DEFAULT_OXIDE_LOOKUP_CONFIG } from '../oxide-config.js';
import type { PartialProofsConfig } from '../partial-proofs-config.js';
import { PartialProofs } from '../partial-proofs.js';
import { PendingRequests, type PendingTxSource, createWorthCheck } from '../pending-requests.js';
import { ProjectedWitnessFinder } from '../projected-witnesses.js';
import { ProofExits, type ProofExitsDeps } from '../proof-exits.js';
import { ProofLatency } from '../proof-latency.js';
import { ProofPricer } from '../proof-pricer.js';
import { ProvableCheckpoints } from '../provable-checkpoints.js';
import type { OpenConnection } from '../public-connection.js';
import { RelayPublisherPool } from '../publisher-pool.js';
import { MempoolTransport, createRelayTransport } from '../relay-transport.js';
import { RelayWorker } from '../relay-worker.js';
import type { RelayerComponent } from '../relayer-service.js';
import { RequestReservations } from '../request-reservations.js';
import { type RelayRequestLimits, getRelayRequestLimits, openRelayRequestDatabase } from '../request-store.js';
import { RelayRequestTracker } from '../request-tracker.js';
import type { RelayScreeningConfig } from '../screening-config.js';
import { SentTransactions } from '../sent-transactions.js';
import type { RelaySettlementConfig } from '../settlement-config.js';
import { SettlementTracker } from '../settlement-tracker.js';
import { SettlementWorker } from '../settlement-worker.js';
import { VaultSender } from '../vault-sender.js';
import { WaitingExits } from '../waiting-exits.js';
import { type RelayTiming, resolveRelayWorkerConfig } from '../worker-config.js';
import { ANY_BASE_FEE } from './base_fees.js';
import type { TestL2Chain } from './l2_chain.js';
import type { TestOxideChain } from './oxide_deployment.js';
import { type TestRules, makeExecutionPolicy } from './policy.js';
import type { RelayL1 } from './relay_l1.js';

const SLOT_S = 12;
/** Longer than any test, so that the tests say when a relayer acts. Only its pool follows L1 by itself. */
const POLL_INTERVAL_MS = 24 * 3600 * 1000;
/** Each signature is saved to disk, which can take much longer on a busy machine than a relayer would wait. */
const SIGN_TIMEOUT_MS = 60_000;

/** The transactions in the first parameter of `eth_simulateV1`. */
const simulationSchema = z.object({
  blockStateCalls: z.array(z.object({ calls: z.array(z.object({ from: z.string(), gas: z.string() })) })),
});

/** What all the operators of a network see. */
export type TestNetworkView = {
  l1: RelayL1;
  dateProvider: ManualDateProvider;
  /** The L2 chain without its trees, which `chain` and `oxideChain` have. */
  blockSource: L2BlockSource;
  chain: TestL2Chain;
  oxideChain: TestOxideChain;
  /** The transactions that their nodes have not pruned. */
  txs: Map<string, Tx>;
  /** The transactions that no block has. */
  pendingTxSource: PendingTxSource;
  connect: OpenConnection;
};

export type TestOperatorOptions = {
  name: string;
  payee: EthAddress;
  accounts: EthPrivateKey[];
  settlement?: Partial<RelaySettlementConfig>;
  /** The jobs of the prover of its node, if it has one. */
  provingJobs?: EpochProvingJobSource;
  /** Proves part of an epoch if tips pay for it, with that prover. */
  partialProofs?: { prover: DiscretionaryProofSource; config: PartialProofsConfig };
  /** Lets exits pay for those proofs too, through some guard. */
  guarded?: Pick<GuardedProofDeps, 'guard' | 'forwarder'> & Pick<ProofExitsDeps, 'share'>;
  /** Where to record the exits that more of those proofs would make possible. They are not measured without it. */
  exitTelemetry?: TelemetryClient;
  /** Whether its prover can offer a proof in the same block as the proposal of its last checkpoint. */
  provesNextCheckpoint?: boolean;
  /** When it executes requests, unless its rules say something else. By default, once a block has them. */
  timing?: RelayTiming;
  /** Most that it can have in flight, in wei. By default, there is no limit. */
  maxInFlightWei?: bigint;
  /** Least that an execution has to earn. Nothing by default. */
  minProfitWei?: bigint;
  /** What its store of requests can hold. */
  requestLimits?: RelayRequestLimits;
  /** Which requests it executes. All of them by default. */
  rules?: TestRules;
  /** What its sender goes by, if not the same as the rest of it. */
  senderRules?: TestRules;
  /** The addresses that it does not call or pay. None by default. */
  screening?: RelayScreeningConfig;
  /** Most gas of a simulation with a proof and exits. As much as an L1 block has, by default. */
  maxSimulationGas?: bigint;
  /** Longest wait for the signatures of executions. By default, longer than any of them takes. */
  signTimeoutMs?: number;
  /** Whether its prover can send exits with a proof, which is the default. */
  hasProofBundles?: boolean;
  /** Decides which calls are safe to send, in place of `screening`. */
  screener?: RelayCallScreener;
  /** How often its pool looks at L1, which is all the time by default. */
  l1PollIntervalMs?: number;
  /** Tops up its accounts when it starts. The test starts and stops it. */
  funder?: PublisherFunder;
  /** Whether it executes requests, which is the default. Otherwise it only settles and collects. */
  isExecuting?: boolean;
  /** Gets its metrics. */
  telemetry?: TelemetryClient;
  log?: Logger;
};

/** A transaction that an operator sent. */
export type SentTransaction = { hash: Hex; from: Hex; nonce: number; maxFeePerGas: bigint; action: string; data: Hex };

type RunningRelayer = {
  tracker: RelayRequestTracker;
  pool: RelayPublisherPool;
  follower: ExecutionFollower;
  inFlight: InFlightTracker;
  pending: PendingRequests | undefined;
  worker: RelayWorker | undefined;
  earlyLookups: EarlyLookups | undefined;
  exitPlanner: RelayExitPlanner | undefined;
  settlementWorker: SettlementWorker;
  exitMeasurement: ExitMeasurement | undefined;
  partialProofs: PartialProofs | undefined;
  accounting: AccountingTracker;
  components: RelayerComponent[];
  /** Closes what the components use. */
  stores: AsyncDisposableStack;
};

/**
 * A relayer with its own accounts, payee, data and L1 RPC. It has all the parts that `createRelayer` puts together, but
 * they only act when the test says so.
 */
export class TestOperator {
  /** Whether what it sends gets lost on the way to L1. */
  public dropsTransactions = false;
  /** Called before its L1 RPC simulates. If it throws, that is the answer. */
  public beforeSimulation: (() => Promise<void> | void) | undefined;
  /** Awaited before one of its accounts signs a transaction. */
  public beforeSigning: (() => Promise<void>) | undefined;
  private relayer: RunningRelayer | undefined;

  private constructor(
    private readonly network: TestNetworkView,
    private readonly options: TestOperatorOptions,
    private readonly dataDirectory: string,
    private readonly getRpc: () => RecordingRpcServer,
  ) {}

  /** Creates an operator whose relayer is not running yet. */
  public static async create(network: TestNetworkView, options: TestOperatorOptions): Promise<TestOperator> {
    const dataDirectory = await mkdtemp(join(tmpdir(), `relay-operator-${options.name}-`));
    const rpc: RecordingRpcServer = await startRecordingRpcServer({
      forwardTo: network.l1.rpcUrl,
      answer: async (method, forward) => {
        if (method === 'eth_simulateV1') {
          await operator.beforeSimulation?.();
        }
        return method === 'eth_sendRawTransaction' && operator.dropsTransactions
          ? keccak256(rpc.requests.at(-1)!.params[0] as Hex)
          : await forward();
      },
    });
    const operator: TestOperator = new TestOperator(network, options, dataDirectory, () => rpc);
    return operator;
  }

  public get payee(): EthAddress {
    return this.options.payee;
  }

  public get isRunning(): boolean {
    return this.relayer !== undefined;
  }

  public get requests() {
    return this.getRelayer().tracker.requests;
  }

  /** Whether it follows the L2 chain and has room for what it finds. */
  public getTrackerHealth() {
    return this.getRelayer().tracker.getHealth();
  }

  /** What it has in flight, and what is left of the limit if there is one, in wei. */
  public getInFlight() {
    const { committed, available } = this.inFlight.getStatus();
    return { committed: committed!, available };
  }

  /** Knows what it has in flight. */
  public get inFlight(): InFlightTracker {
    return this.getRelayer().inFlight;
  }

  /** Lets the relayer start with another limit the next time. */
  public setMaxInFlight(maxInFlightWei: bigint | undefined): void {
    this.options.maxInFlightWei = maxInFlightWei;
  }

  /** Lets the relayer start with other rules about what to execute the next time. */
  public setRules(rules: TestRules): void {
    this.options.rules = rules;
  }

  /** Lets the relayer start without any new work the next time, as the mode `collect` does. */
  public onlyCollect(): void {
    this.options.isExecuting = false;
    this.options.partialProofs = undefined;
  }

  /** Lets the relayer execute requests again the next time that it starts. */
  public executeAgain(): void {
    this.options.isExecuting = true;
  }

  /** What an operator can ask about what the vault owes, and to collect it. */
  public get collector(): Pick<SettlementWorker, 'getPendingCollection' | 'collectPending'> {
    return this.getRelayer().settlementWorker;
  }

  /** The transactions in the journal of the relayer, whose outcome is not final. */
  public getAttempts() {
    return this.getRelayer().pool.attempts.getAttempts();
  }

  /** What it earned and paid until the last final L1 block. */
  public async getAccounting(): Promise<AccountingSnapshot> {
    const { accounting } = this.getRelayer();
    await accounting.sync();
    return accounting.getSnapshot()!;
  }

  /** The L1 accounts that send its transactions. */
  public get accounts(): EthAddress[] {
    return this.options.accounts.map(key => EthAddress.fromString(privateKeyToAddress(key)));
  }

  /** The accounts that can sign a transaction now. */
  public getFreeAccounts(): EthAddress[] {
    return this.getRelayer().pool.getFreeAccounts();
  }

  /** Prepares the exits that go right after a proof. */
  public get exitPlanner(): RelayExitPlanner {
    return this.getRelayer().exitPlanner!;
  }

  /** Returns the exits for a bundle in the next L1 block, with a proof of all the L2 chain. */
  public async planExits(): Promise<SignedBundleTransaction[]> {
    const { l1, chain } = this.network;
    const { number, hash, timestamp } = await l1.publicClient.getBlock();
    const target = { number: number + 1n, timestamp: timestamp + BigInt(SLOT_S), parent: { number, hash } };
    const proof = chain.makeProofTransaction(l1.contracts);
    return this.exitPlanner.planExits(
      proof,
      { id: 'bundle', endpointIds: ['TEST'], target },
      new AbortController().signal,
    );
  }

  /** Starts the relayer with what it has on disk, and lets it read the L2 chain. */
  public async start(): Promise<void> {
    const { l1 } = this.network;
    const relayer = await this.createRelayer();
    for (const component of relayer.components) {
      await component.start(l1.deployment);
    }
    this.relayer = relayer;
    // The first passes would otherwise see some of what the test does next, depending on how fast it is.
    await this.act();
  }

  public async stop(): Promise<void> {
    const { components = [], stores } = this.relayer ?? {};
    this.relayer = undefined;
    for (const component of components.toReversed()) {
      await component.stop();
    }
    await stores?.disposeAsync();
  }

  public async restart(): Promise<void> {
    await this.stop();
    await this.start();
  }

  /** Stops the relayer and deletes its data. */
  public async destroy(): Promise<void> {
    await this.stop();
    await this.getRpc().close();
    await rm(this.dataDirectory, { recursive: true, force: true, maxRetries: 3 });
  }

  /** Lets the relayer act on the last blocks of L1 and L2. */
  public async act(): Promise<void> {
    const { tracker, pool, follower, inFlight, pending, worker, earlyLookups, settlementWorker } = this.getRelayer();
    const { partialProofs, exitMeasurement } = this.getRelayer();
    const { number, hash } = await this.network.l1.publicClient.getBlock();
    if (this.options.l1PollIntervalMs !== undefined) {
      await pool.catchUp({ number, hash }, AbortSignal.timeout(30_000));
    }
    await retryFastUntil(() => (pool.getHeadNumber() ?? 0n) >= number, 'the pool to see the block');
    await tracker.sync();
    await follower.sync();
    await inFlight.sync();
    await pending?.sync();
    await worker?.sync();
    await earlyLookups?.sync();
    // The second pass does what the first one left for later on the same block.
    await settlementWorker.sync();
    await settlementWorker.sync();
    await partialProofs?.sync();
    await exitMeasurement?.sync();
  }

  /** Returns the transactions of each simulation that it asked its L1 RPC for, in order. */
  public getSimulations(): { from: string; gas: string }[][] {
    return this.getRpc()
      .requests.filter(({ method }) => method === 'eth_simulateV1')
      .flatMap(({ params }) => simulationSchema.parse(params[0]).blockStateCalls.map(({ calls }) => calls));
  }

  /** Returns the transactions that it sent, also the ones that got lost. */
  public getSent(): Promise<SentTransaction[]> {
    const sent = this.getRpc().requests.filter(({ method }) => method === 'eth_sendRawTransaction');
    return Promise.all(
      sent.map(async ({ params }) => {
        const serialized = params[0] as TransactionSerializedEIP1559;
        const { data, nonce = 0, maxFeePerGas = 0n } = parseTransaction(serialized);
        const { functionName: action } = decodeFunctionData({
          abi: [...RelayVaultAbi, ...RelayExecutorAbi],
          data: data!,
        });
        const from = await recoverTransactionAddress({ serializedTransaction: serialized });
        return { hash: keccak256(serialized), from, nonce, maxFeePerGas, action, data: data! };
      }),
    );
  }

  /** Returns what each of those transactions does. */
  public async getActions(): Promise<string[]> {
    return (await this.getSent()).map(({ action }) => action);
  }

  private getRelayer(): RunningRelayer {
    if (!this.relayer) {
      throw new Error(`The relayer of ${this.options.name} is not running`);
    }
    return this.relayer;
  }

  private async createRelayer(): Promise<RunningRelayer> {
    const { l1, dateProvider, blockSource, chain, oxideChain, txs, connect } = this.network;
    const { name, payee, accounts, settlement, provingJobs, partialProofs: partial, isExecuting = true } = this.options;
    const settlementConfig: RelaySettlementConfig = {
      maxGasPrice: parseGwei('100'),
      maxAgeS: 0,
      minAmountWei: 0n,
      proverIds: [],
      ...settlement,
    };
    const { pendingTxSource } = this.network;
    const { deployment, contracts } = l1;
    const { vault, outbox } = contracts;
    const { log = createLogger(`relayer:test:${name}`) } = this.options;
    const pollIntervalMs = POLL_INTERVAL_MS;
    const { l1ChainId } = deployment;
    const { l1PollIntervalMs = 20 } = this.options;
    const client = getPublicClient({
      l1RpcUrls: [this.getRpc().url],
      l1ChainId,
      viemPollingIntervalMS: l1PollIntervalMs,
    });
    const keyStore = new KeystoreManager({ schemaVersion: 1, relayer: { payee, publisher: accounts } });
    const signers = keyStore.createRelayerSigners()!.signers.map(
      (signer): EthSigner => ({
        address: signer.address,
        signMessage: message => signer.signMessage(message),
        signTypedData: typedData => signer.signTypedData(typedData),
        signTransaction: async transaction => {
          await this.beforeSigning?.();
          return await signer.signTransaction(transaction);
        },
      }),
    );
    const storeConfig = { dataDirectory: this.dataDirectory, dataStoreMapSizeKb: 10_000 };
    const { maxInFlightWei, guarded } = this.options;

    const stores = new AsyncDisposableStack();
    const attemptStore = await createL1AttemptStore(storeConfig);
    stores.defer(() => attemptStore.close());
    const ledgerOptions = {
      limit: maxInFlightWei,
      l1ChainId,
      now: dateProvider.now(),
      getGuardedSpend: partial && (() => partial.prover.getGuardedSpend()),
    };
    const ledger = await openInFlightLedger(storeConfig, ledgerOptions);
    stores.defer(() => ledger.close());
    const database = await openRelayRequestDatabase(storeConfig);
    stores.defer(() => database.close());

    const publishers = signers.map(({ address }) => address);
    const sentTransactions = new SentTransactions(publishers, log);

    const telemetry = this.options.telemetry ?? getTelemetryClient();
    const senderMetrics: RelaySenderMetrics = new RelaySenderMetrics(telemetry, () => getAccountUsage(pool));
    const pool: RelayPublisherPool = new RelayPublisherPool({
      client,
      signers,
      payee,
      config: { ethereumSlotDuration: SLOT_S },
      attemptStore: sentTransactions.observe(attemptStore, vault),
      openTxStore: () => createRelayerL1TxStore(storeConfig, log),
      balanceMetrics: senderMetrics,
      funder: this.options.funder,
      dateProvider,
      log,
    });
    const tracker = new RelayRequestTracker({
      blockSource,
      txSource: {
        getTxByHashFromPool: txHash => Promise.resolve(txs.get(txHash.toString())),
        hasTxsInPool: txHashes => Promise.resolve(txHashes.map(txHash => txs.has(txHash.toString()))),
      },
      payee,
      proverIds: settlementConfig.proverIds,
      database,
      limits: this.options.requestLimits ?? getRelayRequestLimits(storeConfig),
      onChange: changes => {
        worker?.onRequestsChanged(changes);
        settlementWorker.onRequestsChanged(changes);
        partialProofs?.onRequestsChanged(changes);
      },
      dateProvider,
      log,
      pollIntervalMs,
    });
    const accounting = new AccountingTracker({
      client,
      vault,
      rollup: contracts.rollup,
      accounts: publishers,
      payee,
      proverIds: settlementConfig.proverIds,
      hasOtherProvers: false,
      tracker,
      sent: sentTransactions,
      openDatabase: () => openAccountingDatabase(storeConfig),
      dateProvider,
      log,
      pollIntervalMs,
    });
    const getL1State = () => CanonicalL1State.latest(client, contracts, SLOT_S);
    const getFinalL1State = () => CanonicalL1State.finalized(client, contracts, SLOT_S);
    const reservations = new RequestReservations(tracker, pool);
    const claims = new AccountClaims();
    const inFlight: InFlightTracker = new InFlightTracker({
      ledger,
      limit: maxInFlightWei,
      reservations,
      pool,
      tracker,
      witnessFinder: new MessageWitnessFinder(chain),
      blockSource,
      getL1View: block => new L1BlockView(client, contracts.outbox, block),
      getFinalL1View: () => L1BlockView.finalized(client, contracts.outbox),
      isSigning: (id): boolean => execution?.sender.isSigning(id) ?? false,
      onUnpayable: executions => accounting.addUnpaid(executions),
      metrics: new InFlightMetrics(telemetry, () => inFlight.getStatus()),
      dateProvider,
      log,
      pollIntervalMs,
    });
    const follower = new ExecutionFollower({
      pool,
      reservations,
      tracker,
      inFlight,
      getL1State,
      metrics: senderMetrics,
      latency:
        provingJobs &&
        new ProofLatency({
          l1Client: client,
          rollup: contracts.rollup,
          blockSource: chain,
          metrics: new ProofLatencyMetrics(telemetry),
          log,
        }),
      dateProvider,
      log,
      pollIntervalMs,
    });
    const { signTimeoutMs = SIGN_TIMEOUT_MS, minProfitWei = 0n } = this.options;
    const { timing = 'l2-block', rules = {}, senderRules = rules } = this.options;
    const policy = makeExecutionPolicy({ timing, ...rules });
    const workerConfig = resolveRelayWorkerConfig();
    const screening = this.options.screening && createScreening(this.options.screening, { dateProvider, log });
    const checkpoints = new ProvableCheckpoints(chain, this.options.provesNextCheckpoint ?? false);
    const createWorker = () => {
      const hasEarlyLookups = provingJobs !== undefined;
      const { payloadTypes, hosts: allowedHosts } = policy.rules;
      const lookups = createArgsLookups(
        {
          l1Resolvers: payloadTypes[RelayPayloadType.L1_RESOLVER],
          gateways: true,
          appServers: payloadTypes[RelayPayloadType.PLAIN_HTTP],
          allowedHosts,
          oxide: payloadTypes[RelayPayloadType.OXIDE_WITHDRAWAL] ? DEFAULT_OXIDE_LOOKUP_CONFIG : undefined,
        },
        { policy, tracker, chain: oxideChain, outbox, getL1State, hasEarlyLookups, connect, dateProvider, log },
      );
      const assembler = new RelayCallAssembler(chain, payee, { ...deployment, rollupAddress: contracts.rollup });
      const pending: PendingRequests | undefined = policy.usesMempool
        ? new PendingRequests({
            txSource: pendingTxSource,
            blockSource,
            executionAuthorityIds: workerConfig.executionAuthorityIds,
            policy,
            canExecuteNew: () => inFlight.hasRoom() && !tracker.requests.isFull,
            isWorthIt: createWorthCheck(getL1State, payment => sender.checkPayment(payment), dateProvider),
            dateProvider,
            log,
            pollIntervalMs,
          })
        : undefined;
      const sender: L1RelaySender = new L1RelaySender({
        pool,
        claims,
        tracker,
        policy: makeExecutionPolicy({ timing, ...senderRules }),
        spendLimit: inFlight,
        pending,
        checkpoints: blockSource,
        transport: createRelayTransport({ type: 'public' }, { client, slotDurationS: SLOT_S, dateProvider }),
        minProfitWei,
        maxSettlementGasPrice: settlementConfig.maxGasPrice,
        baseFees: ANY_BASE_FEE,
        metrics: senderMetrics,
        dateProvider,
        log,
        signTimeoutMs,
      });
      const simulator = new RelayCallSimulator(this.options.screener ?? screening?.calls);
      const worker = new RelayWorker({
        tracker,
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
        dateProvider,
        log,
        pollIntervalMs,
      });
      const witnessFinder = new ProjectedWitnessFinder(chain, new MessageWitnessFinder(chain), checkpoints);
      const earlyLookups =
        provingJobs &&
        new EarlyLookups({
          tracker,
          provingJobs,
          worker,
          assembler,
          witnessFinder,
          lookups,
          sender,
          blockSource: chain,
          hasProofBundles: this.options.hasProofBundles ?? true,
          isRefused: target => screening?.calls.isRefused(target) ?? false,
          getL1State,
          dateProvider,
          log,
          pollIntervalMs,
        });
      const exitPlanner = new RelayExitPlanner({
        tracker,
        reservations,
        worker,
        pool,
        assembler,
        witnessFinder,
        lookups,
        startLookups: earlyLookups && (() => earlyLookups.sync()),
        simulator,
        inFlight,
        sender,
        blockSource: chain,
        getL1State,
        guarded: guarded && {
          ...guarded,
          payee,
          getTerms: async (proof, state) => await partialProofs?.getGuardedTerms(proof, state),
        },
        maxSimulationGas: this.options.maxSimulationGas ?? 10n ** 9n,
        signTimeoutMs,
        dateProvider,
        telemetry,
        log,
      });
      return { sender, pending, worker, earlyLookups, exitPlanner };
    };
    const execution = isExecuting ? createWorker() : undefined;
    const worker: RelayWorker | undefined = execution?.worker;
    const pending: PendingRequests | undefined = execution?.pending;
    const earlyLookups = execution?.earlyLookups;
    const exitPlanner = execution?.exitPlanner;

    const { maxGasPrice } = settlementConfig;
    const { executionAuthorityIds } = workerConfig;
    const vaultSender = new VaultSender({
      pool,
      claims,
      accounts: publishers,
      transport: new MempoolTransport(client),
      vault,
      executions: worker,
      log,
    });
    const settlements = new SettlementTracker({
      tracker,
      reservations,
      witnessFinder: new MessageWitnessFinder(chain),
      blockSource: chain,
      inFlight,
      vault,
      dateProvider,
      log,
    });
    const settlementWorker: SettlementWorker = new SettlementWorker({
      tracker,
      settlements,
      sender: vaultSender,
      baseFees: ANY_BASE_FEE,
      payeeScreener: screening?.payees,
      pool,
      getL1State,
      getFinalL1State,
      vault,
      config: settlementConfig,
      metrics: new SettlementMetrics(telemetry, () => settlementWorker.getOwed()),
      dateProvider,
      log,
      pollIntervalMs,
    });
    const { exitTelemetry } = this.options;
    const exitMeasurement =
      exitTelemetry && partial && worker
        ? new ExitMeasurement({
            tracker,
            worker,
            reservations,
            inFlight,
            prover: partial.prover,
            pool,
            baseFees: ANY_BASE_FEE,
            maxSettlementGasPrice: maxGasPrice,
            isOurs: settlements.isOurs,
            blockSource,
            config: partial.config,
            metrics: new ProofExitMetrics(exitTelemetry),
            log,
          })
        : undefined;
    const partialProofs: PartialProofs | undefined =
      partial && provingJobs
        ? new PartialProofs({
            tracker,
            executionAuthorityIds,
            provingJobs,
            prover: partial.prover,
            pricer: new ProofPricer({
              proverId: partial.config.proverId,
              isOurs: settlements.isOurs,
              maxGasPrice,
              pool,
              baseFees: ANY_BASE_FEE,
            }),
            blockSource: chain,
            checkpoints,
            getL1State,
            config: partial.config,
            metrics: new PartialProofMetrics(telemetry),
            exits:
              guarded &&
              worker &&
              new ProofExits({
                ...guarded,
                waiting: new WaitingExits({ tracker, worker, reservations, inFlight }),
                pool,
                baseFees: ANY_BASE_FEE,
                proverId: partial.config.proverId,
                minProfitWei: partial.config.minProfitWei,
                minExitProfitWei: 0n,
                maxSettlementGasPrice: maxGasPrice,
                accountCount: accounts.length,
              }),
            observer: exitMeasurement,
            dateProvider,
            log,
            pollIntervalMs,
          })
        : undefined;
    const execute = [pending, worker, earlyLookups, exitPlanner];
    const settle = [settlementWorker, exitMeasurement, partialProofs];
    const sent = { name: 'sent', start: () => Promise.resolve(), stop: () => sentTransactions.stop() };
    const components = compactArray([sent, tracker, pool, accounting, inFlight, follower, ...execute, ...settle]);
    return {
      tracker,
      pool,
      follower,
      inFlight,
      pending,
      worker,
      earlyLookups,
      exitPlanner,
      settlementWorker,
      exitMeasurement,
      partialProofs,
      accounting,
      components,
      stores,
    };
  }
}
