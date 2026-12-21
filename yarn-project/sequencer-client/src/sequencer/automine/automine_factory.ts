import type { Archiver } from '@aztec-labs/archiver';
import type { BlobClientInterface } from '@aztec-labs/blob-client/client';
import type { EpochCache } from '@aztec-labs/epoch-cache';
import { GovernanceProposerContract, InboxContract, type RollupContract } from '@aztec-labs/ethereum/contracts';
import type { L1TxUtils } from '@aztec-labs/ethereum/l1-tx-utils';
import { PublisherManager } from '@aztec-labs/ethereum/publisher-manager';
import { EthCheatCodes } from '@aztec-labs/ethereum/test';
import type { ViemPublicClient } from '@aztec-labs/ethereum/types';
import type { Logger } from '@aztec-labs/foundation/log';
import { type DateProvider, TestDateProvider } from '@aztec-labs/foundation/timer';
import type { KeystoreManager } from '@aztec-labs/node-keystore';
import type { P2PClient as ConcreteP2PClient, P2P } from '@aztec-labs/p2p';
import type { L2BlockSource } from '@aztec-labs/stdlib/block';
import type { ChainConfig } from '@aztec-labs/stdlib/config';
import type { WorldStateSynchronizer } from '@aztec-labs/stdlib/interfaces/server';
import type { L1ToL2MessageSource } from '@aztec-labs/stdlib/messaging';
import type { TelemetryClient } from '@aztec-labs/telemetry-client';
import {
  type FullNodeCheckpointsBuilder,
  NodeKeystoreAdapter,
  type ValidatorClient,
} from '@aztec-labs/validator-client';

import { type SequencerClientConfig, getPublisherConfigFromSequencerConfig } from '../../config.js';
import type { GlobalVariableBuilder } from '../../global_variable_builder/global_builder.js';
import { PROPOSE_REFERENCE_SEND } from '../../publisher/gas_constants.js';
import { PublisherManagerMetrics } from '../../publisher/publisher-manager-metrics.js';
import { SequencerPublisherFactory } from '../../publisher/sequencer-publisher-factory.js';
import { AutomineSequencer } from './automine_sequencer.js';

/** Arguments for {@link createAutomineSequencer}. */
export type CreateAutomineSequencerArgs = {
  config: SequencerClientConfig & Pick<ChainConfig, 'l1ChainId' | 'rollupAddress'>;
  l1TxUtils: L1TxUtils[];
  funderL1TxUtils: L1TxUtils | undefined;
  publicClient: ViemPublicClient;
  rollupContract: RollupContract;
  epochCache: EpochCache;
  blobClient: BlobClientInterface | undefined;
  telemetry: TelemetryClient;
  dateProvider: DateProvider;
  keyStoreManager: KeystoreManager;
  validatorClient: ValidatorClient;
  checkpointsBuilder: FullNodeCheckpointsBuilder;
  globalVariableBuilder: GlobalVariableBuilder;
  worldStateSynchronizer: WorldStateSynchronizer;
  archiver: L2BlockSource &
    L1ToL2MessageSource &
    Pick<
      Archiver,
      | 'rollbackTo'
      | 'addBlock'
      | 'addProposedCheckpoint'
      | 'syncImmediate'
      | 'removeUncheckpointedBlocksAfter'
      | 'isSyncing'
      | 'stop'
      | 'resume'
    >;
  p2pClient: P2P & Pick<ConcreteP2PClient, 'sync'>;
  l1Constants: { l1GenesisTime: bigint; slotDuration: number; ethereumSlotDuration: number };
  /** When true, run the auto-settle / clock-reconcile loop and make each warp settle first (local-network only). */
  autoSettle?: boolean;
  log: Logger;
};

/**
 * Builds an {@link AutomineSequencer} for use in single-sequencer e2e tests.
 *
 * Constructs the PublisherManager, GovernanceProposerContract, SequencerPublisherFactory,
 * looks up the attestor/coinbase/feeRecipient from the keystore, wires EthCheatCodes,
 * and starts the publisher manager before returning.
 */
export async function createAutomineSequencer({
  config,
  l1TxUtils,
  funderL1TxUtils,
  publicClient,
  rollupContract,
  epochCache,
  blobClient,
  telemetry,
  dateProvider,
  keyStoreManager,
  validatorClient,
  checkpointsBuilder,
  globalVariableBuilder,
  worldStateSynchronizer,
  archiver,
  p2pClient,
  l1Constants,
  autoSettle,
  log,
}: CreateAutomineSequencerArgs): Promise<AutomineSequencer> {
  if (!(dateProvider instanceof TestDateProvider)) {
    throw new Error(
      `AutomineSequencer requires a TestDateProvider, since it warps the node clock to each slot it builds (got ${dateProvider.constructor.name})`,
    );
  }
  const publisherManager = new PublisherManager(l1TxUtils, getPublisherConfigFromSequencerConfig(config), {
    bindings: log.getBindings(),
    funder: funderL1TxUtils,
    metrics: new PublisherManagerMetrics(telemetry, 'sequencer'),
    referenceSend: config.fishermanMode ? undefined : PROPOSE_REFERENCE_SEND,
  });
  const governanceProposerContract = new GovernanceProposerContract(
    publicClient,
    config.governanceProposerAddress.toString(),
  );
  const publisherFactory = new SequencerPublisherFactory(config, {
    telemetry,
    blobClient: blobClient!,
    epochCache,
    governanceProposerContract,
    rollupContract,
    dateProvider,
    publisherManager,
    nodeKeyStore: NodeKeystoreAdapter.fromKeyStoreManager(keyStoreManager),
    logger: log,
  });
  const attestorAddresses = NodeKeystoreAdapter.fromKeyStoreManager(keyStoreManager).getAttesterAddresses();
  const attestor = attestorAddresses[0];
  if (!attestor) {
    throw new Error('AutomineSequencer requires at least one attestor address in the keystore');
  }
  const coinbase = validatorClient.getCoinbaseForAttestor(attestor);
  const feeRecipient = validatorClient.getFeeRecipientForAttestor(attestor);
  const ethCheatCodes = new EthCheatCodes(config.l1RpcUrls, dateProvider, log.createChild('eth-cheat-codes'));

  // Include the funder's L1TxUtils in the reorg reset list so funding-tx nonces don't
  // go stale after L1 rollbacks. Dedupe by sender address in case the funder reuses a
  // publisher's signer.
  const reorgResetL1TxUtils = (() => {
    if (!funderL1TxUtils) {
      return l1TxUtils;
    }
    const funderAddress = funderL1TxUtils.getSenderAddress().toString();
    const alreadyIncluded = l1TxUtils.some(utils => utils.getSenderAddress().toString() === funderAddress);
    return alreadyIncluded ? l1TxUtils : [...l1TxUtils, funderL1TxUtils];
  })();

  const automineSequencer = new AutomineSequencer({
    publisherFactory,
    checkpointsBuilder,
    globalsBuilder: globalVariableBuilder,
    worldState: worldStateSynchronizer,
    l2BlockSource: archiver,
    l1ToL2MessageSource: archiver,
    inboxContract: new InboxContract(publicClient, config.inboxAddress),
    p2pClient,
    ethCheatCodes,
    dateProvider,
    l1Constants: {
      l1GenesisTime: l1Constants.l1GenesisTime,
      slotDuration: l1Constants.slotDuration,
      ethereumSlotDuration: l1Constants.ethereumSlotDuration,
      epochDuration: config.aztecEpochDuration,
    },
    coinbase,
    feeRecipient,
    signatureContext: { chainId: config.l1ChainId, rollupAddress: config.rollupAddress },
    config,
    archiver,
    l1TxUtils: reorgResetL1TxUtils,
    autoSettle,
    stopExtras: () => publisherManager.stop(),
    log: log.createChild('automine-sequencer'),
  });

  await publisherManager.start();
  return automineSequencer;
}
