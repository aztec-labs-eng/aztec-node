import { getPublicClient } from '@aztec-labs/ethereum/client';
import type { EthSigner } from '@aztec-labs/ethereum/eth-signer';
import type { SignedBundleTransaction } from '@aztec-labs/ethereum/private-bundles';
import type { PublisherFunder } from '@aztec-labs/ethereum/publisher-funder';
import { type RecordingRpcServer, startRecordingRpcServer } from '@aztec-labs/ethereum/test';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type Logger, createLogger } from '@aztec-labs/foundation/log';
import { retryFastUntil } from '@aztec-labs/foundation/retry';
import type { ManualDateProvider } from '@aztec-labs/foundation/timer';
import { RelayExecutorAbi, RelayVaultAbi } from '@aztec-labs/l1-contracts.js';
import { type EthPrivateKey, KeystoreManager } from '@aztec-labs/node-keystore';
import { DEFAULT_RELAY_PRIORITY_FEE_SETTINGS, RelayPayloadType } from '@aztec-labs/relay-lib';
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

import type { AccountingSnapshot } from '../accounting-tracker.js';
import { assembleRelayer } from '../assembly.js';
import type { RelayCallScreener } from '../call-simulator.js';
import type { GuardedProofDeps, RelayExitPlanner } from '../exit-planner.js';
import type { InFlightTracker } from '../in-flight-tracker.js';
import { DEFAULT_OXIDE_LOOKUP_CONFIG } from '../oxide-config.js';
import type { PartialProofsConfig } from '../partial-proofs-config.js';
import type { PendingTxSource } from '../pending-requests.js';
import type { ProofExitsDeps } from '../proof-exits.js';
import type { OpenConnection } from '../public-connection.js';
import type { RelayRequestLimits } from '../request-store.js';
import type { RelayScreeningConfig } from '../screening-config.js';
import type { RelaySettlementConfig } from '../settlement-config.js';
import type { SettlementWorker } from '../settlement-worker.js';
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
  atomicExecution?: boolean;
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

type RunningRelayer = Awaited<ReturnType<typeof assembleRelayer>> & { stores: AsyncDisposableStack };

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

  /** The same execution controls that a running node gives its admin API. */
  public getExecution() {
    return this.getRelayer().worker!;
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
    const accounting = this.getRelayer().accounting!;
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
    const { deployment, contracts } = l1;
    const { log = createLogger(`relayer:test:${name}`) } = this.options;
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
    const {
      maxInFlightWei,
      guarded,
      exitTelemetry,
      signTimeoutMs = SIGN_TIMEOUT_MS,
      minProfitWei = 0n,
      timing = 'l2-block',
      rules = {},
      senderRules,
    } = this.options;
    const policy = makeExecutionPolicy({ timing, ...rules });
    const { payloadTypes, hosts: allowedHosts } = policy.rules;
    const worker = resolveRelayWorkerConfig({ atomicExecutionEnabled: this.options.atomicExecution ?? false });
    const publishers = signers.map(({ address }) => address);
    await using stores = new AsyncDisposableStack();
    const relayer = await assembleRelayer(
      storeConfig,
      stores,
      {
        payee,
        publishers,
        settlement: settlementConfig,
        accounting: { accounts: publishers, hasOtherProvers: false },
        executionAuthorityIds: worker.executionAuthorityIds,
        maxInFlightWei,
        execution: isExecuting
          ? {
              policy,
              worker,
              sender: { route: { type: 'public' }, minProfitWei, priorityFee: DEFAULT_RELAY_PRIORITY_FEE_SETTINGS },
              lookups: {
                l1Resolvers: payloadTypes[RelayPayloadType.L1_RESOLVER],
                gateways: true,
                appServers: payloadTypes[RelayPayloadType.PLAIN_HTTP],
                allowedHosts,
                oxide: payloadTypes[RelayPayloadType.OXIDE_WITHDRAWAL] ? DEFAULT_OXIDE_LOOKUP_CONFIG : undefined,
              },
              proofBundles: {
                maxSimulationGas: this.options.maxSimulationGas ?? 10n ** 9n,
                prepareEarly: this.options.hasProofBundles,
              },
            }
          : undefined,
        screening: this.options.screening,
        provesNextCheckpoint: this.options.provesNextCheckpoint,
        partialProofs: partial?.config,
        exitShare: guarded?.share,
        measuresExits: exitTelemetry !== undefined,
      },
      { ...deployment, rollupAddress: contracts.rollup },
      contracts,
      {
        l1Client: client,
        publisherConfig: { ethereumSlotDuration: SLOT_S },
        signers,
        blockSource,
        chain,
        oxideChain,
        txSource: {
          getTxByHashFromPool: txHash => Promise.resolve(txs.get(txHash.toString())),
          hasTxsInPool: txHashes => Promise.resolve(txHashes.map(txHash => txs.has(txHash.toString()))),
        },
        pendingTxSource: this.network.pendingTxSource,
        provingJobs,
        prover: partial?.prover,
        guarded,
        exitTelemetry,
        connect,
        signTimeoutMs,
        senderPolicy: senderRules && makeExecutionPolicy({ timing, ...senderRules }),
        baseFees: ANY_BASE_FEE,
        funder: this.options.funder,
        log,
        dateProvider,
        telemetry: this.options.telemetry ?? getTelemetryClient(),
        requestLimits: this.options.requestLimits,
        pollIntervalMs: POLL_INTERVAL_MS,
        callScreener: this.options.screener,
        minExitProfitWei: 0n,
      },
    );
    return { ...relayer, stores: stores.move() };
  }
}
