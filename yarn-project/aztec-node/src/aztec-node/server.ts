import { Archiver } from '@aztec-labs/archiver';
import { BBCircuitVerifier, QueuedIVCVerifier, SelfHealingChonkVerifier } from '@aztec-labs/bb-prover';
import { TestCircuitVerifier } from '@aztec-labs/bb-prover/test';
import type { BlobClientInterface } from '@aztec-labs/blob-client/client';
import { ARCHIVE_HEIGHT, type L1_TO_L2_MSG_TREE_HEIGHT, type NOTE_HASH_TREE_HEIGHT } from '@aztec-labs/constants';
import type { EpochCacheInterface } from '@aztec-labs/epoch-cache';
import { RollupContract } from '@aztec-labs/ethereum/contracts';
import { type L1ContractAddresses, pickL1ContractAddresses } from '@aztec-labs/ethereum/l1-contract-addresses';
import type { PublisherFunder } from '@aztec-labs/ethereum/publisher-funder';
import {
  BlockNumber,
  CheckpointNumber,
  type CheckpointProposalHash,
  EpochNumber,
  SlotNumber,
} from '@aztec-labs/foundation/branded-types';
import { compactArray, pick, unique } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { first } from '@aztec-labs/foundation/iterable';
import { BadRequestError } from '@aztec-labs/foundation/json-rpc';
import { type Logger, createLogger, getLogLevel, isValidLogLevelSpec, setLogLevel } from '@aztec-labs/foundation/log';
import { retryUntil } from '@aztec-labs/foundation/retry';
import { count } from '@aztec-labs/foundation/string';
import { Timer } from '@aztec-labs/foundation/timer';
import { MembershipWitness, SiblingPath } from '@aztec-labs/foundation/trees';
import {
  type KeyStore,
  KeyStoreLoadError,
  KeystoreConflictError,
  KeystoreError,
  KeystoreManager,
  type PublisherSenderSnapshot,
  loadKeystores,
  mergeKeystores,
} from '@aztec-labs/node-keystore';
import { captureSnapshot } from '@aztec-labs/node-lib/actions';
import { type P2P, createTxValidatorForAcceptingTxsOverRPC, getSetupAllowList } from '@aztec-labs/p2p';
import { ProtocolContractAddress } from '@aztec-labs/protocol-contracts';
import type { ProverNode } from '@aztec-labs/prover-node';
import type { RelayerService, SentTransactions } from '@aztec-labs/relayer';
import { SequencerClient } from '@aztec-labs/sequencer-client';
import { AutomineSequencer } from '@aztec-labs/sequencer-client/automine';
import type { AvmSimulator } from '@aztec-labs/simulator/server';
import type { SlasherClientInterface } from '@aztec-labs/slasher';
import { LatestStandardContractAddress } from '@aztec-labs/standard-contracts/data';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import {
  type ArchiveBlockParameter,
  type BlockData,
  BlockHash,
  type BlockParameter,
  type CheckpointsQuery,
  type DataInBlock,
  type L2BlockSource,
  type L2BlockTag,
  type L2Tips,
  inspectBlockParameter,
} from '@aztec-labs/stdlib/block';
import type {
  ContractClassPublic,
  ContractDataSource,
  ContractInstanceWithAddress,
  NodeInfo,
  ProtocolContractAddresses,
} from '@aztec-labs/stdlib/contract';
import type { L1RollupConstants } from '@aztec-labs/stdlib/epoch-helpers';
import { createFileStore } from '@aztec-labs/stdlib/file-store';
import {
  GasFees,
  type ManaUsageEstimate,
  type RollupFeeConfigProvider,
  getNetworkTxGasLimits,
} from '@aztec-labs/stdlib/gas';
import type {
  AztecNode,
  AztecNodeAdmin,
  AztecNodeAdminConfig,
  AztecNodeDebug,
  BlockIncludeOptions,
  BlockResponse,
  BlocksIncludeOptions,
  CheckpointIncludeOptions,
  CheckpointParameter,
  CheckpointResponse,
  CheckpointTag,
  GetTxByHashOptions,
  PeerInfo,
  ProposalsForSlot,
  SnapshotUploadStatus,
  SuggestedRelayPrices,
} from '@aztec-labs/stdlib/interfaces/client';
import { AztecNodeAdminConfigSchema } from '@aztec-labs/stdlib/interfaces/client';
import {
  type AllowedElement,
  type ClientProtocolCircuitVerifier,
  type L2LogsSource,
  type Service,
  type WorldStateSyncStatus,
  type WorldStateSynchronizer,
  tryStop,
} from '@aztec-labs/stdlib/interfaces/server';
import type { DebugLogStore, LogResult, PrivateLogsQuery, PublicLogsQuery } from '@aztec-labs/stdlib/logs';
import { NullDebugLogStore } from '@aztec-labs/stdlib/logs';
import type { L1ToL2MessageSource, L2ToL1MembershipWitness } from '@aztec-labs/stdlib/messaging';
import type { CheckpointAttestation } from '@aztec-labs/stdlib/p2p';
import type { Offense } from '@aztec-labs/stdlib/slashing';
import { MerkleTreeId, NullifierMembershipWitness, PublicDataWitness } from '@aztec-labs/stdlib/trees';
import {
  type FeeProvider,
  type GetTxReceiptOptions,
  type GlobalVariableBuilder as GlobalVariableBuilderInterface,
  type IndexedTxEffect,
  PublicSimulationOutput,
  type SimulationOverrides,
  Tx,
  type TxEffectMembershipWitness,
  type TxHash,
  type TxReceipt,
  type TxValidationResult,
} from '@aztec-labs/stdlib/tx';
import type { SingleValidatorStats, ValidatorsStats } from '@aztec-labs/stdlib/validators';
import {
  Attributes,
  type TelemetryClient,
  type Traceable,
  type Tracer,
  getTelemetryClient,
  trackSpan,
} from '@aztec-labs/telemetry-client';
import { NodeKeystoreAdapter, ValidatorClient } from '@aztec-labs/validator-client';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { NodeBlockProvider } from '../modules/node_block_provider.js';
import { NodeLogsProvider } from '../modules/node_logs_provider.js';
import { NodeTxReceiptBuilder } from '../modules/node_tx_receipt.js';
import { NodeWorldStateQueries } from '../modules/node_world_state_queries.js';
import type { RelayPricesProvider } from '../modules/relay_prices.js';
import { UnseenBlockHoldOff } from '../modules/unseen_block_hold_off.js';
import { Sentinel } from '../sentinel/sentinel.js';
import type { AztecNodeConfig } from './config.js';
import { validateKeystoreSettings } from './keystore_config.js';
import { type NextBlockPredictor, QUOTE_MAX_WAIT_MS } from './next_block/index.js';
import { NodeMetrics } from './node_metrics.js';
import { NodePublicCallsSimulator } from './node_public_calls_simulator.js';
import { SnapshotUploads } from './snapshot_uploads.js';

/**
 * Fully-constructed collaborators and settings an {@link AztecNodeService} owns. Built by `createAztecNodeService`
 * (see `factory.ts`); passed as a single object so call sites name each dependency instead of relying on
 * positional order.
 */
export interface AztecNodeServiceDeps {
  config: AztecNodeConfig;
  p2pClient: P2P;
  blockSource: L2BlockSource & Partial<Service>;
  logsSource: L2LogsSource;
  contractDataSource: ContractDataSource;
  l1ToL2MessageSource: L1ToL2MessageSource;
  worldStateSynchronizer: WorldStateSynchronizer;
  sequencer: SequencerClient | undefined;
  proverNode: ProverNode | undefined;
  relayer?: RelayerService;
  /** What the roles of the node send to L1, for the relayer. Stopped after them. */
  sentTransactions?: SentTransactions;
  /** Tops up the publishers of every role, so it has to stop after them. */
  funder?: PublisherFunder;
  slasherClient: SlasherClientInterface | undefined;
  validatorsSentinel: Sentinel | undefined;
  stopStartedWatchers: () => Promise<void>;
  publisherFunders?: { stop(): Promise<void> }[];
  /** Graders of the node's L1 RPC URLs and L1 debug RPC URLs, for the lists that run one. Stopped with the node. */
  l1RpcGraders?: { stop(): Promise<void> }[];
  l1ChainId: number;
  version: number;
  globalVariableBuilder: GlobalVariableBuilderInterface;
  rollupContract: RollupContract | undefined;
  feeProvider: FeeProvider;
  /** Reads what relay requests cost from L1. Undefined if the node has no L1. */
  relayPrices?: Pick<RelayPricesProvider, 'getPrices'>;
  nextBlockPredictor: NextBlockPredictor;
  /** Live rollup fee settings, for the mana limit tx gas limits are derived from. Stopped with the node. */
  feeConfigProvider: RollupFeeConfigProvider;
  epochCache: EpochCacheInterface;
  packageVersion: string;
  peerProofVerifier: ClientProtocolCircuitVerifier;
  rpcProofVerifier: ClientProtocolCircuitVerifier;
  telemetry?: TelemetryClient;
  log?: Logger;
  blobClient?: BlobClientInterface;
  validatorClient?: ValidatorClient;
  keyStoreManager?: KeystoreManager;
  /** Immutable startup sender relationships used to validate hot reloads against the original clients. */
  startupSenderSnapshot?: PublisherSenderSnapshot;
  debugLogStore?: DebugLogStore;
  automineSequencer?: AutomineSequencer;
  // AVM execution backend for public simulation. Wired in production (factory.ts); absent in unit/TXE nodes
  // that don't drive public execution, hence optional and asserted at the simulation call site. Owned by the
  // node (disposed on stop), so it must be disposable — a spawned process pool + CDB IPC server.
  avmSimulator?: AvmSimulator & AsyncDisposable;
}

/**
 * The aztec node.
 */
export class AztecNodeService implements AztecNode, AztecNodeAdmin, AztecNodeDebug, Traceable {
  private metrics: NodeMetrics;
  private readonly snapshotUploads = new SnapshotUploads();
  // Saved minTxsPerBlock used by `pauseSequencer` to restore production-sequencer config on resume.
  private sequencerPausedMinTxsPerBlock: number | undefined;
  private readonly nodePublicCallsSimulator: NodePublicCallsSimulator;
  private readonly worldStateQueries: NodeWorldStateQueries;
  private readonly blockProvider: NodeBlockProvider;
  private readonly logsProvider: NodeLogsProvider;
  private readonly unseenBlockHoldOff: UnseenBlockHoldOff;
  private readonly txReceiptBuilder: NodeTxReceiptBuilder;

  public readonly tracer: Tracer;

  protected config: AztecNodeConfig;
  protected readonly p2pClient: P2P;
  protected readonly blockSource: L2BlockSource & Partial<Service>;
  protected readonly logsSource: L2LogsSource;
  protected readonly contractDataSource: ContractDataSource;
  protected readonly l1ToL2MessageSource: L1ToL2MessageSource;
  protected readonly worldStateSynchronizer: WorldStateSynchronizer;
  protected readonly sequencer: SequencerClient | undefined;
  protected readonly proverNode: ProverNode | undefined;
  private readonly relayer: RelayerService | undefined;
  private readonly sentTransactions: SentTransactions | undefined;
  private readonly funder: PublisherFunder | undefined;
  protected readonly slasherClient: SlasherClientInterface | undefined;
  protected readonly validatorsSentinel: Sentinel | undefined;
  private readonly stopStartedWatchers: () => Promise<void>;
  private readonly publisherFunders: { stop(): Promise<void> }[];
  private readonly l1RpcGraders: { stop(): Promise<void> }[];
  protected readonly l1ChainId: number;
  protected readonly version: number;
  protected readonly globalVariableBuilder: GlobalVariableBuilderInterface;
  protected readonly rollupContract: RollupContract | undefined;
  protected readonly feeProvider: FeeProvider;
  private readonly relayPrices: Pick<RelayPricesProvider, 'getPrices'> | undefined;
  protected readonly nextBlockPredictor: NextBlockPredictor;
  protected readonly feeConfigProvider: RollupFeeConfigProvider;
  protected readonly epochCache: EpochCacheInterface;
  protected readonly packageVersion: string;
  private peerProofVerifier: ClientProtocolCircuitVerifier;
  private rpcProofVerifier: ClientProtocolCircuitVerifier;
  private telemetry: TelemetryClient;
  private log: Logger;
  private blobClient?: BlobClientInterface;
  private validatorClient?: ValidatorClient;
  private keyStoreManager?: KeystoreManager;
  private readonly startupSenderSnapshot?: PublisherSenderSnapshot;
  private debugLogStore: DebugLogStore;
  private readonly automineSequencer?: AutomineSequencer;
  private readonly avmSimulator?: AvmSimulator & AsyncDisposable;

  constructor(deps: AztecNodeServiceDeps) {
    this.config = deps.config;
    this.p2pClient = deps.p2pClient;
    this.blockSource = deps.blockSource;
    this.logsSource = deps.logsSource;
    this.contractDataSource = deps.contractDataSource;
    this.l1ToL2MessageSource = deps.l1ToL2MessageSource;
    this.worldStateSynchronizer = deps.worldStateSynchronizer;
    this.sequencer = deps.sequencer;
    this.proverNode = deps.proverNode;
    this.relayer = deps.relayer;
    this.sentTransactions = deps.sentTransactions;
    this.funder = deps.funder;
    this.slasherClient = deps.slasherClient;
    this.validatorsSentinel = deps.validatorsSentinel;
    this.stopStartedWatchers = deps.stopStartedWatchers;
    this.publisherFunders = deps.publisherFunders ?? [];
    this.l1RpcGraders = deps.l1RpcGraders ?? [];
    this.l1ChainId = deps.l1ChainId;
    this.version = deps.version;
    this.globalVariableBuilder = deps.globalVariableBuilder;
    this.rollupContract = deps.rollupContract;
    this.feeProvider = deps.feeProvider;
    this.relayPrices = deps.relayPrices;
    this.nextBlockPredictor = deps.nextBlockPredictor;
    this.feeConfigProvider = deps.feeConfigProvider;
    this.epochCache = deps.epochCache;
    this.packageVersion = deps.packageVersion;
    this.peerProofVerifier = deps.peerProofVerifier;
    this.rpcProofVerifier = deps.rpcProofVerifier;
    this.telemetry = deps.telemetry ?? getTelemetryClient();
    this.log = deps.log ?? createLogger('node');
    this.blobClient = deps.blobClient;
    this.validatorClient = deps.validatorClient;
    this.keyStoreManager = deps.keyStoreManager;
    this.startupSenderSnapshot =
      deps.startupSenderSnapshot ??
      (deps.validatorClient || deps.sequencer || deps.proverNode
        ? deps.keyStoreManager?.createPublisherAccounts({
            validators: !!(deps.validatorClient || deps.sequencer),
            prover: !!deps.proverNode,
          }).snapshot
        : undefined);
    this.debugLogStore = deps.debugLogStore ?? new NullDebugLogStore();
    this.automineSequencer = deps.automineSequencer;
    this.avmSimulator = deps.avmSimulator;

    this.metrics = new NodeMetrics(this.telemetry, 'AztecNodeService');
    this.tracer = this.telemetry.getTracer('AztecNodeService');

    this.nodePublicCallsSimulator = new NodePublicCallsSimulator({
      worldStateSynchronizer: this.worldStateSynchronizer,
      blockSource: this.blockSource,
      l1ToL2MessageSource: this.l1ToL2MessageSource,
      contractDataSource: this.contractDataSource,
      predictor: this.nextBlockPredictor,
      epochCache: this.epochCache,
      config: this.config,
      avmSimulator: this.avmSimulator,
      telemetry: this.telemetry,
      log: this.log.createChild('public-calls-simulator'),
    });

    // Shared by every block-anchored read so the concurrent-hold cap applies across all of them.
    this.unseenBlockHoldOff = new UnseenBlockHoldOff(
      this.blockSource,
      {
        byNumberWaitMs: this.config.rpcUnseenBlockByNumberWaitMs ?? 2 * this.config.blockDurationMs,
        byHashWaitMs: this.config.rpcUnseenBlockByHashWaitMs,
      },
      this.log.createChild('unseen-block-hold-off'),
    );

    this.worldStateQueries = new NodeWorldStateQueries({
      worldStateSynchronizer: this.worldStateSynchronizer,
      blockSource: this.blockSource,
      l1ToL2MessageSource: this.l1ToL2MessageSource,
      holdOff: this.unseenBlockHoldOff,
      log: this.log.createChild('world-state-queries'),
    });

    this.blockProvider = new NodeBlockProvider(this.blockSource, this.unseenBlockHoldOff);

    this.logsProvider = new NodeLogsProvider(this.logsSource, this.unseenBlockHoldOff);

    this.txReceiptBuilder = new NodeTxReceiptBuilder({
      p2pClient: this.p2pClient,
      blockSource: this.blockSource,
      debugLogStore: this.debugLogStore,
    });

    this.log.info(`Aztec Node version: ${this.packageVersion}`);
    this.log.info(`Aztec Node started on chain 0x${this.l1ChainId.toString(16)}`, pickL1ContractAddresses(this.config));

    // A defensive check that protects us against introducing a bug in the complex node creation flow. We must
    // never have debugLogStore enabled when not in test mode because then we would be accumulating debug logs in
    // memory which could be a DoS vector on the sequencer (since no fees are paid for debug logs).
    if (this.debugLogStore.isEnabled && this.config.realProofs) {
      throw new Error('debugLogStore should never be enabled when realProofs are set');
    }
  }

  /** @internal Exposed for testing — returns the RPC proof verifier. */
  public getProofVerifier(): ClientProtocolCircuitVerifier {
    return this.rpcProofVerifier;
  }

  public async getWorldStateSyncStatus(): Promise<WorldStateSyncStatus> {
    const status = await this.worldStateSynchronizer.status();
    return status.syncSummary;
  }

  public getChainTips(): Promise<L2Tips> {
    return this.blockSource.getL2Tips();
  }

  public async getL1Constants(): Promise<L1RollupConstants> {
    const constants = await this.blockSource.getL1Constants();
    // Older clients' schemas still require `rollupManaLimit`, so keep sending it, now with the live value. Newer
    // clients' schemas strip the extra key.
    const response: L1RollupConstants & { rollupManaLimit: number } = {
      ...constants,
      rollupManaLimit: Number(this.feeConfigProvider.getFeeConfig().manaLimit),
    };
    return response;
  }

  public getSyncedL2SlotNumber() {
    return this.blockSource.getSyncedL2SlotNumber();
  }

  public getSyncedL2EpochNumber() {
    return this.blockSource.getSyncedL2EpochNumber();
  }

  public getSyncedL1Timestamp() {
    return this.blockSource.getL1Timestamp();
  }

  public getCheckpointsData(query: CheckpointsQuery) {
    return this.blockSource.getCheckpointsData(query);
  }

  public async getBlockNumber(tip?: L2BlockTag): Promise<BlockNumber> {
    if (tip === undefined || tip === 'proposed') {
      return this.blockSource.getBlockNumber();
    }
    return (await this.blockSource.getBlockNumber({ tag: tip })) ?? BlockNumber.ZERO;
  }

  public async getCheckpointNumber(tip?: CheckpointTag): Promise<CheckpointNumber> {
    const tips = await this.blockSource.getL2Tips();
    switch (tip) {
      case undefined:
      case 'checkpointed':
        return tips.checkpointed.checkpoint.number;
      case 'proven':
        return tips.proven.checkpoint.number;
      case 'finalized':
        return tips.finalized.checkpoint.number;
    }
  }

  public getBlock<Opts extends BlockIncludeOptions = {}>(
    param: BlockParameter,
    options: Opts = {} as Opts,
  ): Promise<BlockResponse<Opts> | undefined> {
    return this.blockProvider.getBlock(param, options);
  }

  public getBlockData(param: BlockParameter): Promise<BlockData | undefined> {
    return this.blockProvider.getBlockData(param);
  }

  public getBlocks<Opts extends BlocksIncludeOptions = {}>(
    from: BlockNumber,
    limit: number,
    options: Opts = {} as Opts,
  ): Promise<BlockResponse<Opts>[]> {
    return this.blockProvider.getBlocks(from, limit, options);
  }

  public getCheckpoint<Opts extends CheckpointIncludeOptions = {}>(
    param: CheckpointParameter,
    options: Opts = {} as Opts,
  ): Promise<CheckpointResponse<Opts> | undefined> {
    return this.blockProvider.getCheckpoint(param, options);
  }

  public getCheckpoints<Opts extends CheckpointIncludeOptions = {}>(
    from: CheckpointNumber,
    limit: number,
    options: Opts = {} as Opts,
  ): Promise<CheckpointResponse<Opts>[]> {
    return this.blockProvider.getCheckpoints(from, limit, options);
  }

  /**
   * Returns the sequencer client instance.
   * @returns The sequencer client instance.
   */
  public getSequencer(): SequencerClient | undefined {
    return this.sequencer;
  }

  /** Test-only: returns the AutomineSequencer when wired via `useAutomineSequencer`. */
  public getAutomineSequencer(): AutomineSequencer | undefined {
    return this.automineSequencer;
  }

  /** Returns the prover node subsystem, if enabled. */
  public getProverNode(): ProverNode | undefined {
    return this.proverNode;
  }

  /** Returns the relayer, if enabled. */
  public getRelayer(): RelayerService | undefined {
    return this.relayer;
  }

  /**
   * Returns the validator client, if this node runs one. Exposed for tests that need to observe a validator's own
   * offense emitter directly, alongside the existing sequencer and prover accessors.
   */
  public getValidatorClient(): ValidatorClient | undefined {
    return this.validatorClient;
  }

  public getBlockSource(): L2BlockSource {
    return this.blockSource;
  }

  public getContractDataSource(): ContractDataSource {
    return this.contractDataSource;
  }

  public getP2P(): P2P {
    return this.p2pClient;
  }

  /**
   * Method to return the currently deployed L1 contract addresses.
   * @returns - The currently deployed L1 contract addresses.
   */
  public getL1ContractAddresses(): Promise<L1ContractAddresses> {
    return Promise.resolve(pickL1ContractAddresses(this.config));
  }

  public getEncodedEnr(): Promise<string | undefined> {
    return Promise.resolve(this.p2pClient.getEnr()?.encodeTxt());
  }

  public getAllowedPublicSetup(): Promise<AllowedElement[]> {
    return getSetupAllowList(this.config);
  }

  /**
   * Method to determine if the node is ready to accept transactions.
   * @returns - Flag indicating the readiness for tx submission.
   */
  public isReady() {
    return Promise.resolve(this.p2pClient.isReady() ?? false);
  }

  public async getNodeInfo(): Promise<NodeInfo> {
    const [nodeVersion, rollupVersion, chainId, enr, contractAddresses, protocolContractAddresses, l1Constants] =
      await Promise.all([
        this.getNodeVersion(),
        this.getVersion(),
        this.getChainId(),
        this.getEncodedEnr(),
        this.getL1ContractAddresses(),
        this.getProtocolContractAddresses(),
        this.blockSource.getL1Constants(),
      ]);

    // Gas limits a single tx may declare on this network, derived from network-wide constants only (the
    // timetable's blocks-per-checkpoint and the network-minimum per-block multipliers) — never this node's
    // local caps or configured multipliers, which can make the node stricter at block-building time but
    // cannot define what the network accepts for relay. Clients read txsLimits to set fallback gas limits.
    const maxTxGas = getNetworkTxGasLimits(this.config, l1Constants, this.feeConfigProvider.getFeeConfig());

    const nodeInfo: NodeInfo = {
      nodeVersion,
      l1ChainId: chainId,
      rollupVersion,
      enr,
      l1ContractAddresses: contractAddresses,
      protocolContractAddresses: protocolContractAddresses,
      realProofs: !!this.config.realProofs,
      txsLimits: { gas: { daGas: maxTxGas.daGas, l2Gas: maxTxGas.l2Gas } },
    };

    return nodeInfo;
  }

  public async getCurrentMinFees(): Promise<GasFees> {
    return await this.feeProvider.getCurrentMinFees();
  }

  /**
   * Returns the min fees a transaction submitted now may have to pay, worst entry first in intent: the list
   * leads with the fee this node's public simulation would charge the next block right now, followed by the
   * fee provider's projections for the current slot and the next N slots. Clients pad the worst entry, so a
   * quoted transaction clears the simulation's fee check whether the difference comes from a frozen
   * mid-checkpoint fee, a lagging clock, or L1 lag.
   *
   * The head normally comes from memory: the plan from the archiver's in-memory frontier and the boundary fee
   * from the background-refreshed cache. At a boundary the cache has not priced yet, the request joins the
   * shared refresh for at most {@link QUOTE_MAX_WAIT_MS}, a budget the projections' wait shares so the whole
   * quote stays under that bound. The head is omitted when the node cannot produce it in time — the boundary
   * moved or the cached fee trails the archiver by more than one L1 block and the refresh misses the budget, or
   * a frontier has no header for its proposed tip — in which case the projections alone are returned, as before
   * this method grew a head.
   */
  public async getPredictedMinFees(manaUsage?: ManaUsageEstimate): Promise<GasFees[]> {
    const timer = new Timer();
    const head = await this.nextBlockPredictor.quoteMinFees().catch((err: Error) => {
      this.log.warn(`Failed to compute the next-block min fee for a quote, serving L1 projections only`, err);
      return undefined;
    });
    // Tagging the projections with the head's L1 sync point lets them wait, within the remaining budget, for the head's
    // L1 block or a later one. A head may be priced one L1 block behind the archiver, and then the projections come
    // from the block after.
    const asOf = head?.l1SyncPoint && {
      ...head.l1SyncPoint,
      maxWaitMs: Math.max(0, QUOTE_MAX_WAIT_MS - timer.ms()),
    };
    const projections = await this.feeProvider.getPredictedMinFees(manaUsage, asOf);
    return head ? [head.fees, ...projections] : projections;
  }

  public async getMaxPriorityFees(): Promise<GasFees> {
    const tx = await first(this.p2pClient.iteratePendingTxs({ includeProof: false }));
    return tx ? tx.getGasSettings().maxPriorityFeesPerGas : GasFees.from({ feePerDaGas: 0n, feePerL2Gas: 0n });
  }

  public async getSuggestedRelayPrices(): Promise<SuggestedRelayPrices> {
    if (!this.relayPrices) {
      throw new Error('This node does not read L1, so it does not know the prices of relay requests');
    }
    return await this.relayPrices.getPrices();
  }

  /**
   * Method to fetch the version of the package.
   * @returns The node package version
   */
  public getNodeVersion(): Promise<string> {
    return Promise.resolve(this.packageVersion);
  }

  /**
   * Method to fetch the version of the rollup the node is connected to.
   * @returns The rollup version.
   */
  public getVersion(): Promise<number> {
    return Promise.resolve(this.version);
  }

  /**
   * Method to fetch the chain id of the base-layer for the rollup.
   * @returns The chain id.
   */
  public getChainId(): Promise<number> {
    return Promise.resolve(this.l1ChainId);
  }

  public getContractClass(id: Fr): Promise<ContractClassPublic | undefined> {
    return this.contractDataSource.getContractClass(id);
  }

  public async getContract(
    address: AztecAddress,
    referenceBlock: BlockParameter = 'latest',
  ): Promise<ContractInstanceWithAddress | undefined> {
    const blockData = await this.getBlockData(referenceBlock);
    if (!blockData) {
      throw new Error(
        `Reference block ${inspectBlockParameter(referenceBlock)} not found when querying contract ${address}. If the node API has been queried with an anchor block hash, possibly a reorg has occurred.`,
      );
    }
    return this.contractDataSource.getContract(address, blockData.header.globalVariables.timestamp);
  }

  public getPrivateLogsByTags(query: PrivateLogsQuery): Promise<LogResult[][]> {
    return this.logsProvider.getPrivateLogsByTags(query);
  }

  public getPublicLogsByTags(query: PublicLogsQuery): Promise<LogResult[][]> {
    return this.logsProvider.getPublicLogsByTags(query);
  }

  /**
   * Method to submit a transaction to the p2p pool.
   * @param tx - The transaction to be submitted.
   */
  public async sendTx(tx: Tx) {
    await this.#sendTx(tx);
  }

  async #sendTx(tx: Tx) {
    const timer = new Timer();
    const txHash = tx.getTxHash().toString();

    const connectivity = await this.p2pClient.getP2PConnectivity();
    if (connectivity.enabled && connectivity.connectedPeers === 0) {
      this.metrics.receivedTx(timer.ms(), false);
      this.log.warn(`Rejecting tx ${txHash}: node has no connected peers`, { txHash });
      throw new Error('Cannot accept tx: node has no connected peers to propagate it');
    }

    const valid = await this.isValidTx(tx);
    if (valid.result !== 'valid') {
      const reason = valid.reason.join(', ');
      this.metrics.receivedTx(timer.ms(), false);
      this.log.warn(`Received invalid tx ${txHash}: ${reason}`, { txHash });
      throw new Error(`Invalid tx: ${reason}`);
    }

    try {
      await this.p2pClient!.sendTx(tx);
    } catch (err) {
      this.metrics.receivedTx(timer.ms(), false);
      this.log.warn(`Mempool rejected tx ${txHash}: ${(err as Error).message}`, { txHash });
      throw err;
    }
    const duration = timer.ms();
    this.metrics.receivedTx(duration, true);
    this.log.info(`Received tx ${txHash} in ${duration}ms`, { txHash });
  }

  public getTxReceipt<TGetTxReceiptOptions extends GetTxReceiptOptions = {}>(
    txHash: TxHash,
    options?: TGetTxReceiptOptions,
  ): Promise<TxReceipt<TGetTxReceiptOptions>> {
    return this.txReceiptBuilder.getTxReceipt(txHash, options);
  }

  public getTxEffect(txHash: TxHash): Promise<IndexedTxEffect | undefined> {
    return this.blockSource.getTxEffect(txHash);
  }

  /**
   * Method to stop the aztec node.
   */
  public async stop() {
    this.log.info(`Stopping Aztec Node`);
    await this.stopStartedWatchers();
    await tryStop(this.slasherClient);
    await Promise.all([tryStop(this.peerProofVerifier), tryStop(this.rpcProofVerifier)]);
    await tryStop(this.sequencer);
    await tryStop(this.automineSequencer);
    await tryStop(this.relayer);
    await tryStop(this.proverNode);
    for (const funder of this.publisherFunders) {
      await tryStop(funder);
    }
    await tryStop(this.p2pClient);
    await tryStop(this.nextBlockPredictor);
    await tryStop(this.feeProvider);
    await tryStop(this.feeConfigProvider);
    // Dispose the AVM backend before world state: it kills the bb-avm-sim processes and closes the CDB IPC
    // server, releasing their connections to the WSDB so it shuts down cleanly (and freeing the
    // Server/Socket/ChildProcess handles that would otherwise keep the process alive after teardown).
    await this.avmSimulator?.[Symbol.asyncDispose]();
    await tryStop(this.worldStateSynchronizer);
    await tryStop(this.blockSource);
    await tryStop(this.blobClient);
    for (const grader of this.l1RpcGraders) {
      await tryStop(grader);
    }
    await tryStop(this.telemetry);
    this.log.info(`Stopped Aztec Node`);
  }

  /**
   * Returns the blob client used by this node.
   * @internal - Exposed for testing purposes only.
   */
  public getBlobClient(): BlobClientInterface | undefined {
    return this.blobClient;
  }

  /**
   * Method to retrieve pending txs.
   * @param limit - The number of items to returns
   * @param after - The last known pending tx. Used for pagination
   * @returns - The pending txs.
   */
  public getPendingTxs(limit?: number, after?: TxHash, options?: GetTxByHashOptions): Promise<Tx[]> {
    return this.p2pClient!.getPendingTxs(limit, after, options);
  }

  public getPendingTxCount(): Promise<number> {
    return this.p2pClient!.getPendingTxCount();
  }

  public getPeers(includePending?: boolean): Promise<PeerInfo[]> {
    return this.p2pClient!.getPeers(includePending);
  }

  public getCheckpointAttestationsForSlot(
    slot: SlotNumber,
    proposalPayloadHash?: CheckpointProposalHash,
  ): Promise<CheckpointAttestation[]> {
    return this.p2pClient!.getCheckpointAttestationsForSlot(slot, proposalPayloadHash);
  }

  public getProposalsForSlot(slot: SlotNumber): Promise<ProposalsForSlot> {
    return this.p2pClient!.getProposalsForSlot(slot);
  }

  /**
   * Method to retrieve a single tx from the mempool or unfinalized chain. The tx's proof is only loaded and returned
   * when `includeProof` is set.
   * @param txHash - The transaction hash to return.
   * @param options - Options for the returned tx (eg whether to include its proof).
   * @returns - The tx if it exists.
   */
  public getTxByHash(txHash: TxHash, options?: GetTxByHashOptions): Promise<Tx | undefined> {
    return this.p2pClient!.getTxByHashFromPool(txHash, { includeProof: !!options?.includeProof });
  }

  /**
   * Method to retrieve txs from the mempool or unfinalized chain. The txs' proofs are only loaded and returned when
   * `includeProof` is set.
   * @param txHash - The transaction hash to return.
   * @param options - Options for the returned txs (eg whether to include their proofs).
   * @returns - The txs if it exists.
   */
  public async getTxsByHash(txHashes: TxHash[], options?: GetTxByHashOptions): Promise<Tx[]> {
    const txs = await this.p2pClient!.getTxsByHashFromPool(txHashes, { includeProof: !!options?.includeProof });
    return compactArray(txs);
  }

  public findLeavesIndexes(
    referenceBlock: BlockParameter,
    treeId: MerkleTreeId,
    leafValues: Fr[],
  ): Promise<(DataInBlock<bigint> | undefined)[]> {
    return this.worldStateQueries.findLeavesIndexes(referenceBlock, treeId, leafValues);
  }

  public getBlockHashMembershipWitness(
    referenceBlock: BlockParameter,
    blockHash: BlockHash,
  ): Promise<MembershipWitness<typeof ARCHIVE_HEIGHT> | undefined> {
    return this.worldStateQueries.getBlockHashMembershipWitness(referenceBlock, blockHash);
  }

  public getBlockHashMembershipWitnessAtArchive(
    reference: ArchiveBlockParameter,
    blockHash: BlockHash,
  ): Promise<MembershipWitness<typeof ARCHIVE_HEIGHT> | undefined> {
    return this.worldStateQueries.getBlockHashMembershipWitnessAtArchive(reference, blockHash);
  }

  public getNoteHashMembershipWitness(
    referenceBlock: BlockParameter,
    noteHash: Fr,
  ): Promise<MembershipWitness<typeof NOTE_HASH_TREE_HEIGHT> | undefined> {
    return this.worldStateQueries.getNoteHashMembershipWitness(referenceBlock, noteHash);
  }

  public getL1ToL2MessageMembershipWitness(
    referenceBlock: BlockParameter,
    l1ToL2Message: Fr,
  ): Promise<[bigint, SiblingPath<typeof L1_TO_L2_MSG_TREE_HEIGHT>] | undefined> {
    return this.worldStateQueries.getL1ToL2MessageMembershipWitness(referenceBlock, l1ToL2Message);
  }

  public getL1ToL2MessageIndex(l1ToL2Message: Fr): Promise<bigint | undefined> {
    return this.worldStateQueries.getL1ToL2MessageIndex(l1ToL2Message);
  }

  /**
   * Returns all the L2 to L1 messages in an epoch.
   *
   * @deprecated Use {@link getL2ToL1MembershipWitness} to get an L2-to-L1 message witness directly.
   *
   * @param epoch - The epoch at which to get the data.
   * @returns The L2 to L1 messages (empty array if the epoch is not found).
   */
  public getL2ToL1Messages(epoch: EpochNumber): Promise<Fr[][][][]> {
    return this.worldStateQueries.getL2ToL1Messages(epoch);
  }

  /**
   * Returns the L2-to-L1 membership witness for a message in `txHash`. Passthrough to the
   * archiver's locally-cached resolver — see {@link Archiver.getL2ToL1MembershipWitness}.
   */
  public getL2ToL1MembershipWitness(
    txHash: TxHash,
    message: Fr,
    messageIndexInTx?: number,
  ): Promise<L2ToL1MembershipWitness | undefined> {
    return this.worldStateQueries.getL2ToL1MembershipWitness(txHash, message, messageIndexInTx);
  }

  /**
   * Returns a membership witness proving that `txHash` was included in its block and produced exactly the effects the
   * node reports for it. Passthrough to the archiver — see {@link Archiver.getTxEffectMembershipWitness}.
   */
  public getTxEffectMembershipWitness(txHash: TxHash): Promise<TxEffectMembershipWitness | undefined> {
    return this.blockSource.getTxEffectMembershipWitness(txHash);
  }

  public getNullifierMembershipWitness(
    referenceBlock: BlockParameter,
    nullifier: Fr,
  ): Promise<NullifierMembershipWitness | undefined> {
    return this.worldStateQueries.getNullifierMembershipWitness(referenceBlock, nullifier);
  }

  public getLowNullifierMembershipWitness(
    referenceBlock: BlockParameter,
    nullifier: Fr,
  ): Promise<NullifierMembershipWitness | undefined> {
    return this.worldStateQueries.getLowNullifierMembershipWitness(referenceBlock, nullifier);
  }

  public getPublicDataWitness(referenceBlock: BlockParameter, leafSlot: Fr): Promise<PublicDataWitness | undefined> {
    return this.worldStateQueries.getPublicDataWitness(referenceBlock, leafSlot);
  }

  public getPublicStorageAt(referenceBlock: BlockParameter, contract: AztecAddress, slot: Fr): Promise<Fr> {
    return this.worldStateQueries.getPublicStorageAt(referenceBlock, contract, slot);
  }

  /**
   * Simulates the public part of a transaction with the current state.
   * @param tx - The transaction to simulate.
   * @param skipFeeEnforcement - If true, fee enforcement is skipped.
   * @param overrides - Optional pre-simulation overrides applied to the ephemeral fork and contract DB.
   **/
  @trackSpan('AztecNodeService.simulatePublicCalls', (tx: Tx) => ({
    [Attributes.TX_HASH]: tx.getTxHash().toString(),
  }))
  public simulatePublicCalls(
    tx: Tx,
    skipFeeEnforcement = false,
    overrides?: SimulationOverrides,
  ): Promise<PublicSimulationOutput> {
    return this.nodePublicCallsSimulator.simulate(tx, skipFeeEnforcement, overrides);
  }

  public async isValidTx(
    tx: Tx,
    { isSimulation, skipFeeEnforcement }: { isSimulation?: boolean; skipFeeEnforcement?: boolean } = {},
  ): Promise<TxValidationResult> {
    const db = this.worldStateSynchronizer.getCommitted();
    const verifier = isSimulation ? undefined : this.rpcProofVerifier;

    // We accept transactions if they are not expired by the next slot (checked based on the ExpirationTimestamp field)
    const { ts: nextSlotTimestamp } = this.epochCache.getEpochAndSlotInNextL1Slot();
    const blockNumber = BlockNumber((await this.blockSource.getBlockNumber()) + 1);
    const l1Constants = await this.blockSource.getL1Constants();
    // Enforce the same network admission limit the node advertises in getNodeInfo (network-wide, not this
    // node's local caps), so a tx the wallet sized against txsLimits is not rejected here.
    const networkTxGasLimits = getNetworkTxGasLimits(this.config, l1Constants, this.feeConfigProvider.getFeeConfig());
    const validator = createTxValidatorForAcceptingTxsOverRPC(
      db,
      this.contractDataSource,
      verifier,
      {
        timestamp: nextSlotTimestamp,
        blockNumber,
        l1ChainId: this.l1ChainId,
        rollupVersion: this.version,
        setupAllowList: await getSetupAllowList(this.config),
        gasFees: skipFeeEnforcement ? GasFees.empty() : await this.getNextBlockMinFees(),
        skipFeeEnforcement,
        isSimulation,
        txsPermitted: !this.config.disableTransactions,
        maxTxL2Gas: networkTxGasLimits.l2Gas,
        maxTxDAGas: networkTxGasLimits.daGas,
      },
      this.log.getBindings(),
    );

    return await validator.validateTx(tx);
  }

  /**
   * The fee the next block will charge, for RPC admission: a transaction has to be priced against the block it
   * would actually enter, and the L1-forward projection cannot stand in for a fee an in-progress checkpoint
   * already froze. Quotes rather than the relay path's cache-first read, so a single submission waits out a
   * boundary refresh instead of being rejected.
   *
   * Falls back to the L1-forward fee when the next block cannot be priced, which happens whenever this node's
   * chain has run far enough ahead of L1 that the upcoming boundary's parent state is not readable there yet.
   * That is common enough that rejecting every submission for its duration would be worse than admitting
   * against the looser price: the pool sweeps a transaction the next block cannot afford once the fee resolves.
   */
  private async getNextBlockMinFees(): Promise<GasFees> {
    const quote = await this.nextBlockPredictor.quoteMinFees().catch((err: Error) => {
      this.log.warn(`Failed to compute the next-block min fee for tx admission`, err);
      return undefined;
    });
    if (quote) {
      return quote.fees;
    }
    this.log.verbose(`Admitting txs against the L1-forward min fee: the next block's fee is unavailable`);
    return await this.feeProvider.getCurrentMinFees();
  }

  public getConfig(): Promise<AztecNodeAdminConfig> {
    const keys = AztecNodeAdminConfigSchema.omit({ logLevel: true }).keyof().options;
    return Promise.resolve({ ...pick(this.config, ...keys), logLevel: getLogLevel() });
  }

  public async setConfig({ logLevel, ...config }: Partial<AztecNodeAdminConfig>): Promise<void> {
    if (logLevel !== undefined && !isValidLogLevelSpec(logLevel)) {
      throw new BadRequestError(`Invalid log level spec: ${logLevel}`);
    }
    const newConfig = { ...this.config, ...config };
    // If the sequencer is currently paused via pauseSequencer(), record the caller's desired
    // minTxsPerBlock as the restore value (so resumeSequencer applies it) and keep the freeze
    // (MAX_SAFE_INTEGER) applied to the underlying sequencer. Without this guard, forwarding
    // the new minTxsPerBlock to the sequencer would silently unpause block production while
    // pauseSequencer() still considers it paused.
    const sequencerUpdate = { ...config };
    if (this.sequencerPausedMinTxsPerBlock !== undefined && sequencerUpdate.minTxsPerBlock !== undefined) {
      this.sequencerPausedMinTxsPerBlock = sequencerUpdate.minTxsPerBlock;
      delete sequencerUpdate.minTxsPerBlock;
    }
    this.sequencer?.updateConfig(sequencerUpdate);
    this.automineSequencer?.updateConfig(sequencerUpdate);
    this.slasherClient?.updateConfig(config);
    this.validatorsSentinel?.updateConfig(config);
    await this.p2pClient.updateP2PConfig(config);
    const archiver = this.blockSource as Archiver;
    if ('updateConfig' in archiver) {
      archiver.updateConfig(config);
    }
    if (newConfig.realProofs !== this.config.realProofs) {
      await Promise.all([tryStop(this.peerProofVerifier), tryStop(this.rpcProofVerifier)]);
      if (newConfig.realProofs) {
        this.peerProofVerifier = await SelfHealingChonkVerifier.new(newConfig, newConfig.bbChonkVerifyMaxBatch, 'peer');
        const rpcVerifier = await BBCircuitVerifier.new(newConfig);
        this.rpcProofVerifier = new QueuedIVCVerifier(rpcVerifier, newConfig.numConcurrentIVCVerifiers);
      } else {
        this.peerProofVerifier = new TestCircuitVerifier();
        this.rpcProofVerifier = new TestCircuitVerifier();
      }
    }

    if (logLevel !== undefined) {
      setLogLevel(logLevel);
    }
    this.config = newConfig;
  }

  public getProtocolContractAddresses(): Promise<ProtocolContractAddresses> {
    return Promise.resolve({
      classRegistry: ProtocolContractAddress.ContractClassRegistry,
      feeJuice: ProtocolContractAddress.FeeJuice,
      instanceRegistry: ProtocolContractAddress.ContractInstanceRegistry,
      multiCallEntrypoint: LatestStandardContractAddress.MultiCallEntrypoint,
    });
  }

  public registerContractFunctionSignatures(signatures: string[]): Promise<void> {
    return this.contractDataSource.registerContractFunctionSignatures(signatures);
  }

  public getValidatorsStats(): Promise<ValidatorsStats> {
    return this.validatorsSentinel?.computeStats() ?? Promise.resolve({ stats: {}, slotWindow: 0 });
  }

  public getValidatorStats(
    validatorAddress: EthAddress,
    fromSlot?: SlotNumber,
    toSlot?: SlotNumber,
  ): Promise<SingleValidatorStats | undefined> {
    return this.validatorsSentinel?.getValidatorStats(validatorAddress, fromSlot, toSlot) ?? Promise.resolve(undefined);
  }

  /** Returns validator stats in input order, with null entries when statistics are unavailable. */
  public getValidatorStatsBatch(
    validatorAddresses: EthAddress[],
    fromSlot?: SlotNumber,
    toSlot?: SlotNumber,
  ): Promise<(SingleValidatorStats | null)[]> {
    return (
      this.validatorsSentinel?.getValidatorStatsBatch(validatorAddresses, fromSlot, toSlot) ??
      Promise.resolve(validatorAddresses.map(() => null))
    );
  }

  public getSnapshotUploadStatus(operationId: string): Promise<SnapshotUploadStatus> {
    return Promise.resolve(this.snapshotUploads.get(operationId));
  }

  public async startSnapshotUpload(location: string, operationId = randomUUID()): Promise<void> {
    if (this.snapshotUploads.checkExisting(operationId, location)) {
      return;
    }
    // Note that we are forcefully casting the blocksource as an archiver
    // We break support for archiver running remotely to the node
    const archiver = this.blockSource as Archiver;
    if (!('backupTo' in archiver)) {
      this.metrics.recordSnapshotError();
      throw new Error('Archiver implementation does not support backups. Cannot generate snapshot.');
    }

    // Test that the archiver has done an initial sync.
    if (!archiver.isInitialSyncComplete()) {
      this.metrics.recordSnapshotError();
      throw new Error(`Archiver initial sync not complete. Cannot start snapshot.`);
    }

    // And it has an L2 block hash
    const l2BlockHash = await archiver.getL2Tips().then(tips => tips.proposed.hash);
    if (!l2BlockHash) {
      this.metrics.recordSnapshotError();
      throw new Error(`Archiver has no latest L2 block hash downloaded. Cannot start snapshot.`);
    }

    try {
      this.snapshotUploads.start(operationId, location, async () => {
        const timer = new Timer();
        try {
          // Reject an unusable location before pausing sync and copying the databases.
          const store = await createFileStore(location);
          await using snapshot = await captureSnapshot(archiver, this.worldStateSynchronizer, this.config, this.log);
          this.snapshotUploads.markUploading(operationId);
          await snapshot.upload(store);
        } catch (err) {
          this.metrics.recordSnapshotError();
          this.log.error('Error uploading snapshot', { operationId, location, err });
          throw err;
        }
        this.metrics.recordSnapshot(timer.ms());
      });
    } catch (err) {
      this.metrics.recordSnapshotError();
      throw err;
    }
  }

  public async rollbackTo(targetBlock: BlockNumber, force?: boolean, resumeSync = true): Promise<void> {
    const archiver = this.blockSource as Archiver;
    if (!('rollbackTo' in archiver)) {
      throw new Error('Archiver implementation does not support rollbacks.');
    }

    const finalizedBlock = await archiver.getL2Tips().then(tips => tips.finalized.block.number);
    if (targetBlock < finalizedBlock) {
      if (force) {
        this.log.warn(`Clearing world state database to allow rolling back behind finalized block ${finalizedBlock}`);
        await this.worldStateSynchronizer.clear();
        await this.p2pClient.clear();
      } else {
        throw new Error(`Cannot rollback to block ${targetBlock} as it is before finalized ${finalizedBlock}`);
      }
    }

    try {
      this.log.info(`Pausing archiver and world state sync to start rollback`);
      await archiver.stop();
      await this.worldStateSynchronizer.stopSync();
      const currentBlock = await archiver.getBlockNumber();
      const blocksToUnwind = currentBlock - targetBlock;
      this.log.info(`Unwinding ${count(blocksToUnwind, 'block')} from L2 block ${currentBlock} to ${targetBlock}`);
      await archiver.rollbackTo(targetBlock);
      this.log.info(`Unwinding complete.`);
    } catch (err) {
      this.log.error(`Error during rollback`, err);
      throw err;
    } finally {
      if (resumeSync) {
        this.log.info(`Resuming world state and archiver sync.`);
        this.worldStateSynchronizer.resumeSync();
        archiver.resume();
      } else {
        this.log.info(`Sync left paused after rollback (resumeSync=false).`);
      }
    }
  }

  public async pauseSync(): Promise<void> {
    this.log.info(`Pausing archiver and world state sync`);
    await (this.blockSource as Archiver).stop();
    await this.worldStateSynchronizer.stopSync();
  }

  public resumeSync(): Promise<void> {
    this.log.info(`Resuming world state and archiver sync.`);
    this.worldStateSynchronizer.resumeSync();
    (this.blockSource as Archiver).resume();
    return Promise.resolve();
  }

  public pauseSequencer(): Promise<void> {
    if (this.automineSequencer) {
      this.automineSequencer.pause();
      return Promise.resolve();
    }
    if (this.sequencer) {
      if (this.sequencerPausedMinTxsPerBlock === undefined) {
        this.sequencerPausedMinTxsPerBlock = this.sequencer.getSequencer().getConfig().minTxsPerBlock ?? 0;
        this.sequencer.updateConfig({ minTxsPerBlock: Number.MAX_SAFE_INTEGER });
        this.log.info(`Sequencer paused (minTxsPerBlock set to MAX_SAFE_INTEGER)`, {
          previousMinTxsPerBlock: this.sequencerPausedMinTxsPerBlock,
        });
      }
      return Promise.resolve();
    }
    throw new BadRequestError('Cannot pause sequencer: no sequencer is running');
  }

  public resumeSequencer(): Promise<void> {
    if (this.automineSequencer) {
      this.automineSequencer.resume();
      return Promise.resolve();
    }
    if (this.sequencer) {
      if (this.sequencerPausedMinTxsPerBlock !== undefined) {
        const restored = this.sequencerPausedMinTxsPerBlock;
        this.sequencerPausedMinTxsPerBlock = undefined;
        this.sequencer.updateConfig({ minTxsPerBlock: restored });
        this.log.info(`Sequencer resumed (minTxsPerBlock restored)`, { minTxsPerBlock: restored });
      }
      return Promise.resolve();
    }
    throw new BadRequestError('Cannot resume sequencer: no sequencer is running');
  }

  public getSlashOffenses(round: bigint | 'all' | 'current'): Promise<Offense[]> {
    if (!this.slasherClient) {
      throw new Error(`Slasher client not enabled`);
    }
    if (round === 'all') {
      return this.slasherClient.getOffenses();
    } else {
      return this.slasherClient.gatherOffensesForRound(round === 'current' ? undefined : BigInt(round));
    }
  }

  public async reloadKeystore(): Promise<void> {
    if (!this.config.keyStoreDirectory?.length) {
      throw new BadRequestError(
        'Cannot reload keystore: node is not using a file-based keystore. ' +
          'Set KEY_STORE_DIRECTORY to use file-based keystores.',
      );
    }
    if (!this.validatorClient) {
      throw new BadRequestError('Cannot reload keystore: validator is not enabled.');
    }

    this.log.info('Reloading keystore from disk');

    // Build and validate a fresh candidate with the same resolver before mutating any live state.
    let files: KeyStore[];
    try {
      files = loadKeystores(this.config.keyStoreDirectory);
    } catch (err) {
      if (err instanceof KeyStoreLoadError) {
        this.log.warn('Failed to load keystore file', { filePath: err.filePath });
        throw new BadRequestError('Cannot reload keystore: invalid keystore file. Check the node log for its path.');
      }
      throw err;
    }

    let newManager: KeystoreManager;
    let candidateSnapshot: PublisherSenderSnapshot;
    try {
      newManager = new KeystoreManager(mergeKeystores(files));
      newManager.validateResolvedUniqueAttesterAddresses();
      const roles = { validators: true, prover: !!this.proverNode };
      const accounts = newManager.createPublisherAccounts(roles);
      validateKeystoreSettings(this.config, newManager, accounts, roles);
      candidateSnapshot = accounts.snapshot;
    } catch (err) {
      // Merge and account conflicts identify public addresses. Parser and decryption errors can contain secrets.
      if (err instanceof KeyStoreLoadError || err instanceof KeystoreConflictError) {
        throw new BadRequestError(`Cannot reload keystore: ${err.message}`);
      }
      if (err instanceof KeystoreError) {
        if (err.filePath) {
          this.log.warn('Failed to load encrypted keystore', { filePath: err.filePath });
          throw new BadRequestError(
            'Cannot reload keystore: check the encrypted key file and password. See the node log for its path.',
          );
        }
        throw new BadRequestError('Cannot reload keystore: check account keys and remote signer settings.');
      }
      throw err;
    }

    await newManager.validateSigners({
      validators: true,
      prover: !!this.proverNode,
      slasher: true,
    });
    ValidatorClient.validateKeyStoreConfiguration(newManager, this.log);
    this.relayer?.validateReloadedKeyStore(newManager);

    const startup = this.startupSenderSnapshot;
    if (startup) {
      if (!isDeepStrictEqual(candidateSnapshot.fundingAssignments, startup.fundingAssignments)) {
        throw new BadRequestError(
          'Cannot reload keystore: publisher funding assignments changed. Restart the node to apply this change.',
        );
      }

      for (const [address, candidateSource] of candidateSnapshot.senderSources) {
        const startupSource = startup.senderSources.get(address);
        if (startupSource !== undefined && startupSource !== candidateSource) {
          throw new BadRequestError(
            `Cannot reload keystore: signing settings changed for active sender ${address}. Restart the node to apply this change.`,
          );
        }
      }

      if (!isDeepStrictEqual(candidateSnapshot.proverPublishers, startup.proverPublishers)) {
        throw new BadRequestError(
          'Cannot reload keystore: prover publisher configuration changed. Restart the node to apply this change.',
        );
      }

      // Validate that every validator's publisher keys overlap with the L1 signers
      // that were initialized at startup. Publishers cannot be hot-reloaded, so a
      // validator with a publisher key that doesn't match any existing L1 signer
      // would silently fail on every proposer slot.
      if (this.sequencer) {
        const newAdapter = NodeKeystoreAdapter.fromKeyStoreManager(newManager);
        for (const attester of newAdapter.getAttesterAddresses()) {
          const pubs = newAdapter.getPublisherAddresses(attester);
          if (pubs.length > 0 && !pubs.some(p => startup.validatorPublishers.has(p.toString().toLowerCase()))) {
            throw new BadRequestError(
              `Cannot reload keystore: validator ${attester} has publisher keys ` +
                `[${pubs.map(p => p.toString()).join(', ')}] but none match the L1 signers initialized at startup ` +
                `[${[...startup.validatorPublishers].join(', ')}]. Publishers cannot be hot-reloaded — ` +
                `use an existing publisher key or restart the node.`,
            );
          }
        }
      }
    }

    // Build adapters for old and new keystores to compute diff
    const newAdapter = NodeKeystoreAdapter.fromKeyStoreManager(newManager);
    const newAddresses = newAdapter.getAttesterAddresses();
    const oldAddresses = this.keyStoreManager
      ? NodeKeystoreAdapter.fromKeyStoreManager(this.keyStoreManager).getAttesterAddresses()
      : [];

    const oldSet = new Set(oldAddresses.map(a => a.toString()));
    const newSet = new Set(newAddresses.map(a => a.toString()));
    const added = newAddresses.filter(a => !oldSet.has(a.toString()));
    const removed = oldAddresses.filter(a => !newSet.has(a.toString()));

    if (added.length > 0) {
      this.log.info(`Keystore reload: adding attester keys: ${added.map(a => a.toString()).join(', ')}`);
    }
    if (removed.length > 0) {
      this.log.info(`Keystore reload: removing attester keys: ${removed.map(a => a.toString()).join(', ')}`);
    }
    if (added.length === 0 && removed.length === 0) {
      this.log.info('Keystore reload: attester keys unchanged');
    }

    // Update the validator client (coinbase, feeRecipient, attester keys)
    this.validatorClient.reloadKeystore(newManager);

    // Update the publisher factory's keystore so newly-added validators
    // can be matched to existing publisher keys when proposing blocks.
    if (this.sequencer) {
      this.sequencer.updatePublisherNodeKeyStore(newAdapter);
    }

    // Update slasher's "don't-slash-self" list with new validator addresses
    if (this.slasherClient && !this.config.slashSelfAllowed) {
      const slashValidatorsNever = unique(
        [...(this.config.slashValidatorsNever ?? []), ...newAddresses].map(a => a.toString()),
      ).map(EthAddress.fromString);
      this.slasherClient.updateConfig({ slashValidatorsNever });
    }

    this.keyStoreManager = newManager;
    this.log.info('Keystore reloaded: coinbase, feeRecipient, and attester keys updated');
  }

  public async mineBlock(): Promise<void> {
    if (this.automineSequencer) {
      await this.automineSequencer.buildEmptyBlock();
      return;
    }
    if (!this.sequencer) {
      throw new BadRequestError('Cannot mine block: no sequencer is running');
    }

    const currentBlockNumber = await this.getBlockNumber();

    // Use slot duration + 50% buffer as the timeout so this works on running networks too
    const { slotDuration } = await this.blockSource.getL1Constants();
    const timeoutSeconds = Math.ceil(slotDuration * 1.5);

    // Temporarily set minTxsPerBlock to 0 so the sequencer produces a block even with no txs
    const originalMinTxsPerBlock = this.sequencer.getSequencer().getConfig().minTxsPerBlock;
    this.sequencer.updateConfig({ minTxsPerBlock: 0 });

    try {
      // Trigger the sequencer to produce a block immediately
      void this.sequencer.trigger();

      // Wait for the new L2 block to appear
      await retryUntil(
        async () => {
          const newBlockNumber = await this.getBlockNumber();
          return newBlockNumber > currentBlockNumber ? true : undefined;
        },
        'mineBlock',
        timeoutSeconds,
        0.1,
      );
    } finally {
      this.sequencer.updateConfig({ minTxsPerBlock: originalMinTxsPerBlock });
    }
  }

  public async prove(upToCheckpoint?: CheckpointNumber): Promise<CheckpointNumber> {
    if (!this.automineSequencer) {
      throw new BadRequestError('Cannot prove checkpoint: no automine sequencer is running');
    }
    return await this.automineSequencer.prove(upToCheckpoint);
  }

  public async warpL2TimeAtLeastTo(targetTimestamp: number): Promise<void> {
    if (!this.automineSequencer) {
      throw new BadRequestError('Cannot warp L2 time: no automine sequencer is running');
    }
    await this.automineSequencer.warpTo(targetTimestamp);
  }

  public async warpL2TimeAtLeastBy(duration: number): Promise<void> {
    if (!this.automineSequencer) {
      throw new BadRequestError('Cannot warp L2 time: no automine sequencer is running');
    }
    await this.automineSequencer.warpBy(duration);
  }

  /**
   * Returns a committed world-state view at `block`, driving sync first. Delegates to
   * {@link NodeWorldStateQueries.getWorldState}; kept as a protected method so subclasses and tests can
   * exercise the node's block-resolution and reorg-aware sync behavior.
   */
  protected getWorldState(block: BlockParameter) {
    return this.worldStateQueries.getWorldState(block);
  }
}
