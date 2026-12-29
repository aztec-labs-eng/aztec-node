import { createArchiver } from '@aztec-labs/archiver';
import { BBCircuitVerifier, QueuedIVCVerifier, SelfHealingChonkVerifier } from '@aztec-labs/bb-prover';
import { TestCircuitVerifier } from '@aztec-labs/bb-prover/test';
import { createBlobClientWithFileStores } from '@aztec-labs/blob-client/client';
import { Blob, getKzg } from '@aztec-labs/blob-lib';
import { EpochCache } from '@aztec-labs/epoch-cache';
import { BaseFeeHistory } from '@aztec-labs/ethereum/base-fee-history';
import { createEthereumChain } from '@aztec-labs/ethereum/chain';
import { getPublicClient, makeL1HttpTransport } from '@aztec-labs/ethereum/client';
import { InboxContract, RegistryContract, RollupContract } from '@aztec-labs/ethereum/contracts';
import { pickL1ContractAddresses } from '@aztec-labs/ethereum/l1-contract-addresses';
import type { ViemPublicClient, ViemPublicDebugClient } from '@aztec-labs/ethereum/types';
import { compactArray } from '@aztec-labs/foundation/collection';
import { getEnv } from '@aztec-labs/foundation/config/env';
import { type Logger, createLogger } from '@aztec-labs/foundation/log';
import { DateProvider } from '@aztec-labs/foundation/timer';
import { type KeyStore, KeystoreManager, loadKeystores, mergeKeystores } from '@aztec-labs/node-keystore';
import { trySnapshotSync } from '@aztec-labs/node-lib/actions';
import { createForwarderL1TxUtilsFromSigners, createL1TxUtilsFromSigners } from '@aztec-labs/node-lib/factories';
import { L1BuilderMetrics } from '@aztec-labs/node-lib/metrics';
import { type P2PClientDeps, createP2PClient } from '@aztec-labs/p2p';
import {
  type ProverNode,
  type ProverNodeDeps,
  createProverNode,
  describeProofRoutes,
  getInactiveProofSettings,
  resolveProofOffers,
  resolveProofRoutes,
} from '@aztec-labs/prover-node';
import { countIgnoredPublisherKeys, createKeyStoreForProver } from '@aztec-labs/prover-node/config';
import type { RelayManifest } from '@aztec-labs/relay-lib';
import {
  type PendingTxSource,
  PrivateRpcIdentity,
  type RelayerService,
  SentTransactions,
  createRelayer,
  getInactiveIdentitySettings,
  getRelayerWork,
  loadBuilders,
  resolvePrivateRpcIdentityConfig,
  resolveRelayerSettings,
  resolveRelayerVault,
} from '@aztec-labs/relayer';
import { createKeyStoreForRelayer } from '@aztec-labs/relayer/config';
import {
  type CheckpointProposalJobTestHooks,
  FeeProviderImpl,
  GlobalVariableBuilder,
  SequencerClient,
  type SequencerPublisher,
} from '@aztec-labs/sequencer-client';
import { type AutomineSequencer, createAutomineSequencer } from '@aztec-labs/sequencer-client/automine';
import { AvmSimulatorPool } from '@aztec-labs/simulator/server';
import {
  AttestationsBlockWatcher,
  AttestedInvalidProposalWatcher,
  BroadcastedProposalWatcher,
  CheckpointEquivocationWatcher,
  DataWithholdingWatcher,
  type SlasherClientInterface,
  type Watcher,
  createSlasher,
} from '@aztec-labs/slasher';
import { CheckpointReexecutionTracker } from '@aztec-labs/stdlib/checkpoint';
import { RollupFeeConfigTracker } from '@aztec-labs/stdlib/gas';
import { type ClientProtocolCircuitVerifier, tryStop } from '@aztec-labs/stdlib/interfaces/server';
import { type DebugLogStore, InMemoryDebugLogStore, NullDebugLogStore } from '@aztec-labs/stdlib/logs';
import { getPackageVersion } from '@aztec-labs/stdlib/update-checker';
import type { GenesisData } from '@aztec-labs/stdlib/world-state';
import { type TelemetryClient, getTelemetryClient } from '@aztec-labs/telemetry-client';
import {
  type BlockProposalObservers,
  FullNodeCheckpointsBuilder as CheckpointsBuilder,
  FullNodeCheckpointsBuilder,
  NodeKeystoreAdapter,
  type ProposalHandler,
  ValidatorClient,
  createProposalHandler,
  createValidatorClient,
} from '@aztec-labs/validator-client';
import type { SlashingProtectionDatabase } from '@aztec-labs/validator-ha-signer/types';
import { createWorldState, createWorldStateSynchronizer } from '@aztec-labs/world-state';
import { createPublicClient } from 'viem';

import {
  type AztecNodeConfig,
  createKeyStoreForValidator,
  resolveNodeWorldStateHistoryRetention,
} from './aztec-node/config.js';
import { AdmissionMinFeesProvider, NextBlockFeeCache, NextBlockPredictor } from './aztec-node/next_block/index.js';
import { NodePublicCallsSimulator } from './aztec-node/node_public_calls_simulator.js';
import { AztecNodeService } from './aztec-node/server.js';
import { NodeWorldStateQueries } from './modules/node_world_state_queries.js';
import { RelayPricesProvider } from './modules/relay_prices.js';
import { UnseenBlockHoldOff } from './modules/unseen_block_hold_off.js';
import { createPublisherFunder, resolvePublisherFunding } from './publisher_funding.js';
import { createSentinel } from './sentinel/factory.js';

/** Dependencies that can be injected when creating a node, mostly to override defaults in tests. */
export interface CreateAztecNodeDeps {
  telemetry?: TelemetryClient;
  logger?: Logger;
  publisher?: SequencerPublisher;
  dateProvider?: DateProvider;
  p2pClientDeps?: P2PClientDeps;
  proverNodeDeps?: Partial<ProverNodeDeps>;
  slashingProtectionDb?: SlashingProtectionDatabase;
  /**
   * Test-only hooks into checkpoint building, threaded to the sequencer as a dependency. Kept off
   * {@link AztecNodeConfig} so nothing serialized or exposed over RPC can reach them.
   */
  checkpointProposalJobTestHooks?: CheckpointProposalJobTestHooks;
  /**
   * Test-only observations of this node's block-proposal handling, threaded to the proposal handler as a
   * dependency. Kept off {@link AztecNodeConfig} for the same reason, and purely reporting: they never change a
   * verdict.
   */
  blockProposalObservers?: BlockProposalObservers;
  /** Deployments whose vault is the default of a relayer. Defaults to those of this release. */
  defaultRelayDeployments?: readonly RelayManifest[];
}

/** Options controlling which subsystems are started when creating a node. */
export interface CreateAztecNodeOptions {
  genesis?: GenesisData;
  dontStartSequencer?: boolean;
  dontStartProverNode?: boolean;
}

/**
 * Initializes the Aztec Node, waiting for its components to sync.
 * @param inputConfig - The configuration to be used by the aztec node.
 * @returns A fully synced Aztec Node for use in development/testing.
 */
export async function createAztecNodeService(
  inputConfig: AztecNodeConfig,
  deps: CreateAztecNodeDeps = {},
  options: CreateAztecNodeOptions = {},
): Promise<AztecNodeService> {
  const config = { ...inputConfig }; // Copy the config so we dont mutate the input object
  const log = deps.logger ?? createLogger('node');

  // Initialise the bb.js sync WASM singleton here, before any subsystem runs.
  const { BarretenbergSync } = await import('@aztec-foundation/bb.js');
  await BarretenbergSync.initSingleton();

  // Warm the KZG trusted-setup singleton before any subsystem runs. getKzg() synchronously builds
  // its precomputation tables on first use (~2s locally, blocking the event loop; 12-15s under
  // production CPU limits). If that first use is instead the archiver reconstructing blobs or the
  // proposal handler uploading them, the stalled loop overruns the gossipsub mcache window and
  // attestation forwarding is skipped. Paying it here keeps it off the gossip path. Idempotent, so
  // it is a no-op for sequencers (warmed in Sequencer.init) and for tests that pre-warm via
  // warmBlobKzg.
  getKzg(log);

  const packageVersion = getPackageVersion();
  const telemetry = deps.telemetry ?? getTelemetryClient();
  const dateProvider = deps.dateProvider ?? new DateProvider();
  const ethereumChain = createEthereumChain(config.l1RpcUrls, config.l1ChainId);

  // Build a key store from file if given or from environment otherwise.
  // We keep the raw KeyStore available so we can merge with prover keys if enableProverNode is set.
  let keyStoreManager: KeystoreManager | undefined;
  const keyStoreProvided = config.keyStoreDirectory !== undefined && config.keyStoreDirectory.length > 0;
  if (keyStoreProvided) {
    const keyStores = loadKeystores(config.keyStoreDirectory!);
    keyStoreManager = new KeystoreManager(mergeKeystores(keyStores));
  } else {
    const rawKeyStores: KeyStore[] = [];
    const validatorKeyStore = createKeyStoreForValidator(config);
    if (validatorKeyStore) {
      rawKeyStores.push(validatorKeyStore);
    }
    if (config.enableProverNode) {
      const proverKeyStore = createKeyStoreForProver(config);
      if (proverKeyStore) {
        rawKeyStores.push(proverKeyStore);
      }
      const ignoredKeys = countIgnoredPublisherKeys(config);
      if (ignoredKeys > 0) {
        log.warn(
          `The prover only uses the first key in PROVER_PUBLISHER_PRIVATE_KEYS, and ignores the other ${ignoredKeys}. Set ` +
            'PROVER_ID to the address that gets its rewards to use all of them.',
        );
      }
    }
    const relayerKeyStore = createKeyStoreForRelayer(config);
    if (relayerKeyStore) {
      rawKeyStores.push(relayerKeyStore);
    }
    if (rawKeyStores.length > 0) {
      keyStoreManager = new KeystoreManager(rawKeyStores.length === 1 ? rawKeyStores[0] : mergeKeystores(rawKeyStores));
    }
  }

  // Fails on settings that the operator has to fix. Later, only the stores of the relayer can keep the node from starting.
  const proofRoutes = config.enableProverNode
    ? resolveProofRoutes(config, { hasFastProofs: getRelayerWork(config.relayerMode).provesForTips })
    : undefined;
  const builders = await loadBuilders(config, {
    sendsProofs: proofRoutes?.mandatory === 'builders' || proofRoutes?.discretionary === 'builders',
    getL1ChainId: () => getPublicClient(config).getChainId(),
    log: log.createChild('l1-builders'),
  });
  const builderMetrics = new L1BuilderMetrics(
    telemetry.getMeter('L1Builders'),
    builders.map(({ id }) => id),
  );
  const relayerSettings = resolveRelayerSettings(config, keyStoreManager, { builders, builderMetrics, dateProvider });
  const getAccounts = () => keyStoreManager?.getAllAddresses() ?? [];
  const payee = relayerSettings?.payee;
  const proofOffers =
    proofRoutes &&
    resolveProofOffers(config, proofRoutes, {
      getAccounts,
      builders,
      joint: relayerSettings?.execution?.proofBundles?.transport,
      getPrivateRpcIdentity: () => privateRpcIdentity!.getAccount(),
      refundRecipient: payee,
      builderMetrics,
      dateProvider,
    });
  const executionRoute = relayerSettings?.execution?.sender.route;
  const identityConfig = resolvePrivateRpcIdentityConfig(config, {
    urls: compactArray([
      executionRoute?.type === 'protect' ? executionRoute.url : undefined,
      proofRoutes?.privateRpc?.url,
    ]),
    payee,
    getAccounts,
  });
  const privateRpcIdentity =
    identityConfig &&
    new PrivateRpcIdentity({ ...identityConfig, dateProvider, log: log.createChild('private-rpc-identity') });
  await privateRpcIdentity?.load();
  if (proofRoutes) {
    describeProofRoutes(config, proofRoutes, proofOffers).forEach(({ level, message }) => log[level](message));
  }
  const inactiveSettings = [
    ...(proofRoutes ? getInactiveProofSettings(config, proofRoutes, proofOffers) : []),
    ...getInactiveIdentitySettings(config, identityConfig),
  ];
  if (inactiveSettings.length > 0) {
    log.info(`These settings do nothing with the others, and can stay: ${inactiveSettings.join(', ')}`);
  }
  const sentTransactions =
    relayerSettings?.accounting &&
    new SentTransactions(relayerSettings.accounting.accounts, log.createChild('relayer:sent-transactions'));

  const publisherFunding = resolvePublisherFunding(config, keyStoreManager, {
    hasRelayer: relayerSettings !== undefined,
    log,
  });

  await keyStoreManager?.validateSigners();

  // If we are a validator, verify our configuration before doing too much more.
  if (!config.disableValidator) {
    if (keyStoreManager === undefined || keyStoreManager.hasOnlyRelayer()) {
      throw new Error('Failed to create key store, a requirement for running a validator');
    }
    if (!keyStoreProvided && getEnv().NODE_ENV !== 'test') {
      log.warn("Keystore created from env: it's recommended to use a file-based key store for production");
    }
    ValidatorClient.validateKeyStoreConfiguration(keyStoreManager, log);
  }

  // validate that the actual chain id matches that specified in configuration
  if (config.l1ChainId !== ethereumChain.chainInfo.id) {
    throw new Error(
      `RPC URL configured for chain id ${ethereumChain.chainInfo.id} but expected id ${config.l1ChainId}`,
    );
  }

  // Track started resources so we can clean up on partial failure during node creation. Each L1 RPC grader goes in as
  // soon as its transport starts it, so a failure building the next one does not leave it running.
  const started: { stop?(): Promise<void> | void }[] = [];
  if (sentTransactions) {
    // The first one is the last to stop, after everything that sends transactions.
    started.push(sentTransactions);
  }
  const l1RpcGraders: { stop(): Promise<void> }[] = [];
  const makeL1Client = (urls: string[], graderName: string): ViemPublicClient => {
    const transport = makeL1HttpTransport(urls, {
      timeout: config.l1HttpTimeoutMS,
      grader: { config, chainId: config.l1ChainId, logger: log.createChild(graderName) },
    });
    if (transport.grader) {
      l1RpcGraders.push(transport.grader);
      started.push(transport.grader);
    }
    return createPublicClient({
      chain: ethereumChain.chainInfo,
      transport,
      pollingInterval: config.viemPollingIntervalMS,
    });
  };

  try {
    // The one L1 public client of this process. Every module the node builds below reads from and sends to L1 through
    // it, rather than building its own from the L1 RPC URLs.
    const publicClient = makeL1Client(config.l1RpcUrls, 'l1-rpc-grader');
    // The archiver traces L1 txs over the debug RPC URLs when there are any, since the regular ones may not serve debug
    // or trace calls.
    const debugClient = (
      config.l1DebugRpcUrls.length > 0 ? makeL1Client(config.l1DebugRpcUrls, 'l1-debug-rpc-grader') : publicClient
    ) as ViemPublicDebugClient;

    const l1ContractsAddresses = await RegistryContract.collectAddresses(
      publicClient,
      config.registryAddress,
      config.rollupVersion ?? 'canonical',
    );

    Object.assign(config, l1ContractsAddresses);

    const rollupContract = new RollupContract(publicClient, config.rollupAddress.toString());
    // Read-only Inbox handle: proposal validation confirms a checkpoint's final message position against the live
    // bucket ring before accepting it, so every node needs one, validator or not.
    const inboxContract = new InboxContract(publicClient, config.inboxAddress);
    const [l1GenesisTime, slotDuration, epochDuration, rollupVersionFromRollup] = await Promise.all([
      rollupContract.getL1GenesisTime(),
      rollupContract.getSlotDuration(),
      rollupContract.getEpochDuration(),
      rollupContract.getVersion(),
    ] as const);

    config.rollupVersion ??= Number(rollupVersionFromRollup);

    if (config.rollupVersion !== Number(rollupVersionFromRollup)) {
      log.warn(
        `Registry looked up and returned a rollup with version (${config.rollupVersion}), but this does not match with version detected from the rollup directly: (${rollupVersionFromRollup}).`,
      );
    }

    // The relayer and the prover next to it have to use the same vault. Without a relayer, the prover only has one if the
    // operator set it.
    const relayerVault =
      relayerSettings &&
      resolveRelayerVault(
        config,
        relayerSettings.payee,
        { l1ChainId: config.l1ChainId, rollup: config.rollupAddress, rollupVersion: config.rollupVersion },
        deps.defaultRelayDeployments,
      );

    const proofSubmissionEpochs = config.enableProverNode ? await rollupContract.getProofSubmissionEpochs() : undefined;
    // Snapshot sync and world-state creation below read the resolved policy, so this must run before either.
    const configuredHistoryRetention = config.worldStateHistoryRetention;
    config.worldStateHistoryRetention = resolveNodeWorldStateHistoryRetention(
      configuredHistoryRetention,
      proofSubmissionEpochs === undefined ? undefined : { proofSubmissionEpochs, epochDuration: Number(epochDuration) },
    );
    if (configuredHistoryRetention === undefined && proofSubmissionEpochs !== undefined) {
      log.info('Derived world-state history retention from the proof submission window', {
        historyRetention: config.worldStateHistoryRetention,
        proofSubmissionEpochs,
        epochDuration: Number(epochDuration),
      });
    }

    const blobClient = await createBlobClientWithFileStores(config, log.createChild('blob-client'));

    // attempt snapshot sync if possible
    await trySnapshotSync(config, publicClient, log, options.genesis);

    const epochCache = await EpochCache.create(rollupContract, config, { dateProvider });

    // Governance can change the rollup's fee settings (the mana target and limit among them) at any time, so every
    // component that needs them reads them from this tracker rather than from a copy taken at startup.
    const feeConfigTracker = await RollupFeeConfigTracker.create(rollupContract, {
      logger: log.createChild('rollup-fee-config'),
    });
    feeConfigTracker.start();
    started.push(feeConfigTracker);

    config.skipOrphanProposedBlockPruning ||= !!config.useAutomineSequencer;

    checkConfigMatchesRollup(config, {
      slotDuration: Number(slotDuration),
      epochDuration: Number(epochDuration),
    });

    // Create world-state first so we can retrieve the initial header before constructing the archiver.
    const nativeWs = await createWorldState(config, options.genesis);
    const initialHeader = nativeWs.getInitialHeader();
    const initialBlockHash = await initialHeader.hash();

    // AVM execution backend for public simulation: a pool of bb-avm-sim processes reaching the world state
    // over its IPC socket. Owned here and threaded into the public-processor consumers (node, checkpoint
    // builders, prover node); disposed on stop via the started-resources cleanup.
    log.info('WSDB ready, creating AVM simulator pool');
    const avmSimulator = await AvmSimulatorPool.spawn({
      wsdbIpcPath: nativeWs.getIpcPath(),
      logger: (msg: string) => log.debug(msg),
    });
    started.push({ stop: () => avmSimulator[Symbol.asyncDispose]() });
    const archiver = await createArchiver(
      config,
      {
        l1Client: publicClient,
        l1DebugClient: debugClient,
        blobClient,
        epochCache,
        telemetry,
        dateProvider,
        feeConfigProvider: feeConfigTracker,
      },
      { blockUntilSync: !config.skipArchiverInitialSync },
      initialHeader,
      initialBlockHash,
    );
    started.push(archiver);

    // The synchronizer takes ownership of the native world-state from here
    const worldStateSynchronizer = await createWorldStateSynchronizer(config, archiver, nativeWs, telemetry);
    started.push(worldStateSynchronizer);
    const useRealVerifiers = config.realProofs || config.debugForceTxProofVerification;
    let peerProofVerifier: ClientProtocolCircuitVerifier;
    let rpcProofVerifier: ClientProtocolCircuitVerifier;
    if (useRealVerifiers) {
      peerProofVerifier = await SelfHealingChonkVerifier.new(config, config.bbChonkVerifyMaxBatch, 'peer');
      const rpcVerifier = await BBCircuitVerifier.new(config);
      rpcProofVerifier = new QueuedIVCVerifier(rpcVerifier, config.numConcurrentIVCVerifiers);
    } else {
      peerProofVerifier = new TestCircuitVerifier(config.proverTestVerificationDelayMs);
      rpcProofVerifier = new TestCircuitVerifier(config.proverTestVerificationDelayMs);
    }
    started.push(peerProofVerifier, rpcProofVerifier);

    let debugLogStore: DebugLogStore;
    if (!config.realProofs) {
      log.warn(`Aztec node is accepting fake proofs`);

      debugLogStore = new InMemoryDebugLogStore();
      log.info(
        'Aztec node started in test mode (realProofs set to false) hence debug logs from public functions will be collected and served',
      );
    } else {
      debugLogStore = new NullDebugLogStore();
    }

    const globalVariableBuilderConfig = {
      rollupAddress: config.rollupAddress,
      ethereumSlotDuration: config.ethereumSlotDuration,
      rollupVersion: BigInt(config.rollupVersion),
      l1GenesisTime,
      slotDuration: Number(slotDuration),
    };

    const globalVariableBuilder = new GlobalVariableBuilder(publicClient, globalVariableBuilderConfig);
    const feeProvider = new FeeProviderImpl(dateProvider, publicClient, globalVariableBuilderConfig, archiver);
    await feeProvider.start();
    started.push(feeProvider);

    // Shared with the relayer, so that the node only reads the history of L1 once.
    const baseFees = new BaseFeeHistory({ client: publicClient, dateProvider, log: log.createChild('l1-base-fees') });
    const relayPrices = new RelayPricesProvider({
      client: publicClient,
      rollup: rollupContract,
      baseFees,
      minIntervalMs: config.ethereumSlotDuration * 1000,
      dateProvider,
      log: log.createChild('relay-prices'),
    });

    // One fee cache serves both the RPC-side predictor and the proposal handler, which checks a checkpoint's first
    // block against the same L1 price.
    const nextBlockLog = log.createChild('next-block-predictor');
    const nextBlockFeeCache = new NextBlockFeeCache({
      blockSource: archiver,
      globalVariableBuilder,
      rollupContract,
      epochCache,
      signatureContext: { chainId: ethereumChain.chainInfo.id, rollupAddress: config.rollupAddress },
      log: nextBlockLog.createChild('fee-cache'),
    });
    const nextBlockPredictor = new NextBlockPredictor({ feeCache: nextBlockFeeCache, log: nextBlockLog });
    nextBlockPredictor.start();
    started.push(nextBlockPredictor);

    const collectOffenses = !config.disableValidator || config.enableOffenseCollection;

    // A prover node may still be proving an epoch whose blocks have already finalized on L1. Its proof
    // submission window spans (proofSubmissionEpochs + 1) epochs, so its tx pool must keep finalized txs
    // for at least that long to re-fetch them for proving and failure upload. Operators may configure a
    // larger margin but not a smaller one.
    if (proofSubmissionEpochs !== undefined) {
      const proverRetentionFloorSlots = (proofSubmissionEpochs + 1) * Number(epochDuration);
      const configuredSlots = config.keepFinalizedTxsForSlots ?? 0;
      if (proverRetentionFloorSlots > configuredSlots) {
        log.warn(
          `Increasing keepFinalizedTxsForSlots from ${configuredSlots} to ${proverRetentionFloorSlots} ` +
            `(proof submission window of ${proofSubmissionEpochs + 1} epochs) to retain finalized txs for proving`,
        );
        config.keepFinalizedTxsForSlots = proverRetentionFloorSlots;
      }
    }

    // create the tx pool and the p2p client, which will need the l2 block source
    const p2pClient = await createP2PClient(
      config,
      archiver,
      peerProofVerifier,
      worldStateSynchronizer,
      epochCache,
      new AdmissionMinFeesProvider(nextBlockPredictor, feeProvider),
      feeConfigTracker,
      packageVersion,
      dateProvider,
      telemetry,
      deps.p2pClientDeps,
      initialBlockHash,
    );
    started.push(p2pClient);
    archiver.setCheckpointProposalPresence(p2pClient);

    // We'll accumulate sentinel watchers here
    const watchers: Watcher[] = [];

    // Create FullNodeCheckpointsBuilder for block proposal handling and tx validation.
    // Override maxTxsPerCheckpoint with the validator-specific limit if set.
    const validatorCheckpointsBuilder = new FullNodeCheckpointsBuilder(
      {
        ...config,
        l1GenesisTime,
        slotDuration: Number(slotDuration),
        maxTxsPerCheckpoint: config.validateMaxTxsPerCheckpoint,
      },
      worldStateSynchronizer,
      archiver,
      dateProvider,
      avmSimulator,
      feeConfigTracker,
      telemetry,
    );

    let validatorClient: ValidatorClient | undefined;

    // The proposal handler (validator-owned or standalone) tracks invalid-proposal/equivocation slots and
    // feeds the attested-invalid-proposal watcher, so the watcher works on non-validator nodes too.
    let proposalHandler: ProposalHandler | undefined;

    // Tracks successful checkpoint re-execution by a checkpoint proposal handler.
    const reexecutionTracker = new CheckpointReexecutionTracker();

    if (!config.disableValidator) {
      // Create validator client if required
      validatorClient = await createValidatorClient(config, {
        checkpointsBuilder: validatorCheckpointsBuilder,
        worldState: worldStateSynchronizer,
        p2pClient,
        telemetry,
        dateProvider,
        epochCache,
        blockSource: archiver,
        l1ToL2MessageSource: archiver,
        inbox: inboxContract,
        keyStoreManager,
        blobClient,
        reexecutionTracker,
        checkpointFeeSource: nextBlockFeeCache,
        slashingProtectionDb: deps.slashingProtectionDb,
        blockProposalObservers: deps.blockProposalObservers,
      });

      // If we have a validator client, register it as a source of offenses for the slasher,
      // and have it register callbacks on the p2p client *before* we start it, otherwise messages
      // like attestations or auths will fail.
      if (validatorClient) {
        watchers.push(validatorClient);

        const vc = validatorClient;
        const getValidatorAddresses = () => vc.getValidatorAddresses().map(a => a.toString());
        proposalHandler = validatorClient.getProposalHandler();
        proposalHandler.register(p2pClient, true, archiver, getValidatorAddresses);

        if (!options.dontStartSequencer) {
          await validatorClient.registerHandlers();
        }
      }
    }

    // If there's no validator client, create a ProposalHandler to handle block and checkpoint proposals
    // for monitoring or reexecution. Reexecution (default) allows us to follow the pending chain,
    // while non-reexecution is used for validating the proposals and collecting their txs.
    // Checkpoint proposals rebuild blobs if the blob client can upload blobs.
    if (!validatorClient) {
      const reexecute = !!config.alwaysReexecuteBlockProposals;
      log.info(`Setting up proposal handler` + (reexecute ? ' with reexecution of proposals' : ''));
      proposalHandler = createProposalHandler(config, {
        checkpointsBuilder: validatorCheckpointsBuilder,
        worldState: worldStateSynchronizer,
        epochCache,
        blockSource: archiver,
        l1ToL2MessageSource: archiver,
        inbox: inboxContract,
        p2pClient,
        blobClient,
        dateProvider,
        telemetry,
        reexecutionTracker,
        checkpointFeeSource: nextBlockFeeCache,
        blockProposalObservers: deps.blockProposalObservers,
      });
      proposalHandler.register(p2pClient, reexecute, archiver);
    }

    // Start world state and wait for it to sync to the archiver.
    await worldStateSynchronizer.start();

    // Start p2p. Note that it depends on world state to be running.
    await p2pClient.start();

    let dataWithholdingWatcher: DataWithholdingWatcher | undefined;
    let attestationsBlockWatcher: AttestationsBlockWatcher | undefined;
    let attestedInvalidProposalWatcher: AttestedInvalidProposalWatcher | undefined;
    let broadcastedProposalWatcher: BroadcastedProposalWatcher | undefined;
    let checkpointEquivocationWatcher: CheckpointEquivocationWatcher | undefined;

    const validatorsSentinel = await createSentinel(epochCache, archiver, p2pClient, reexecutionTracker, config);
    if (validatorsSentinel) {
      watchers.push(validatorsSentinel);
    }

    if (collectOffenses) {
      // The watcher's only evidence is the absence of gossiped txs in the local pool, so it cannot make a
      // valid claim on a node that runs no p2p stack at all. Skipped entirely rather than gated at runtime.
      if (config.p2pEnabled) {
        dataWithholdingWatcher = new DataWithholdingWatcher(
          epochCache,
          archiver,
          p2pClient.getTxProvider(),
          p2pClient,
          reexecutionTracker,
          { chainId: config.l1ChainId, rollupAddress: config.rollupAddress },
          config,
        );
        watchers.push(dataWithholdingWatcher);
      } else {
        log.verbose('Skipping data-withholding watcher since p2p is disabled');
      }

      broadcastedProposalWatcher = new BroadcastedProposalWatcher(p2pClient, archiver, archiver, epochCache, config);
      watchers.push(broadcastedProposalWatcher);

      // The proposal handler (validator-owned or standalone) is the source of invalid-proposal/equivocation
      // slots, so the watcher runs on non-validator offense collectors too.
      if (proposalHandler) {
        attestedInvalidProposalWatcher = new AttestedInvalidProposalWatcher(
          p2pClient,
          proposalHandler,
          archiver,
          epochCache,
          config,
          { log: log.createChild('attested-invalid-proposal-watcher') },
        );
        watchers.push(attestedInvalidProposalWatcher);
      }

      checkpointEquivocationWatcher = new CheckpointEquivocationWatcher(archiver, config);
      watchers.push(checkpointEquivocationWatcher);

      attestationsBlockWatcher = new AttestationsBlockWatcher(archiver, epochCache, config, log.getBindings());
      watchers.push(attestationsBlockWatcher);
    }

    const watchersToStart = compactArray([
      validatorsSentinel,
      dataWithholdingWatcher,
      attestationsBlockWatcher,
      broadcastedProposalWatcher,
      attestedInvalidProposalWatcher,
      checkpointEquivocationWatcher,
    ]);
    const startedWatchers: Watcher[] = [];
    const stopStartedWatchers = async () => {
      for (const watcher of startedWatchers) {
        await tryStop(watcher);
      }
    };

    // Start p2p-related services once the archiver has completed sync
    void archiver
      .waitForInitialSync()
      .then(async () => {
        for (const watcher of watchersToStart) {
          await watcher.start();
          startedWatchers.push(watcher);
        }
        log.info(`All p2p services started`);
      })
      .catch(err => log.error('Failed to start p2p services after archiver sync', err));
    started.push({ stop: stopStartedWatchers });

    // Validator enabled, create/start relevant service
    let sequencer: SequencerClient | undefined;
    let automineSequencer: AutomineSequencer | undefined;
    let slasherClient: SlasherClientInterface | undefined;

    // The slasher can run standalone to collect offenses for non-validators; it only writes to L1 when a
    // proposer is elected (which requires a sequencer), so running it read-only on a non-validator is safe.
    if (collectOffenses) {
      const validatorAddresses = keyStoreManager
        ? NodeKeystoreAdapter.fromKeyStoreManager(keyStoreManager).getAddresses()
        : [];

      slasherClient = await createSlasher(
        config,
        pickL1ContractAddresses(config),
        publicClient,
        watchers,
        dateProvider,
        epochCache,
        validatorAddresses,
        undefined, // logger
      );
      await slasherClient.start();
      started.push(slasherClient);
    }

    // Every role asks this one for its top-ups, so that a single sender chooses the nonces of the funding account.
    const funder =
      publisherFunding &&
      (await createPublisherFunder(publicClient, publisherFunding, config, { telemetry, dateProvider, log }));
    if (funder) {
      started.push(funder);
      await funder.start();
    }

    if (!config.disableValidator && validatorClient) {
      const l1TxUtilsDeps = {
        telemetry,
        logger: log.createChild('l1-tx-utils'),
        dateProvider,
        kzg: Blob.getViemKzgInstance(),
        observer: sentTransactions,
      };
      const l1TxUtils = config.sequencerPublisherForwarderAddress
        ? await createForwarderL1TxUtilsFromSigners(
            publicClient,
            keyStoreManager!.createAllValidatorPublisherSigners(),
            config.sequencerPublisherForwarderAddress,
            { ...config, scope: 'sequencer' },
            l1TxUtilsDeps,
          )
        : await createL1TxUtilsFromSigners(
            publicClient,
            keyStoreManager!.createAllValidatorPublisherSigners(),
            { ...config, scope: 'sequencer' },
            l1TxUtilsDeps,
          );

      // Create and start the sequencer client
      const checkpointsBuilder = new CheckpointsBuilder(
        { ...config, l1GenesisTime, slotDuration: Number(slotDuration) },
        worldStateSynchronizer,
        archiver,
        dateProvider,
        avmSimulator,
        feeConfigTracker,
        telemetry,
        debugLogStore,
      );

      if (config.useAutomineSequencer) {
        // Test-only path: deterministic, queue-driven sequencer for non-block-building e2e tests.
        // See `AUTOMINE_E2E_OPTS` in `end-to-end/src/fixtures/fixtures.ts`.
        automineSequencer = await createAutomineSequencer({
          config,
          l1TxUtils,
          funder,
          publicClient,
          rollupContract,
          epochCache,
          blobClient,
          telemetry,
          dateProvider,
          keyStoreManager: keyStoreManager!,
          validatorClient,
          checkpointsBuilder,
          globalVariableBuilder,
          worldStateSynchronizer,
          archiver,
          p2pClient,
          l1Constants: {
            l1GenesisTime,
            slotDuration: Number(slotDuration),
            ethereumSlotDuration: config.ethereumSlotDuration,
          },
          autoSettle: config.automineEnableProveEpoch,
          log,
        });
      } else {
        sequencer = await SequencerClient.new(config, {
          ...deps,
          l1Client: publicClient,
          epochCache,
          l1TxUtils,
          funder,
          validatorClient,
          p2pClient,
          worldStateSynchronizer,
          slasherClient,
          checkpointsBuilder,
          feeConfigProvider: feeConfigTracker,
          l2BlockSource: archiver,
          l1ToL2MessageSource: archiver,
          telemetry,
          dateProvider,
          blobClient,
          nodeKeyStore: keyStoreManager!,
          globalVariableBuilder,
        });
      }
    }

    if (!options.dontStartSequencer && sequencer) {
      await sequencer.start();
      started.push(sequencer);
      log.verbose(`Sequencer started`);
    } else if (sequencer) {
      log.warn(`Sequencer created but not started`);
    }

    if (!options.dontStartSequencer && automineSequencer) {
      await automineSequencer.start();
      started.push({ stop: () => automineSequencer!.stop() });
      log.verbose(`AutomineSequencer started`);
    } else if (automineSequencer) {
      log.warn(`AutomineSequencer created but not started`);
    }

    // Create prover node subsystem if enabled
    let proverNode: ProverNode | undefined;
    if (config.enableProverNode) {
      const relayerVaultAddress = relayerVault?.address ?? config.relayerVaultAddress;
      proverNode = await createProverNode(
        { ...config, relayerVaultAddress },
        {
          ...deps.proverNodeDeps,
          l1Client: publicClient,
          telemetry,
          dateProvider,
          archiver,
          worldStateSynchronizer,
          p2pClient,
          epochCache,
          blobClient,
          keyStoreManager,
          avmSimulator,
          proofOffers,
          clearsSplits: config.relayerPartialProofsExits !== 'guarded',
          l1TxObserver: sentTransactions,
          funder,
        },
      );

      if (relayerSettings) {
        proverNode.waitForProofSpendLimit();
      }
      if (!options.dontStartProverNode) {
        started.push(proverNode);
        await proverNode.start();
        log.info(`Prover node subsystem started`);
      } else {
        log.info(`Prover node subsystem created but not started`);
      }
    }

    let relayer: RelayerService | undefined;
    if (relayerSettings && relayerVault) {
      const createPendingTxSource = (): PendingTxSource => {
        const simulator = new NodePublicCallsSimulator({
          worldStateSynchronizer,
          blockSource: archiver,
          l1ToL2MessageSource: archiver,
          contractDataSource: archiver,
          predictor: nextBlockPredictor,
          epochCache,
          config,
          avmSimulator,
          telemetry,
          log: log.createChild('relayer-public-calls-simulator'),
        });
        return {
          getPendingTxHashes: () => p2pClient.getPendingTxHashes(),
          getTxStatus: txHash => p2pClient.getTxStatus(txHash),
          getTxByHashFromPool: (txHash, options) => p2pClient.getTxByHashFromPool(txHash, options),
          simulate: tx => simulator.simulate(tx),
          getSlotNow: () => epochCache.getSlotNow(),
        };
      };
      relayer = await createRelayer(
        config,
        relayerSettings,
        relayerVault,
        { ...config, rollupVersion: config.rollupVersion },
        {
          l1Client: publicClient,
          keyStoreManager: keyStoreManager!,
          blockSource: archiver,
          messageSource: archiver,
          worldState: new NodeWorldStateQueries({
            worldStateSynchronizer,
            blockSource: archiver,
            l1ToL2MessageSource: archiver,
            holdOff: new UnseenBlockHoldOff(archiver, { byNumberWaitMs: 0, byHashWaitMs: 0 }),
            log: log.createChild('relayer-world-state'),
          }),
          txSource: p2pClient,
          pendingTxSource: relayerSettings.execution?.policy.usesMempool ? createPendingTxSource() : undefined,
          provingJobs: proverNode,
          prover: proverNode,
          waitForInitialSync: () => archiver.waitForInitialSync(),
          sentTransactions,
          funder,
          baseFees,
          privateRpcIdentity,
          telemetry,
          dateProvider,
          log: log.createChild('relayer'),
        },
      );
      if (relayer.exitPlanner) {
        proverNode?.setExitPlanner(relayer.exitPlanner);
      }
      proverNode?.setPublishedProofCounter(relayer.publishedProofCounter);
      await proverNode?.setProofSpendLimit(relayer.proofSpendLimit);
      relayer.start();
      started.push(relayer);
    }

    const node = new AztecNodeService({
      config,
      p2pClient,
      blockSource: archiver,
      logsSource: archiver,
      contractDataSource: archiver,
      l1ToL2MessageSource: archiver,
      worldStateSynchronizer,
      sequencer,
      proverNode,
      relayer,
      sentTransactions,
      funder,
      slasherClient,
      validatorsSentinel,
      stopStartedWatchers,
      l1RpcGraders,
      l1ChainId: ethereumChain.chainInfo.id,
      version: config.rollupVersion,
      globalVariableBuilder,
      rollupContract,
      feeProvider,
      relayPrices,
      nextBlockPredictor,
      feeConfigProvider: feeConfigTracker,
      epochCache,
      packageVersion,
      peerProofVerifier,
      rpcProofVerifier,
      telemetry,
      log,
      blobClient,
      validatorClient,
      keyStoreManager,
      debugLogStore,
      automineSequencer,
      avmSimulator,
    });

    return node;
  } catch (err) {
    log.error('Failed during node creation, stopping started resources', err);
    for (const resource of started.reverse()) {
      await tryStop(resource);
    }
    throw err;
  }
}

/**
 * Verifies the node's configured L1 timing matches the rollup contract it is pointed at, for the fields the
 * node's own config carries. Each comparison is guarded against an undefined config value, so a config that
 * does not carry a field is not checked. Throws a single error listing every mismatch. Runs in the shared
 * startup path for every node role.
 */
function checkConfigMatchesRollup(
  config: AztecNodeConfig,
  rollup: { slotDuration: number; epochDuration: number },
): void {
  const mismatches: string[] = [];
  if (config.aztecSlotDuration !== undefined && config.aztecSlotDuration !== rollup.slotDuration) {
    mismatches.push(`aztecSlotDuration is ${config.aztecSlotDuration} but the rollup reports ${rollup.slotDuration}`);
  }
  if (config.aztecEpochDuration !== undefined && config.aztecEpochDuration !== rollup.epochDuration) {
    mismatches.push(
      `aztecEpochDuration is ${config.aztecEpochDuration} but the rollup reports ${rollup.epochDuration}`,
    );
  }
  if (mismatches.length > 0) {
    throw new Error(
      `The node's configured L1 timing does not match the rollup contract it is pointed at: ${mismatches.join('; ')}`,
    );
  }
}
