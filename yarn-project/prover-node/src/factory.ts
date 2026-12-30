import type { Archiver } from '@aztec-labs/archiver';
import type { BlobClientInterface } from '@aztec-labs/blob-client/client';
import type { EpochCacheInterface } from '@aztec-labs/epoch-cache';
import { RollupContract } from '@aztec-labs/ethereum/contracts';
import { type IL1TxObserver, L1TxUtils, defaultL1TxUtilsConfig } from '@aztec-labs/ethereum/l1-tx-utils';
import type { PublisherFunder } from '@aztec-labs/ethereum/publisher-funder';
import { PublisherManager } from '@aztec-labs/ethereum/publisher-manager';
import type { ViemPublicClient } from '@aztec-labs/ethereum/types';
import type { EpochNumber } from '@aztec-labs/foundation/branded-types';
import { pick } from '@aztec-labs/foundation/collection';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type Logger, createLogger } from '@aztec-labs/foundation/log';
import { DateProvider } from '@aztec-labs/foundation/timer';
import { KeystoreManager } from '@aztec-labs/node-keystore';
import { createL1TxUtilsFromSigners } from '@aztec-labs/node-lib/factories';
import { type ProverClientConfig, type ProverClientUserConfig, createProverClient } from '@aztec-labs/prover-client';
import { createAndStartProvingBroker } from '@aztec-labs/prover-client/broker';
import {
  type ProverPublisherConfig,
  type ProverTxSenderConfig,
  PublisherManagerMetrics,
  getPublisherConfigFromProverConfig,
} from '@aztec-labs/sequencer-client';
import type { AvmSimulator } from '@aztec-labs/simulator/server';
import { getSlotRangeForEpoch } from '@aztec-labs/stdlib/epoch-helpers';
import type {
  ITxProvider,
  ProverConfig,
  ProvingJobBroker,
  PublishedProofCounter,
  Service,
  WorldStateSynchronizer,
} from '@aztec-labs/stdlib/interfaces/server';
import { L1Metrics, type TelemetryClient, getTelemetryClient } from '@aztec-labs/telemetry-client';

import type { SpecificProverNodeConfig } from './config.js';
import { SUBMIT_EPOCH_PROOF_REFERENCE_SEND } from './gas_constants.js';
import type { WatchProposal } from './job/epoch-session.js';
import { PendingProposalWatcher, createPendingProposalClient } from './pending-proposals/index.js';
import { type ProofOffers, createPrivateProofAttempts } from './private-attempts/index.js';
import { ProverNode } from './prover-node.js';
import { ProverPublisherFactory } from './prover-publisher-factory.js';

export type ProverNodeDeps = {
  /** The process's shared L1 public client. Publishers sign with their own keys but send through it. */
  l1Client: ViemPublicClient;
  telemetry?: TelemetryClient;
  log?: Logger;
  archiver: Archiver;
  publisherFactory?: ProverPublisherFactory;
  broker?: ProvingJobBroker;
  l1TxUtils?: L1TxUtils;
  dateProvider?: DateProvider;
  worldStateSynchronizer: WorldStateSynchronizer;
  p2pClient: { getTxProvider(): ITxProvider } & Partial<Service>;
  epochCache: EpochCacheInterface;
  blobClient: BlobClientInterface;
  keyStoreManager?: KeystoreManager;
  /** AVM execution backend (simulator pool + CDB server) for public simulation. */
  avmSimulator: AvmSimulator;
  /** How to offer the proofs to private endpoints first. Without it, they are only sent the ordinary way. */
  proofOffers?: ProofOffers;
  /** Counts the proofs that L1 accepts, if the node has a relayer. */
  publishedProofCounter?: PublishedProofCounter;
  /** Is told of the L1 transactions that the prover signs. */
  l1TxObserver?: IL1TxObserver;
  /** Whether the operator runs without proofs that need their exits, which lets them go again in a later run. */
  clearsSplits?: boolean;
  /** Tops up the publishers of the prover. Whoever creates it starts and stops it. */
  funder?: PublisherFunder;
};

/** Creates a new prover node subsystem given a config and dependencies */
export async function createProverNode(
  userConfig: SpecificProverNodeConfig &
    ProverConfig &
    ProverClientUserConfig &
    ProverPublisherConfig &
    ProverTxSenderConfig & {
      /**
       * Relay vault of the node, if any: that of its relayer, or the one that the operator set. Proofs are recorded
       * there, also without a relayer. The zero address is none.
       */
      relayerVaultAddress?: EthAddress;
    },
  deps: ProverNodeDeps,
) {
  const config = { ...userConfig };
  const telemetry = deps.telemetry ?? getTelemetryClient();
  const dateProvider = deps.dateProvider ?? new DateProvider();
  const log = deps.log ?? createLogger('prover');

  const { p2pClient, archiver, keyStoreManager, worldStateSynchronizer, l1Client: publicClient } = deps;

  // Extract the prover signers from the key store and verify that we have one.
  await keyStoreManager?.validateSigners();
  const proverSigners = keyStoreManager?.createProverSigners();

  if (proverSigners === undefined) {
    throw new Error('Failed to create prover key store configuration');
  } else if (proverSigners.signers.length === 0) {
    throw new Error('No prover signers found in the key store');
  }

  log.info(`Creating prover with publishers ${proverSigners.signers.map(signer => signer.address.toString()).join()}`);

  // Only consider user provided config if it is valid
  const proverIdInUserConfig = config.proverId === undefined || config.proverId.isZero() ? undefined : config.proverId;

  // ProverId: Take from key store if provided, otherwise from user config if valid, otherwise address of first signer
  const proverId = proverSigners.id ?? proverIdInUserConfig ?? proverSigners.signers[0].address;

  // Now create the prover client configuration from this.
  const proverClientConfig: ProverClientConfig = { ...config, proverId };

  const broker = deps.broker ?? (await createAndStartProvingBroker(config, telemetry));

  const prover = await createProverClient(proverClientConfig, worldStateSynchronizer, broker, telemetry);

  const rollupContract = new RollupContract(publicClient, config.rollupAddress.toString());

  const l1TxUtils = deps.l1TxUtils
    ? [deps.l1TxUtils]
    : await createL1TxUtilsFromSigners(
        publicClient,
        proverSigners.signers,
        { ...config, scope: 'prover' },
        { telemetry, logger: log.createChild('l1-tx-utils'), dateProvider, observer: deps.l1TxObserver },
      );

  const publisherFactory =
    deps.publisherFactory ??
    new ProverPublisherFactory(config, {
      rollupContract,
      proofSubmissionTarget: config.proofSubmissionTargetAddress,
      relayProofForwarder: config.relayProofForwarderAddress,
      relayVault: config.relayerVaultAddress?.isZero() ? undefined : config.relayerVaultAddress,
      publisherManager: new PublisherManager(l1TxUtils, getPublisherConfigFromProverConfig(config), {
        bindings: log.getBindings(),
        funder: deps.funder,
        metrics: new PublisherManagerMetrics(telemetry, 'prover'),
        referenceSend: config.proverNodeDisableProofPublish ? undefined : SUBMIT_EPOCH_PROOF_REFERENCE_SEND,
      }),
      publishedProofCounter: deps.publishedProofCounter,
      telemetry,
    });

  const specificProverNodeConfig = {
    proverNodeMaxPendingJobs: config.proverNodeMaxPendingJobs,
    proverNodePollingIntervalMs: config.proverNodePollingIntervalMs,
    proverNodeMaxParallelBlocksPerEpoch: config.proverNodeMaxParallelBlocksPerEpoch,
    proverNodeFailedEpochStore: config.proverNodeFailedEpochStore,
    proverNodeEpochProvingDelayMs: config.proverNodeEpochProvingDelayMs,
    proverNodeDisableProofPublish: config.proverNodeDisableProofPublish,
    proverNodeDisableFullEpochProving: config.proverNodeDisableFullEpochProving,
    proverNodeEarlyBlockProving: config.proverNodeEarlyBlockProving,
    txGatheringTimeoutMs: config.txGatheringTimeoutMs,
    txGatheringIntervalMs: config.txGatheringIntervalMs,
    txGatheringBatchSize: config.txGatheringBatchSize,
    txGatheringMaxParallelRequestsPerNode: config.txGatheringMaxParallelRequestsPerNode,
    proofSubmissionTargetAddress: config.proofSubmissionTargetAddress,
    relayProofForwarderAddress: config.relayProofForwarderAddress,
    proverNodeProofRoute: config.proverNodeProofRoute,
    proverNodeFastProofRoute: config.proverNodeFastProofRoute,
    proverNodePrivateRpcUrl: config.proverNodePrivateRpcUrl,
    proverNodePrivateRpcFast: config.proverNodePrivateRpcFast,
    proverNodeFullProofPublicAfterBlocks: config.proverNodeFullProofPublicAfterBlocks,
    proverNodeDispatchLeadMs: config.proverNodeDispatchLeadMs,
    proverNodeMaxExitPlanningMs: config.proverNodeMaxExitPlanningMs,
    proverNodeSameBlockPublish: config.proverNodeSameBlockPublish,
  } satisfies Record<keyof SpecificProverNodeConfig, unknown> & SpecificProverNodeConfig;

  const proverNodeConfig = {
    ...specificProverNodeConfig,
    ...pick(config, 'dataDirectory', 'l1ChainId', 'rollupVersion'),
  };

  const l1Metrics = new L1Metrics(telemetry.getMeter('ProverNodeL1Metrics'), publicClient, l1TxUtils.length, 'prover');

  // Extract the shared delayer from the first L1TxUtils instance (all instances share the same delayer)
  const delayer = l1TxUtils[0]?.delayer;

  const privateAttempts = createPrivateProofAttempts(
    config,
    {
      client: publicClient,
      l1ChainId: config.l1ChainId,
      rollup: config.rollupAddress,
      offers: deps.proofOffers,
      clearsSplits: deps.clearsSplits,
      findAccount: address => publisherFactory.findAccountByAddress(address),
      getSubmissionWindowMs: async () => {
        const { proofSubmissionEpochs, epochDuration, slotDuration } = await archiver.getL1Constants();
        return proofSubmissionEpochs * epochDuration * slotDuration * 1000;
      },
      config: {
        ethereumSlotDuration: config.ethereumSlotDuration ?? defaultL1TxUtilsConfig.ethereumSlotDuration,
      },
      dateProvider,
      telemetry,
      log: log.createChild('private-proof-attempts'),
    },
    log.getBindings(),
  );

  const watchProposal = await createWatchProposal(config, deps);

  return new ProverNode(
    prover,
    publisherFactory,
    archiver,
    archiver,
    archiver,
    worldStateSynchronizer,
    p2pClient,
    rollupContract,
    l1Metrics,
    deps.avmSimulator,
    proverNodeConfig,
    telemetry,
    delayer,
    dateProvider,
    privateAttempts,
    watchProposal,
  );
}

/**
 * Returns what looks for the pending proposals of checkpoints, or undefined unless the operator wants proofs in the same
 * block as them. It has its own L1 client, whose limits keep a slow or dishonest L1 node from costing more than the chance.
 */
export async function createWatchProposal(
  config: Pick<SpecificProverNodeConfig, 'proverNodeSameBlockPublish'> & {
    l1RpcUrls: string[];
    l1ChainId: number;
    rollupAddress: EthAddress;
  },
  {
    archiver,
    epochCache,
    proofOffers,
  }: Pick<ProverNodeDeps, 'epochCache' | 'proofOffers'> & {
    archiver: Pick<Archiver, 'getL1Constants'>;
  },
): Promise<WatchProposal | undefined> {
  if (config.proverNodeSameBlockPublish !== 'on' || !proofOffers?.alone.discretionary) {
    return undefined;
  }
  const { epochDuration } = await archiver.getL1Constants();
  const context = {
    client: createPendingProposalClient(config),
    rollup: config.rollupAddress,
    l1ChainId: config.l1ChainId,
    epochDuration,
    epochCache: {
      getCommitteeForEpoch: (epoch: EpochNumber) =>
        epochCache.getCommittee(getSlotRangeForEpoch(epoch, { epochDuration })[0]),
    },
  };
  return (checkpoint, onChange) => new PendingProposalWatcher(checkpoint, { ...context, onChange });
}
