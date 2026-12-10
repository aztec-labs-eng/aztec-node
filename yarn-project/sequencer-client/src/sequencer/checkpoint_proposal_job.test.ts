import { EpochCache } from '@aztec-labs/epoch-cache';
import { makeCommitteeLookup } from '@aztec-labs/epoch-cache/test';
import { type InboxContract, RollupContract } from '@aztec-labs/ethereum/contracts';
import type { L1FeeAnalyzer } from '@aztec-labs/ethereum/l1-fee-analysis';
import {
  BlockNumber,
  CheckpointNumber,
  EpochNumber,
  IndexWithinCheckpoint,
  SlotNumber,
  TreeLeafIndex,
} from '@aztec-labs/foundation/branded-types';
import { times, timesAsync } from '@aztec-labs/foundation/collection';
import { Secp256k1Signer } from '@aztec-labs/foundation/crypto/secp256k1-signer';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { TimeoutError } from '@aztec-labs/foundation/error';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { Signature } from '@aztec-labs/foundation/eth-signature';
import { promiseWithResolvers } from '@aztec-labs/foundation/promise';
import { ManualDateProvider } from '@aztec-labs/foundation/timer';
import type { TypedEventEmitter } from '@aztec-labs/foundation/types';
import { type P2P, P2PClientState } from '@aztec-labs/p2p';
import type { SlasherClientInterface } from '@aztec-labs/slasher';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import {
  type BlockData,
  type BlockHash,
  CommitteeAttestation,
  CommitteeAttestationsAndSigners,
  type L2Block,
  type L2BlockSink,
  type L2BlockSource,
  type ProposedCheckpointSink,
  type ValidateCheckpointResult,
} from '@aztec-labs/stdlib/block';
import {
  Checkpoint,
  type CheckpointData,
  L1PublishedData,
  type ProposedCheckpointData,
} from '@aztec-labs/stdlib/checkpoint';
import type { L1RollupConstants } from '@aztec-labs/stdlib/epoch-helpers';
import { GasFees, TestRollupFeeConfigProvider } from '@aztec-labs/stdlib/gas';
import {
  InsufficientValidTxsError,
  type MerkleTreeWriteOperations,
  type ResolvedSequencerConfig,
  type TreeInfo,
  type WorldStateSynchronizer,
} from '@aztec-labs/stdlib/interfaces/server';
import { InboxMessagePrefixRef, type L1ToL2MessageSource } from '@aztec-labs/stdlib/messaging';
import { BlockProposal, CheckpointProposal, type CoordinationSignatureContext } from '@aztec-labs/stdlib/p2p';
import { CheckpointHeader } from '@aztec-labs/stdlib/rollup';
import type { ProposerTimetable, SubslotSelection } from '@aztec-labs/stdlib/timetable';
import { AppendOnlyTreeSnapshot } from '@aztec-labs/stdlib/trees';
import { type FailedTx, GlobalVariables, type Tx } from '@aztec-labs/stdlib/tx';
import { AttestationTimeoutError } from '@aztec-labs/stdlib/validators';
import { getTelemetryClient } from '@aztec-labs/telemetry-client';
import { CheckpointBuilder, type FullNodeCheckpointsBuilder, type ValidatorClient } from '@aztec-labs/validator-client';
import { DutyAlreadySignedError, SlashingProtectionError } from '@aztec-labs/validator-ha-signer/errors';
import { DutyType } from '@aztec-labs/validator-ha-signer/types';
import { expect, jest } from '@jest/globals';
import EventEmitter from 'events';
import { type MockProxy, mock, mockDeep, mockFn } from 'jest-mock-extended';
import type { TransactionReceipt } from 'viem';

import { DefaultSequencerConfig } from '../config.js';
import type { GlobalVariableBuilder } from '../global_variable_builder/global_builder.js';
import type { InvalidateCheckpointRequest, SequencerPublisher } from '../publisher/sequencer-publisher.js';
import {
  MockCheckpointBuilder,
  MockCheckpointsBuilder,
  type MockStreamingInbox,
  createCheckpointAttestation,
  makeBlock,
  makeProposerTimetable,
  makeTx,
  mockPendingTxs,
  mockStreamingInbox,
  mockTxIterator,
  setupTxsAndBlock,
} from '../test/utils.js';
import { CheckpointProposalJob } from './checkpoint_proposal_job.js';
import type { CheckpointProposalJobMetricsRecorder } from './checkpoint_proposal_job_metrics.js';
import type {
  CheckpointProposalJobTestEvent,
  CheckpointProposalJobTestHooks,
} from './checkpoint_proposal_job_test_hooks.js';
import type { SequencerEvents } from './events.js';
import type { SequencerMetrics } from './metrics.js';
import { RequestsTracker } from './requests_tracker.js';

describe('CheckpointProposalJob', () => {
  let publisher: MockProxy<SequencerPublisher>;
  let epochCache: MockProxy<EpochCache>;
  let validatorClient: MockProxy<ValidatorClient>;
  let globalVariableBuilder: MockProxy<GlobalVariableBuilder>;
  let feeConfigProvider: TestRollupFeeConfigProvider;
  let p2p: MockProxy<P2P>;
  let worldState: MockProxy<WorldStateSynchronizer>;
  let checkpointsBuilder: MockCheckpointsBuilder;
  let checkpointBuilder: MockCheckpointBuilder;
  let l1ToL2MessageSource: MockProxy<L1ToL2MessageSource>;
  let inbox: MockProxy<InboxContract>;
  let streamingInbox: MockStreamingInbox;
  let l2BlockSource: MockProxy<L2BlockSource>;
  let blockSink: MockProxy<L2BlockSink & ProposedCheckpointSink>;
  let slasherClient: MockProxy<SlasherClientInterface>;
  let dateProvider: ManualDateProvider;
  let metrics: MockProxy<SequencerMetrics>;
  let checkpointMetrics: MockProxy<CheckpointProposalJobMetricsRecorder>;
  let job: TestCheckpointProposalJob;

  let timetable: ProposerTimetable;
  let l1Constants: L1RollupConstants;
  let config: ResolvedSequencerConfig;

  let lastBlockNumber: BlockNumber;
  let newBlockNumber: BlockNumber;
  let newSlotNumber: number;
  let checkpointNumber: CheckpointNumber;
  let epoch: EpochNumber;
  let hash: string;

  let globalVariables: GlobalVariables;
  let feeRecipient: AztecAddress;

  const slotDuration = 24;
  const ethereumSlotDuration = 12;
  const chainId = new Fr(12345);
  const version = Fr.ZERO;
  const coinbase = EthAddress.random();
  const gasFees = GasFees.empty();

  const signer = Secp256k1Signer.random();
  const mockedSig = Signature.random();
  const mockedAttestation = new CommitteeAttestation(signer.address, mockedSig);
  const committee = [signer.address];
  const attestorAddress = EthAddress.random();
  const proposer = EthAddress.random();
  const signatureContext: CoordinationSignatureContext = {
    chainId: chainId.toNumber(),
    rollupAddress: EthAddress.random(),
  };

  const getSignatures = () => [mockedAttestation];

  const getAttestations = (block: any) => {
    const attestation = createCheckpointAttestation(block, mockedSig, committee[0]);
    return [attestation];
  };

  beforeEach(async () => {
    feeRecipient = await AztecAddress.random();
    lastBlockNumber = BlockNumber.ZERO;
    newBlockNumber = BlockNumber(lastBlockNumber + 1);
    newSlotNumber = 1;
    epoch = EpochNumber.ZERO;
    checkpointNumber = CheckpointNumber.fromBlockNumber(newBlockNumber);
    hash = Fr.ZERO.toString();

    globalVariables = new GlobalVariables(
      chainId,
      version,
      newBlockNumber,
      SlotNumber(newSlotNumber),
      /*timestamp=*/ 0n,
      coinbase,
      feeRecipient,
      gasFees,
    );

    const l1GenesisTime = BigInt(Math.floor(Date.now() / 1000));
    l1Constants = {
      l1GenesisTime,
      slotDuration,
      ethereumSlotDuration,
      l1StartBlock: 0n,
      epochDuration: 16,
      proofSubmissionEpochs: 4,
      targetCommitteeSize: 48,
    };

    // ManualDateProvider freezes time (it does not track real wall-clock progression), so timing-sensitive
    // assertions on dateProvider.now() are deterministic regardless of how long the test takes to execute.
    dateProvider = new ManualDateProvider();
    // Set time to be at the start of the slot (slot 1 starts at l1GenesisTime + slotDuration - ethereumSlotDuration)
    const slotStartTime = Number(l1GenesisTime) + newSlotNumber * slotDuration - ethereumSlotDuration;
    dateProvider.setTime(slotStartTime * 1000); // Convert to milliseconds

    epochCache = mockDeep<EpochCache>();
    epochCache.getCommittee.mockResolvedValue(
      makeCommitteeLookup({
        committee,
        seed: 0n,
        epoch: EpochNumber(1),
        isEscapeHatchOpen: false,
      }),
    );
    epochCache.getL1Constants.mockImplementation(() => l1Constants);

    publisher = mockDeep<SequencerPublisher>();
    publisher.epochCache = epochCache;
    publisher.getSenderAddress.mockImplementation(() => attestorAddress);
    publisher.enqueueProposeCheckpoint.mockResolvedValue(undefined);
    publisher.enqueueGovernanceCastSignal.mockResolvedValue(true);
    publisher.enqueueSlashingActions.mockResolvedValue(true);
    publisher.getFeeAssetPriceModifier.mockResolvedValue(0n);

    // Default rollup contract reads used by pipelined fee-header derivation. Tests that exercise
    // the failure modes override these via jest.spyOn.
    jest.spyOn(publisher.rollupContract, 'getCheckpoint').mockResolvedValue({
      feeHeader: { manaUsed: 0n, excessMana: 0n, ethPerFeeAsset: 1n, protocolFee: 0n, proverCost: 0n },
    } as any);
    jest.spyOn(publisher.rollupContract, 'getManaTarget').mockResolvedValue(10_000n);
    publisher.sendRequestsAt.mockResolvedValue({
      result: { receipt: { status: 'success' } as TransactionReceipt },
      successfulActions: ['propose'],
      failedActions: [],
      sentActions: ['propose'],
      expiredActions: [],
    });

    globalVariableBuilder = mock<GlobalVariableBuilder>();
    feeConfigProvider = new TestRollupFeeConfigProvider();
    globalVariableBuilder.buildCheckpointGlobalVariables.mockResolvedValue({
      slotNumber: globalVariables.slotNumber,
      timestamp: globalVariables.timestamp,
      coinbase: globalVariables.coinbase,
      feeRecipient: globalVariables.feeRecipient,
      gasFees: globalVariables.gasFees,
      chainId: globalVariables.chainId,
      version: globalVariables.version,
    });

    p2p = mock<P2P>({
      getStatus: mockFn().mockResolvedValue({
        state: P2PClientState.IDLE,
        syncedToL2Block: { number: lastBlockNumber, hash },
      }),
    });
    p2p.broadcastProposal.mockResolvedValue(undefined);
    // Default the tx-availability gate to "enough txs"; tests that exercise the gate override these.
    p2p.hasEligiblePendingTxs.mockResolvedValue(true);
    p2p.getPendingTxCount.mockResolvedValue(0);

    worldState = mockDeep<WorldStateSynchronizer>();
    const mockFork = mock<MerkleTreeWriteOperations>({
      [Symbol.asyncDispose]: jest.fn().mockReturnValue(Promise.resolve()) as () => Promise<void>,
    });
    // The streaming Inbox cursor resolves the parent bucket from the fork's L1-to-L2 tree leaf count; default to
    // an empty tree so checkpoints start at the genesis bucket unless a test seeds buckets.
    mockFork.getTreeInfo.mockResolvedValue({ size: 0n } as TreeInfo);
    worldState.fork.mockResolvedValue(mockFork);

    // Create fake CheckpointsBuilder and CheckpointBuilder
    const checkpointConstants = {
      slotNumber: globalVariables.slotNumber,
      timestamp: globalVariables.timestamp,
      coinbase: globalVariables.coinbase,
      feeRecipient: globalVariables.feeRecipient,
      gasFees: globalVariables.gasFees,
      chainId: globalVariables.chainId,
      version: globalVariables.version,
    };
    checkpointsBuilder = new MockCheckpointsBuilder();
    checkpointBuilder = checkpointsBuilder.createCheckpointBuilder(checkpointConstants, checkpointNumber);

    l1ToL2MessageSource = mock<L1ToL2MessageSource>();
    inbox = mock<InboxContract>();
    // Empty Inbox for the empty-tree cursor above: with no leaves the job consumes nothing by default.
    streamingInbox = mockStreamingInbox(l1ToL2MessageSource, inbox);
    // The integrated header and Inbox preflight resolves the checkpoint's final position to a live bucket; the job
    // publishes with the sequence it returns.
    publisher.validateCheckpointHeaderAndInbox.mockResolvedValue(0n);
    publisher.getL1GasPriceAboveCap.mockResolvedValue(undefined);

    l2BlockSource = mock<L2BlockSource>();
    l2BlockSource.getCheckpointsData.mockResolvedValue([]);
    // The publication guard checks the checkpoint's last block is still held locally under the hash it was built
    // with; serve the blocks the mock builder built.
    l2BlockSource.getBlockData.mockImplementation(async query => {
      const built =
        'number' in query ? checkpointBuilder.getBuiltBlocks().find(b => b.number === query.number) : undefined;
      return built && ({ blockHash: await built.hash() } as BlockData);
    });
    // The job sources the parent checkpoint's inboxRollingHash; serve an empty parent header so jobs beyond
    // the genesis checkpoint resolve their chain start.
    l2BlockSource.getCheckpointData.mockImplementation(query =>
      Promise.resolve('number' in query ? ({ header: CheckpointHeader.empty() } as CheckpointData) : undefined),
    );
    // The (always-on) pipelined submission path waits for the archiver to confirm the parent
    // checkpoint on L1 before enqueuing the proposal. For the default job (checkpoint 1, no
    // proposed parent), the parent is genesis (cp 0), so a synced archiver reporting a
    // checkpointed tip of cp 0 lets the wait pass. Tests with a proposed parent override these.
    l2BlockSource.getSyncedL2SlotNumber.mockResolvedValue(SlotNumber(newSlotNumber));
    l2BlockSource.getPendingChainValidationStatus.mockResolvedValue({ valid: true });
    l2BlockSource.getL2Tips.mockResolvedValue({
      proposed: { number: BlockNumber(1), hash: 'proposed-hash' },
      checkpointed: {
        block: { number: BlockNumber.ZERO, hash: 'block-hash' },
        checkpoint: { number: CheckpointNumber.ZERO, hash: 'checkpointed-ckpt-hash' },
      },
      proven: {
        block: { number: BlockNumber.ZERO, hash: 'proven-hash' },
        checkpoint: { number: CheckpointNumber.ZERO, hash: 'proven-ckpt-hash' },
      },
      finalized: {
        block: { number: BlockNumber.ZERO, hash: 'finalized-hash' },
        checkpoint: { number: CheckpointNumber.ZERO, hash: 'finalized-ckpt-hash' },
      },
    });

    blockSink = mock<L2BlockSink & ProposedCheckpointSink>();
    blockSink.addBlock.mockResolvedValue(undefined);
    blockSink.addProposedCheckpoint.mockResolvedValue(undefined);
    blockSink.pruneAbandonedProposedBlocks.mockResolvedValue([]);

    validatorClient = mock<ValidatorClient>();
    validatorClient.collectAttestations.mockImplementation(() => Promise.resolve([]));
    validatorClient.createBlockProposal.mockImplementation(
      async (blockHeader, _checkpointNumber, indexWithinCheckpoint, archiveRoot, txs, _proposer, inboxPrefixRef) => {
        const txHashes = await Promise.all((txs ?? []).map((tx: Tx) => tx.getTxHash()));
        return new BlockProposal(
          blockHeader,
          IndexWithinCheckpoint(indexWithinCheckpoint),
          archiveRoot,
          txHashes,
          mockedSig,
          signatureContext,
          inboxPrefixRef,
        );
      },
    );
    validatorClient.createCheckpointProposal.mockImplementation(
      async (checkpointHeader, archiveRoot, _checkpointNumber, feeAssetPriceModifier, lastBlockInfo) => {
        if (!lastBlockInfo) {
          return new CheckpointProposal(
            checkpointHeader,
            archiveRoot,
            feeAssetPriceModifier,
            mockedSig,
            signatureContext,
          );
        }
        const txHashes = await Promise.all((lastBlockInfo.txs ?? []).map((tx: Tx) => tx.getTxHash()));
        return new CheckpointProposal(
          checkpointHeader,
          archiveRoot,
          feeAssetPriceModifier,
          mockedSig,
          signatureContext,
          {
            blockHeader: lastBlockInfo.blockHeader,
            indexWithinCheckpoint: lastBlockInfo.indexWithinCheckpoint,
            txHashes,
            signature: mockedSig,
            inboxPrefixRef: lastBlockInfo.inboxPrefixRef,
            // Note: signedTxs omitted since publishTxsWithProposals is false in tests
          },
        );
      },
    );
    validatorClient.signAttestationsAndSigners.mockImplementation(() => Promise.resolve(getSignatures()[0].signature));
    validatorClient.getCoinbaseForAttestor.mockReturnValue(coinbase);
    validatorClient.getFeeRecipientForAttestor.mockReturnValue(feeRecipient);
    validatorClient.getValidatorAddresses.mockReturnValue([attestorAddress]);

    slasherClient = mock<SlasherClientInterface>();
    slasherClient.getProposerActions.mockResolvedValue([]);

    metrics = mockDeep<SequencerMetrics>();
    checkpointMetrics = mockDeep<CheckpointProposalJobMetricsRecorder>();

    config = {
      ...DefaultSequencerConfig,
      maxTxsPerBlock: 4,
      minTxsPerBlock: 1,
      publishTxsWithProposals: false,
      broadcastInvalidBlockProposal: false,
      fishermanMode: false,
      buildCheckpointIfEmpty: false,
      skipInvalidateBlockAsProposer: false,
      skipCollectingAttestations: false,
      injectFakeAttestation: false,
      shuffleAttestationOrdering: false,
    };

    timetable = makeProposerTimetable({
      l1Constants,
    });

    job = createCheckpointProposalJob();
  });

  // selectNextSubslot returns absolute wall-clock sub-slot deadlines (seconds), which is exactly what
  // waitUntilNextSubslot receives. Tests express deadlines as offsets from the build frame start and assert
  // waitUntilNextSubslot with the resulting absolute timestamp (buildFrameStartSeconds() + offset).
  // The build frame for the target slot opens at target_slot_start - S - E, i.e. anchored at the slot
  // before the target slot.
  const buildFrameStartSeconds = () =>
    Number(l1Constants.l1GenesisTime) + (newSlotNumber - 1) * slotDuration - ethereumSlotDuration;
  const subslot = (offset: number, index: number, isLastBlock: boolean): SubslotSelection => ({
    canStart: true,
    index,
    deadline: buildFrameStartSeconds() + offset,
    isLastBlock,
  });
  const noSubslot = (): SubslotSelection => ({
    canStart: false,
    index: undefined,
    deadline: undefined,
    isLastBlock: false,
  });
  const makeSingleBlockTimetable = () =>
    makeProposerTimetable({
      l1Constants,
      blockDurationMs: 9000,
    });

  describe('single block mode', () => {
    beforeEach(() => {
      // Single block mode: a 9s block duration in a 24s slot derives exactly one block sub-slot.
      timetable = makeSingleBlockTimetable();
      job.setTimetable(timetable);
    });

    it('builds one block with sufficient txs', async () => {
      const { txs, block } = await setupTxsAndBlock(p2p, globalVariables, 2, chainId);
      checkpointBuilder.seedBlocks([block], [txs]);

      validatorClient.collectAttestations.mockResolvedValue(getAttestations(block));

      // Start building at the build-frame opening so the single block sub-slot is still selectable.
      dateProvider.setTime(buildFrameStartSeconds() * 1000);
      const checkpoint = await job.executeAndAwait();

      expect(checkpoint).toBeDefined();
      expect(checkpointBuilder.buildBlockCalls).toHaveLength(1);
      expect(validatorClient.collectAttestations).toHaveBeenCalledTimes(1);
      expect(publisher.enqueueProposeCheckpoint).toHaveBeenCalledTimes(1);
      // recordBuiltBlock must receive the target slot so metrics can gate inter-block time
      // to blocks within the same slot and avoid pollution across the proposer's turn gaps.
      expect(metrics.recordBuiltBlock).toHaveBeenCalledWith(
        expect.any(Number),
        expect.any(Number),
        SlotNumber(newSlotNumber),
      );
      expect(checkpointMetrics.startCheckpointTiming).toHaveBeenCalledWith(expect.any(Number));
      expect(checkpointMetrics.noteCheckpointBlockBuilt).toHaveBeenCalledWith(expect.any(Number), {
        isFirstBlock: true,
        isLastBlock: true,
      });
      expect(checkpointMetrics.noteCheckpointBroadcast).toHaveBeenCalledWith(expect.any(Number));
      expect(checkpointMetrics.recordPipelinedCheckpointBuildStartOffsetFromSlotBoundary).not.toHaveBeenCalled();
    });

    it('records pipelined checkpoint build start offset from the wall-clock slot boundary', async () => {
      const { txs, block } = await setupTxsAndBlock(p2p, globalVariables, 2, chainId);
      checkpointBuilder.seedBlocks([block], [txs]);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(block));
      // We build checkpoint 2 on top of proposed parent at checkpoint 1.
      checkpointNumber = CheckpointNumber(2);

      const targetSlot = SlotNumber(newSlotNumber + 1);
      const pipelinedJob = createCheckpointProposalJob({
        targetSlot,
        proposedCheckpointData: {
          checkpointNumber: CheckpointNumber(1),
          header: CheckpointHeader.empty(),
          archive: new AppendOnlyTreeSnapshot(Fr.ZERO, TreeLeafIndex(1)),
          checkpointOutHash: Fr.ZERO,
          startBlock: BlockNumber(1),
          blockCount: 1,
          totalManaUsed: 5000n,
          feeAssetPriceModifier: 100n,
          inboxMsgTotal: 0n,
        },
      });

      // Anchor the (frozen) clock at the build-frame opening for the target slot before executing, since the
      // job reads dateProvider.now() when recording the offset.
      dateProvider.setTime(pipelinedJob.getTimetable().getBuildFrameStart(targetSlot) * 1000);

      const checkpoint = await pipelinedJob.executeAndAwait();

      expect(checkpoint).toBeDefined();
      expect(checkpointMetrics.startCheckpointTiming).toHaveBeenCalledWith(expect.any(Number));
      expect(checkpointMetrics.recordPipelinedCheckpointBuildStartOffsetFromSlotBoundary).toHaveBeenCalledTimes(1);
      // The build frame opens at target_slot_start - S - E, and the build slot boundary measured against is
      // target_slot_start - S, so the offset is exactly -E (one ethereum slot before the boundary).
      const [offsetMs] = checkpointMetrics.recordPipelinedCheckpointBuildStartOffsetFromSlotBoundary.mock.calls[0];
      expect(offsetMs).toBe(-ethereumSlotDuration * 1000);
    });

    it('skips building if not enough txs and not forced', async () => {
      const txs = await Promise.all([makeTx(1, chainId)]);
      mockPendingTxs(p2p, txs);

      job.updateConfig({ minTxsPerBlock: 2 });

      const checkpoint = await job.executeAndAwait();

      expect(checkpoint).toBeUndefined();
      expect(checkpointBuilder.buildBlockCalls).toHaveLength(0);
      expect(publisher.enqueueProposeCheckpoint).not.toHaveBeenCalled();
    });

    it('forces empty block when buildCheckpointIfEmpty is set', async () => {
      mockPendingTxs(p2p, []);

      const emptyBlock = await makeBlock([], globalVariables);
      checkpointBuilder.seedBlocks([emptyBlock], [[]]);

      validatorClient.collectAttestations.mockResolvedValue(getAttestations(emptyBlock));

      job.updateConfig({ buildCheckpointIfEmpty: true, minTxsPerBlock: 1 });

      // Start building at the build-frame opening so the single block sub-slot is still selectable.
      dateProvider.setTime(buildFrameStartSeconds() * 1000);
      const checkpoint = await job.executeAndAwait();

      expect(checkpoint).toBeDefined();
      expect(checkpointBuilder.buildBlockCalls).toHaveLength(1);
      expect(checkpointBuilder.buildBlockCalls[0]).toEqual(
        expect.objectContaining({
          blockNumber: newBlockNumber,
          opts: expect.objectContaining({
            maxTransactions: config.maxTxsPerBlock,
          }),
        }),
      );
      expect(publisher.enqueueProposeCheckpoint).toHaveBeenCalled();
    });

    it('collects attestations after building the single block', async () => {
      const { txs, block } = await setupTxsAndBlock(p2p, globalVariables, 1, chainId);
      checkpointBuilder.seedBlocks([block], [txs]);

      validatorClient.collectAttestations.mockResolvedValue(getAttestations(block));

      // Start building at the build-frame opening so the single block sub-slot is still selectable.
      dateProvider.setTime(buildFrameStartSeconds() * 1000);
      await job.executeAndAwait();

      expect(validatorClient.collectAttestations).toHaveBeenCalledTimes(1);
      expect(validatorClient.collectAttestations).toHaveBeenCalledWith(
        expect.anything(),
        expect.any(Number),
        expect.any(Date),
        checkpointNumber,
      );
    });

    it('passes previous checkpoint out hashes when there are earlier checkpoints in the epoch', async () => {
      // Create two previous checkpoints in the same epoch
      const previousCheckpoints = await timesAsync(2, i => Checkpoint.random(CheckpointNumber(i + 1)));
      const previousCheckpointsData: CheckpointData[] = previousCheckpoints.map(c => toCheckpointData(c));

      // Update job to be for checkpoint 3
      checkpointNumber = CheckpointNumber(3);
      job = createCheckpointProposalJob();
      job.setTimetable(
        makeProposerTimetable({
          l1Constants,
          blockDurationMs: 9000,
        }),
      );

      // Mock l2BlockSource to return the previous checkpoints
      l2BlockSource.getCheckpointsData.mockResolvedValue(previousCheckpointsData);

      // Build block successfully
      const { txs, block } = await setupTxsAndBlock(p2p, globalVariables, 1, chainId);
      checkpointBuilder.seedBlocks([block], [txs]);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(block));

      await job.executeAndAwait();

      // Verify startCheckpoint was called with the out hashes from previous checkpoints
      expect(checkpointsBuilder.startCheckpointCalls).toHaveLength(1);
      const call = checkpointsBuilder.startCheckpointCalls[0];

      expect(call.previousCheckpointOutHashes).toHaveLength(2);
      expect(call.previousCheckpointOutHashes[0]).toEqual(previousCheckpoints[0].getCheckpointOutHash());
      expect(call.previousCheckpointOutHashes[1]).toEqual(previousCheckpoints[1].getCheckpointOutHash());
    });

    it('filters out checkpoints at or after the current checkpoint number', async () => {
      // Create checkpoints: one before, one at, and one after the current checkpoint number
      const previousCheckpoint = await Checkpoint.random(CheckpointNumber(1));
      const currentCheckpoint = await Checkpoint.random(CheckpointNumber(2));
      const futureCheckpoint = await Checkpoint.random(CheckpointNumber(3));

      // Job is for checkpoint 2
      checkpointNumber = CheckpointNumber(2);
      job = createCheckpointProposalJob();
      job.setTimetable(
        makeProposerTimetable({
          l1Constants,
          blockDurationMs: 9000,
        }),
      );

      // Mock l2BlockSource to return all three checkpoints as data
      l2BlockSource.getCheckpointsData.mockResolvedValue([
        toCheckpointData(previousCheckpoint),
        toCheckpointData(currentCheckpoint),
        toCheckpointData(futureCheckpoint),
      ]);

      // Build block successfully
      const { txs, block } = await setupTxsAndBlock(p2p, globalVariables, 1, chainId);
      checkpointBuilder.seedBlocks([block], [txs]);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(block));

      await job.executeAndAwait();

      // Verify only the checkpoint before the current one is included
      expect(checkpointsBuilder.startCheckpointCalls).toHaveLength(1);
      const call = checkpointsBuilder.startCheckpointCalls[0];

      expect(call.previousCheckpointOutHashes).toHaveLength(1);
      expect(call.previousCheckpointOutHashes[0]).toEqual(previousCheckpoint.getCheckpointOutHash());
    });

    it('uses targetEpoch for previousCheckpointOutHashes when pipelining crosses epoch boundary', async () => {
      // Pipelining scenario: wall-clock is in epoch 0, but target slot is in epoch 1.
      const targetEpoch = EpochNumber(1);
      // Target slot is first slot of epoch 1 (epochDuration = 16); the wall-clock build slot is the
      // last slot of epoch 0 (targetSlot - 1).
      const targetSlot = SlotNumber(l1Constants.epochDuration);

      checkpointNumber = CheckpointNumber(2);
      const previousCheckpoint = await Checkpoint.random(CheckpointNumber(1));

      l2BlockSource.getCheckpointsData.mockResolvedValue([toCheckpointData(previousCheckpoint)]);

      job = createCheckpointProposalJob({ targetSlot, targetEpoch });
      job.setTimetable(
        makeProposerTimetable({
          l1Constants,
          blockDurationMs: 9000,
        }),
      );

      // Build block successfully
      const { txs, block } = await setupTxsAndBlock(p2p, globalVariables, 1, chainId);
      checkpointBuilder.seedBlocks([block], [txs]);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(block));

      await job.execute();

      // Verify getCheckpointsData was called with targetEpoch (1), not the wall-clock epoch (0)
      expect(l2BlockSource.getCheckpointsData).toHaveBeenCalledWith({ epoch: targetEpoch });
    });

    it('splices the parent checkpointOutHash from proposedCheckpointData when pipelining and parent not yet on L1', async () => {
      // Build checkpoint 2, where the parent (checkpoint 1) is in the same epoch but not yet checkpointed on L1.
      checkpointNumber = CheckpointNumber(2);

      // L1 archiver knows nothing yet — checkpoint 1's L1 tx is still in flight.
      l2BlockSource.getCheckpointsData.mockResolvedValue([]);

      const parentCheckpointOutHash = Fr.random();
      const parentHeader = CheckpointHeader.empty();
      parentHeader.slotNumber = SlotNumber(newSlotNumber); // same epoch as targetEpoch (epoch 0)
      const proposedCheckpointData: ProposedCheckpointData = {
        checkpointNumber: CheckpointNumber(1),
        header: parentHeader,
        archive: AppendOnlyTreeSnapshot.empty(),
        checkpointOutHash: parentCheckpointOutHash,
        startBlock: BlockNumber(1),
        blockCount: 1,
        totalManaUsed: 5000n,
        feeAssetPriceModifier: 100n,
        inboxMsgTotal: 0n,
      };

      job = createCheckpointProposalJob({
        targetSlot: SlotNumber(newSlotNumber + 1),
        proposedCheckpointData,
      });
      job.setTimetable(
        makeProposerTimetable({
          l1Constants,
          blockDurationMs: 9000,
        }),
      );

      const { txs, block } = await setupTxsAndBlock(p2p, globalVariables, 1, chainId);
      checkpointBuilder.seedBlocks([block], [txs]);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(block));

      await job.executeAndAwait();

      expect(checkpointsBuilder.startCheckpointCalls).toHaveLength(1);
      const call = checkpointsBuilder.startCheckpointCalls[0];
      expect(call.previousCheckpointOutHashes).toEqual([parentCheckpointOutHash]);
    });

    it('does not splice the parent outHash when the parent is in a different epoch', async () => {
      // Parent checkpoint sits at the last slot of the previous epoch; we are building the first
      // checkpoint of the new epoch, so the parent's outHash must NOT contribute to our epochOutHash.
      const targetEpoch = EpochNumber(1);
      const targetSlot = SlotNumber(l1Constants.epochDuration);
      // Wall-clock build slot is the last slot of the previous epoch (targetSlot - 1).
      const buildSlot = SlotNumber(l1Constants.epochDuration - 1);

      checkpointNumber = CheckpointNumber(2);

      l2BlockSource.getCheckpointsData.mockResolvedValue([]);

      const parentHeader = CheckpointHeader.empty();
      parentHeader.slotNumber = buildSlot; // last slot of previous epoch
      const proposedCheckpointData: ProposedCheckpointData = {
        checkpointNumber: CheckpointNumber(1),
        header: parentHeader,
        archive: AppendOnlyTreeSnapshot.empty(),
        checkpointOutHash: Fr.random(),
        startBlock: BlockNumber(1),
        blockCount: 1,
        totalManaUsed: 5000n,
        feeAssetPriceModifier: 100n,
        inboxMsgTotal: 0n,
      };

      job = createCheckpointProposalJob({ targetSlot, targetEpoch, proposedCheckpointData });
      job.setTimetable(
        makeProposerTimetable({
          l1Constants,
          blockDurationMs: 9000,
        }),
      );

      const { txs, block } = await setupTxsAndBlock(p2p, globalVariables, 1, chainId);
      checkpointBuilder.seedBlocks([block], [txs]);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(block));

      await job.execute();

      expect(checkpointsBuilder.startCheckpointCalls).toHaveLength(1);
      expect(checkpointsBuilder.startCheckpointCalls[0].previousCheckpointOutHashes).toEqual([]);
    });
  });

  /**
   * Helper to set up multiple blocks for testing.
   * Creates the specified number of blocks with proper global variables and seeds the checkpoint builder.
   * @param numBlocks - Number of blocks to create
   * @param txsPerBlock - Number of transactions per block (or array for different counts per block)
   * @param startBlockNumber - Starting block number (defaults to newBlockNumber)
   * @returns Object containing the created blocks, txs, and the last block for attestations
   */
  async function setupMultipleBlocks(
    numBlocks: number,
    txsPerBlock: number | number[] = 1,
    startBlockNumber: BlockNumber = newBlockNumber,
  ): Promise<{
    blocks: Awaited<ReturnType<typeof makeBlock>>[];
    txs: Awaited<ReturnType<typeof makeTx>>[];
    lastBlock: Awaited<ReturnType<typeof makeBlock>>;
  }> {
    // Create txs - determine total needed
    const txsPerBlockArray = Array.isArray(txsPerBlock) ? txsPerBlock : Array(numBlocks).fill(txsPerBlock);
    const totalTxs = txsPerBlockArray.reduce((sum, count) => sum + count, 0);
    const txs = await Promise.all(times(totalTxs, i => makeTx(i + 1, chainId)));

    // Set up p2p mocks
    p2p.getPendingTxCount.mockResolvedValue(txs.length);
    p2p.hasEligiblePendingTxs.mockImplementation(minCount => Promise.resolve(txs.length >= minCount));
    p2p.iterateEligiblePendingTxs.mockImplementation(() => mockTxIterator(Promise.resolve(txs)));

    // Create blocks with incrementing block numbers
    const blocks: Awaited<ReturnType<typeof makeBlock>>[] = [];
    const blockTxs: Awaited<ReturnType<typeof makeTx>>[][] = [];
    let txIndex = 0;

    for (let i = 0; i < numBlocks; i++) {
      const blockNum = BlockNumber(startBlockNumber + i);
      const blockGlobalVariables =
        i === 0
          ? globalVariables
          : new GlobalVariables(
              chainId,
              version,
              blockNum,
              SlotNumber(newSlotNumber),
              0n,
              coinbase,
              feeRecipient,
              gasFees,
            );

      const blockTxCount = txsPerBlockArray[i];
      const blockTxsSlice = txs.slice(txIndex, txIndex + blockTxCount);
      txIndex += blockTxCount;

      const block = await makeBlock(blockTxsSlice, blockGlobalVariables);
      blocks.push(block);
      blockTxs.push(blockTxsSlice);
    }

    // Seed checkpoint builder with all blocks
    checkpointBuilder.seedBlocks(blocks, blockTxs);

    return {
      blocks,
      txs,
      lastBlock: blocks[blocks.length - 1],
    };
  }

  /**
   * Helper to create a TestCheckpointProposalJob instance with current mocks.
   * Uses TestCheckpointProposalJob which has waitUntilNextSubslot as a no-op.
   * Called in beforeEach to create the job, and tests can use job.updateConfig()
   * to modify config after creation.
   */
  function createCheckpointProposalJob(overrides?: {
    targetSlot?: SlotNumber;
    targetEpoch?: EpochNumber;
    proposedCheckpointData?: ProposedCheckpointData;
    invalidateToPendingCheckpointNumber?: CheckpointNumber;
    testHooks?: CheckpointProposalJobTestHooks;
    syncedL1BlockNumber?: bigint;
  }): TestCheckpointProposalJob {
    const setStateFn = jest.fn();
    const eventEmitter = new EventEmitter() as TypedEventEmitter<SequencerEvents>;

    return new TestCheckpointProposalJob(
      overrides?.targetSlot ?? SlotNumber(newSlotNumber),
      overrides?.targetEpoch ?? epoch,
      checkpointNumber,
      lastBlockNumber,
      CheckpointNumber(checkpointNumber - 1),
      overrides?.syncedL1BlockNumber ?? 1n,
      proposer,
      publisher,
      attestorAddress,
      overrides?.invalidateToPendingCheckpointNumber,
      validatorClient,
      globalVariableBuilder,
      p2p,
      worldState,
      l1ToL2MessageSource,
      inbox,
      l2BlockSource,
      checkpointsBuilder as unknown as FullNodeCheckpointsBuilder,
      blockSink,
      l1Constants,
      feeConfigProvider,
      signatureContext,
      config,
      timetable,
      slasherClient,
      epochCache,
      dateProvider,
      metrics,
      checkpointMetrics,
      eventEmitter,
      new RequestsTracker(),
      setStateFn,
      getTelemetryClient().getTracer('test'),
      { actor: 'test' }, // bindings
      overrides?.proposedCheckpointData,
      overrides?.testHooks,
    );
  }

  describe('pipelining parent checkpoint validation', () => {
    const parentCheckpointHeader = CheckpointHeader.empty();
    const parentCheckpointHash = parentCheckpointHeader.hash().toString();

    const proposedParent: ProposedCheckpointData = {
      checkpointNumber: CheckpointNumber(1),
      header: parentCheckpointHeader,
      archive: new AppendOnlyTreeSnapshot(Fr.ZERO, TreeLeafIndex(1)),
      checkpointOutHash: Fr.ZERO,
      startBlock: BlockNumber(1),
      blockCount: 1,
      totalManaUsed: 5000n,
      feeAssetPriceModifier: 100n,
      inboxMsgTotal: 0n,
    };

    let mismatchEvents: { slot: SlotNumber; checkpointNumber: CheckpointNumber; reason: string }[];

    /** Creates a pipelined job for checkpoint 2, builds one block, and returns the job ready for executeAndAwait. */
    async function createPipelinedJobWithBlock(
      proposedCheckpointData?: ProposedCheckpointData,
      opts: { syncedL1BlockNumber?: bigint; invalidateToPendingCheckpointNumber?: CheckpointNumber } = {},
    ): Promise<TestCheckpointProposalJob> {
      checkpointNumber = CheckpointNumber(2);

      const pipelinedJob = createCheckpointProposalJob({
        targetSlot: SlotNumber(newSlotNumber + 1),
        proposedCheckpointData,
        syncedL1BlockNumber: opts.syncedL1BlockNumber,
        invalidateToPendingCheckpointNumber: opts.invalidateToPendingCheckpointNumber,
      });
      pipelinedJob.setTimetable(makeSingleBlockTimetable());
      dateProvider.setTime(pipelinedJob.getTimetable().getBuildFrameStart(SlotNumber(newSlotNumber + 1)) * 1000);

      // Listen for mismatch events on this job's emitter
      mismatchEvents = [];
      pipelinedJob.eventEmitter.on(
        'pipelined-checkpoint-discarded',
        (evt: { slot: SlotNumber; checkpointNumber: CheckpointNumber; reason: string }) => {
          mismatchEvents.push(evt);
        },
      );

      // Seed a block so the checkpoint builds successfully
      const { txs, block } = await setupTxsAndBlock(p2p, globalVariables, 1, chainId);
      // Re-create the checkpoint builder for checkpoint 2
      const checkpointConstants = {
        slotNumber: globalVariables.slotNumber,
        timestamp: globalVariables.timestamp,
        coinbase: globalVariables.coinbase,
        feeRecipient: globalVariables.feeRecipient,
        gasFees: globalVariables.gasFees,
        chainId: globalVariables.chainId,
        version: globalVariables.version,
      };
      checkpointBuilder = checkpointsBuilder.createCheckpointBuilder(checkpointConstants, checkpointNumber);
      checkpointBuilder.seedBlocks([block], [txs]);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(block));

      return pipelinedJob;
    }

    /** Helper to set up l2BlockSource mocks for tips and synced slot. */
    function mockL2BlockSource(opts: {
      syncedSlot?: SlotNumber;
      checkpointedNumber?: CheckpointNumber;
      checkpointedHash?: string;
    }) {
      l2BlockSource.getSyncedL2SlotNumber.mockResolvedValue(opts.syncedSlot ?? SlotNumber(newSlotNumber));
      l2BlockSource.getPendingChainValidationStatus.mockResolvedValue({ valid: true });
      l2BlockSource.getL2Tips.mockResolvedValue({
        proposed: { number: BlockNumber(1), hash: 'proposed-hash' },
        checkpointed: {
          block: { number: BlockNumber(1), hash: 'block-hash' },
          checkpoint: {
            number: opts.checkpointedNumber ?? CheckpointNumber(1),
            hash: opts.checkpointedHash ?? parentCheckpointHash,
          },
        },
        proven: {
          block: { number: BlockNumber.ZERO, hash: 'proven-hash' },
          checkpoint: { number: CheckpointNumber.ZERO, hash: 'proven-ckpt-hash' },
        },
        finalized: {
          block: { number: BlockNumber.ZERO, hash: 'finalized-hash' },
          checkpoint: { number: CheckpointNumber.ZERO, hash: 'finalized-ckpt-hash' },
        },
      });
    }

    it('proposes checkpoint when parent landed with matching hash and valid attestations', async () => {
      const pipelinedJob = await createPipelinedJobWithBlock(proposedParent);
      mockL2BlockSource({ checkpointedNumber: CheckpointNumber(1), checkpointedHash: parentCheckpointHash });

      await pipelinedJob.executeAndAwait();

      expect(publisher.enqueueProposeCheckpoint).toHaveBeenCalledTimes(1);
      expect(publisher.sendRequestsAt).toHaveBeenCalled();
      expect(mismatchEvents).toHaveLength(0);
    });

    it("derives the parent's fee header and the fee at the archiver's L1 sync point", async () => {
      const syncPointBlock = 77n;
      const pipelinedJob = await createPipelinedJobWithBlock(proposedParent, { syncedL1BlockNumber: syncPointBlock });
      mockL2BlockSource({ checkpointedNumber: CheckpointNumber(1), checkpointedHash: parentCheckpointHash });
      const grandparentFeeHeader = {
        manaUsed: 0n,
        excessMana: 15_000n,
        ethPerFeeAsset: 1n,
        protocolFee: 0n,
        proverCost: 0n,
      };
      jest
        .spyOn(publisher.rollupContract, 'getCheckpoint')
        .mockImplementation((_checkpoint, opts) =>
          opts?.blockNumber === syncPointBlock
            ? Promise.resolve({ feeHeader: grandparentFeeHeader } as any)
            : Promise.reject(new Error(`Unexpected read at L1 block ${opts?.blockNumber}`)),
        );
      // L1's head has moved past the sync point; the job must not price against it.
      jest.spyOn(publisher.rollupContract.client, 'getBlockNumber').mockResolvedValue(syncPointBlock + 2n);
      // Governance raised the target after the sync point: L1's latest state has 20000, the sync point 10000.
      jest
        .spyOn(publisher.rollupContract, 'getManaTarget')
        .mockImplementation(opts => Promise.resolve(opts?.blockNumber === syncPointBlock ? 10_000n : 20_000n));

      await pipelinedJob.executeAndAwait();

      const [, , , plan, options] = globalVariableBuilder.buildCheckpointGlobalVariables.mock.calls[0];
      expect(options).toEqual({ blockNumber: syncPointBlock });
      expect(plan?.pendingCheckpointState?.feeHeader).toEqual(
        RollupContract.computeChildFeeHeader(
          grandparentFeeHeader,
          proposedParent.totalManaUsed,
          proposedParent.feeAssetPriceModifier,
          10_000n,
        ),
      );
    });

    // The build pins the proven tip on the standing assumption that the epoch proof lands by the target slot; the
    // actual `propose` validates that assumption. The publication preflight, simulated at the target slot's time
    // against the current L1 state, must carry the same pin while the proof is still outstanding, or a due prune
    // collapses the landed parent to the proven tip in simulation and the boundary checkpoint is abandoned.
    it('keeps the proven-tip pin in the publication preflight while a prune is still due at the target slot', async () => {
      const pipelinedJob = await createPipelinedJobWithBlock(proposedParent);
      mockL2BlockSource({ checkpointedNumber: CheckpointNumber(1), checkpointedHash: parentCheckpointHash });
      l2BlockSource.isPruneDueAtSlot.mockResolvedValue(true);

      await pipelinedJob.executeAndAwait();

      expect(publisher.enqueueProposeCheckpoint).toHaveBeenCalledTimes(1);
      expect(publisher.validateCheckpointHeaderAndInbox).toHaveBeenCalledTimes(2);
      const publicationPlan = publisher.validateCheckpointHeaderAndInbox.mock.calls[1][2];
      expect(publicationPlan?.chainTipsOverride).toEqual({ proven: CheckpointNumber(1) });
      // The unlanded-parent overrides are gone: the parent is on L1 now, and its real cell is what the send sees.
      expect(publicationPlan?.pendingCheckpointState).toBeUndefined();
    });

    // The bucket hint the publication preflight returns is an unsigned Inbox bucket sequence, and an L1 reorg that
    // re-partitions the Inbox renumbers buckets without changing a single message. Resolving the hint before the
    // wait for the send window would leave the propose naming a bucket that no longer ends where this checkpoint
    // does, and it would revert on a checkpoint that is otherwise still publishable.
    it('runs the publication preflight only once the send window has been reached', async () => {
      const pipelinedJob = await createPipelinedJobWithBlock(proposedParent);
      mockL2BlockSource({ checkpointedNumber: CheckpointNumber(1), checkpointedHash: parentCheckpointHash });
      const reachedWindow = promiseWithResolvers<void>();
      const sendWindow = promiseWithResolvers<void>();
      publisher.waitForTargetSlot.mockImplementation(() => {
        reachedWindow.resolve();
        return sendWindow.promise;
      });

      const running = pipelinedJob.executeAndAwait();
      await reachedWindow.promise;
      expect(publisher.validateCheckpointHeaderAndInbox).toHaveBeenCalledTimes(1);
      expect(publisher.enqueueProposeCheckpoint).not.toHaveBeenCalled();

      sendWindow.resolve();
      await running;

      expect(publisher.validateCheckpointHeaderAndInbox).toHaveBeenCalledTimes(2);
      expect(publisher.enqueueProposeCheckpoint).toHaveBeenCalledTimes(1);
    });

    it('drops every build-time override from the publication preflight once no prune is due', async () => {
      const pipelinedJob = await createPipelinedJobWithBlock(proposedParent);
      mockL2BlockSource({ checkpointedNumber: CheckpointNumber(1), checkpointedHash: parentCheckpointHash });
      l2BlockSource.isPruneDueAtSlot.mockResolvedValue(false);

      await pipelinedJob.executeAndAwait();

      expect(publisher.enqueueProposeCheckpoint).toHaveBeenCalledTimes(1);
      expect(publisher.validateCheckpointHeaderAndInbox.mock.calls[1][2]).toBeUndefined();
    });

    it('proposes checkpoint when no proposed parent and none appeared on L1', async () => {
      const pipelinedJob = await createPipelinedJobWithBlock(undefined);
      mockL2BlockSource({ checkpointedNumber: CheckpointNumber(0) });

      await pipelinedJob.executeAndAwait();

      expect(publisher.enqueueProposeCheckpoint).toHaveBeenCalledTimes(1);
      expect(publisher.sendRequestsAt).toHaveBeenCalled();
      expect(mismatchEvents).toHaveLength(0);
    });

    it('pushes the proposed checkpoint to the archiver from local data before broadcasting', async () => {
      const pipelinedJob = await createPipelinedJobWithBlock(proposedParent);
      mockL2BlockSource({ checkpointedNumber: CheckpointNumber(1), checkpointedHash: parentCheckpointHash });

      // The tests sign proposals with a random signature, so pin the address the proposal recovers to.
      const signer = EthAddress.random();
      const createProposal = validatorClient.createCheckpointProposal.getMockImplementation()!;
      validatorClient.createCheckpointProposal.mockImplementation(async (...args) => {
        const proposal = await createProposal(...args);
        jest.spyOn(proposal, 'getSender').mockReturnValue(signer);
        return proposal;
      });

      await pipelinedJob.executeAndAwait();

      // Built from local checkpoint data: startBlock = syncedToBlockNumber + 1, blockCount = blocks built,
      // checkpointNumber from the job — never derived from the (possibly corrupted) broadcast proposal archive.
      // The signer is whoever signed the proposal, so equivocation can later be attributed to that key.
      expect(blockSink.addProposedCheckpoint).toHaveBeenCalledTimes(1);
      expect(blockSink.addProposedCheckpoint).toHaveBeenCalledWith(
        expect.objectContaining({
          checkpointNumber: CheckpointNumber(2),
          startBlock: BlockNumber(lastBlockNumber + 1),
          blockCount: 1,
          signer,
        }),
      );
      // The proposed checkpoint must be pushed locally before the proposal is gossiped.
      expect(blockSink.addProposedCheckpoint.mock.invocationCallOrder[0]).toBeLessThan(
        p2p.broadcastCheckpointProposal.mock.invocationCallOrder[0],
      );
    });

    it('aborts the checkpoint without broadcasting when the proposed checkpoint push fails', async () => {
      blockSink.addProposedCheckpoint.mockRejectedValue(new Error('proposed checkpoint slot expired'));
      const pipelinedJob = await createPipelinedJobWithBlock(proposedParent);
      mockL2BlockSource({ checkpointedNumber: CheckpointNumber(1), checkpointedHash: parentCheckpointHash });

      const checkpoint = await pipelinedJob.execute();

      expect(checkpoint).toBeUndefined();
      expect(blockSink.addProposedCheckpoint).toHaveBeenCalledTimes(1);
      expect(p2p.broadcastCheckpointProposal).not.toHaveBeenCalled();
    });

    it('skips proposal with archiver-sync-timeout when archiver does not sync in time', async () => {
      const pipelinedJob = await createPipelinedJobWithBlock(proposedParent);
      l2BlockSource.getSyncedL2SlotNumber.mockResolvedValue(SlotNumber(0));

      await pipelinedJob.executeAndAwait();

      expect(publisher.enqueueProposeCheckpoint).not.toHaveBeenCalled();
      expect(publisher.sendRequestsAt).toHaveBeenCalled();
      expect(mismatchEvents).toEqual([expect.objectContaining({ reason: 'archiver-sync-timeout' })]);
      expect(metrics.recordPipelineParentCheckpointMismatch).toHaveBeenCalledWith('archiver-sync-timeout');
    }, 120_000);

    it('skips proposal with parent-not-on-l1 when parent checkpoint did not land', async () => {
      const pipelinedJob = await createPipelinedJobWithBlock(proposedParent);
      mockL2BlockSource({ checkpointedNumber: CheckpointNumber(0) });

      await pipelinedJob.executeAndAwait();

      expect(publisher.enqueueProposeCheckpoint).not.toHaveBeenCalled();
      expect(publisher.sendRequestsAt).toHaveBeenCalled();
      expect(mismatchEvents).toEqual([expect.objectContaining({ reason: 'parent-not-on-l1' })]);
      expect(metrics.recordPipelineParentCheckpointMismatch).toHaveBeenCalledWith('parent-not-on-l1');
    });

    it('skips proposal with parent-hash-mismatch when parent landed with different hash', async () => {
      const pipelinedJob = await createPipelinedJobWithBlock(proposedParent);
      mockL2BlockSource({ checkpointedNumber: CheckpointNumber(1), checkpointedHash: 'different-hash' });

      await pipelinedJob.executeAndAwait();

      expect(publisher.enqueueProposeCheckpoint).not.toHaveBeenCalled();
      expect(publisher.sendRequestsAt).toHaveBeenCalled();
      expect(mismatchEvents).toEqual([expect.objectContaining({ reason: 'parent-hash-mismatch' })]);
      expect(metrics.recordPipelineParentCheckpointMismatch).toHaveBeenCalledWith('parent-hash-mismatch');
    });

    it('skips proposal and enqueues invalidation with parent-invalid-attestations', async () => {
      const pipelinedJob = await createPipelinedJobWithBlock(proposedParent);
      mockL2BlockSource({ checkpointedNumber: CheckpointNumber(1), checkpointedHash: parentCheckpointHash });

      const invalidValidation: ValidateCheckpointResult = {
        valid: false,
        reason: 'invalid-attestation',
        checkpoint: {
          archive: Fr.random(),
          lastArchive: Fr.random(),
          slotNumber: SlotNumber(1),
          checkpointNumber: CheckpointNumber(1),
          timestamp: 0n,
        },
        committee: [EthAddress.random()],
        epoch: EpochNumber.ZERO,
        seed: 0n,
        attestors: [EthAddress.random()],
        invalidIndex: 0,
        attestations: [CommitteeAttestation.random()],
        verbatimAttestations: { signatureIndices: '0x', signaturesOrAddresses: '0x' },
      };
      l2BlockSource.getPendingChainValidationStatus.mockResolvedValue(invalidValidation);

      const fakeRequest = { fake: true } as unknown as InvalidateCheckpointRequest;
      publisher.simulateInvalidateCheckpoint.mockResolvedValue(fakeRequest);

      await pipelinedJob.executeAndAwait();

      expect(publisher.enqueueProposeCheckpoint).not.toHaveBeenCalled();
      expect(publisher.simulateInvalidateCheckpoint).toHaveBeenCalledWith(invalidValidation);
      expect(publisher.enqueueInvalidateCheckpoint).toHaveBeenCalledWith(fakeRequest, expect.any(Object));
      expect(publisher.sendRequestsAt).toHaveBeenCalled();
      expect(mismatchEvents).toEqual([expect.objectContaining({ reason: 'parent-invalid-attestations' })]);
      expect(metrics.recordPipelineParentCheckpointMismatch).toHaveBeenCalledWith('parent-invalid-attestations');
    });

    it('skips invalidation when skipInvalidateBlockAsProposer is set', async () => {
      const pipelinedJob = await createPipelinedJobWithBlock(proposedParent);
      pipelinedJob.updateConfig({ skipInvalidateBlockAsProposer: true });
      mockL2BlockSource({ checkpointedNumber: CheckpointNumber(1), checkpointedHash: parentCheckpointHash });

      l2BlockSource.getPendingChainValidationStatus.mockResolvedValue({
        valid: false,
        reason: 'invalid-attestation',
        checkpoint: {
          archive: Fr.random(),
          lastArchive: Fr.random(),
          slotNumber: SlotNumber(1),
          checkpointNumber: CheckpointNumber(1),
          timestamp: 0n,
        },
        committee: [EthAddress.random()],
        epoch: EpochNumber.ZERO,
        seed: 0n,
        attestors: [EthAddress.random()],
        invalidIndex: 0,
        attestations: [CommitteeAttestation.random()],
        verbatimAttestations: { signatureIndices: '0x', signaturesOrAddresses: '0x' },
      });

      await pipelinedJob.executeAndAwait();

      expect(publisher.enqueueProposeCheckpoint).not.toHaveBeenCalled();
      expect(publisher.simulateInvalidateCheckpoint).not.toHaveBeenCalled();
      expect(publisher.enqueueInvalidateCheckpoint).not.toHaveBeenCalled();
      expect(mismatchEvents).toEqual([expect.objectContaining({ reason: 'parent-invalid-attestations' })]);
    });

    it('enqueues invalidation when attestation collection fails and pending chain has invalid attestations', async () => {
      const pipelinedJob = await createPipelinedJobWithBlock(proposedParent);
      mockL2BlockSource({ checkpointedNumber: CheckpointNumber(1), checkpointedHash: parentCheckpointHash });

      // Attestation collection fails — waitForAttestations will return undefined
      validatorClient.collectAttestations.mockRejectedValue(new AttestationTimeoutError(0, 1, SlotNumber.ZERO));

      const invalidValidation: ValidateCheckpointResult = {
        valid: false,
        reason: 'invalid-attestation',
        checkpoint: {
          archive: Fr.random(),
          lastArchive: Fr.random(),
          slotNumber: SlotNumber(1),
          checkpointNumber: CheckpointNumber(1),
          timestamp: 0n,
        },
        committee: [EthAddress.random()],
        epoch: EpochNumber.ZERO,
        seed: 0n,
        attestors: [EthAddress.random()],
        invalidIndex: 0,
        attestations: [CommitteeAttestation.random()],
        verbatimAttestations: { signatureIndices: '0x', signaturesOrAddresses: '0x' },
      };
      l2BlockSource.getPendingChainValidationStatus.mockResolvedValue(invalidValidation);

      const fakeRequest = { fake: true } as unknown as InvalidateCheckpointRequest;
      publisher.simulateInvalidateCheckpoint.mockResolvedValue(fakeRequest);

      await pipelinedJob.executeAndAwait();

      // No propose action since we didn't collect attestations
      expect(publisher.enqueueProposeCheckpoint).not.toHaveBeenCalled();
      // But we still enqueue invalidation so the chain is cleaned up for the next proposer
      expect(publisher.simulateInvalidateCheckpoint).toHaveBeenCalledWith(invalidValidation);
      expect(publisher.enqueueInvalidateCheckpoint).toHaveBeenCalledWith(fakeRequest, expect.any(Object));
      expect(publisher.sendRequestsAt).toHaveBeenCalled();
    });

    it('does not enqueue invalidation when attestation collection fails but pending chain is valid', async () => {
      const pipelinedJob = await createPipelinedJobWithBlock(proposedParent);
      mockL2BlockSource({ checkpointedNumber: CheckpointNumber(1), checkpointedHash: parentCheckpointHash });

      validatorClient.collectAttestations.mockRejectedValue(new AttestationTimeoutError(0, 1, SlotNumber.ZERO));

      await pipelinedJob.executeAndAwait();

      expect(publisher.enqueueProposeCheckpoint).not.toHaveBeenCalled();
      expect(publisher.simulateInvalidateCheckpoint).not.toHaveBeenCalled();
      expect(publisher.enqueueInvalidateCheckpoint).not.toHaveBeenCalled();
      expect(publisher.sendRequestsAt).toHaveBeenCalled();
    });

    it('skips proposal with unexpected-parent-appeared when a new checkpoint appears without proposed parent', async () => {
      const pipelinedJob = await createPipelinedJobWithBlock(undefined);
      mockL2BlockSource({ checkpointedNumber: CheckpointNumber(2) });

      await pipelinedJob.executeAndAwait();

      expect(publisher.enqueueProposeCheckpoint).not.toHaveBeenCalled();
      expect(publisher.sendRequestsAt).toHaveBeenCalled();
      expect(mismatchEvents).toEqual([expect.objectContaining({ reason: 'unexpected-parent-appeared' })]);
      expect(metrics.recordPipelineParentCheckpointMismatch).toHaveBeenCalledWith('unexpected-parent-appeared');
    });

    describe('without a proposed parent and an invalid pending chain', () => {
      function makeInvalidValidation(invalidCheckpointNumber: CheckpointNumber): ValidateCheckpointResult {
        return {
          valid: false,
          reason: 'invalid-attestation',
          checkpoint: {
            archive: Fr.random(),
            lastArchive: Fr.random(),
            slotNumber: SlotNumber(1),
            checkpointNumber: invalidCheckpointNumber,
            timestamp: 0n,
          },
          committee: [EthAddress.random()],
          epoch: EpochNumber.ZERO,
          seed: 0n,
          attestors: [EthAddress.random()],
          invalidIndex: 0,
          attestations: [CommitteeAttestation.random()],
          verbatimAttestations: { signatureIndices: '0x01', signaturesOrAddresses: Fr.random().toString() },
        };
      }

      function makeInvalidateRequest(invalidCheckpointNumber: CheckpointNumber): InvalidateCheckpointRequest {
        return {
          request: { to: EthAddress.random().toString(), data: '0x' },
          reason: 'invalid-attestation',
          gasUsed: 100_000n,
          checkpointNumber: invalidCheckpointNumber,
          forcePendingCheckpointNumber: CheckpointNumber(invalidCheckpointNumber - 1),
          lastArchive: Fr.random(),
        };
      }

      // The job built checkpoint 2 on checkpointed checkpoint 1, and only then did a checkpoint 2 with invalid
      // attestations land on L1. Invalidating it rolls L1 back to exactly the parent this job built on.
      it('invalidates a bad checkpoint that landed on its parent and still proposes', async () => {
        const pipelinedJob = await createPipelinedJobWithBlock(undefined);
        mockL2BlockSource({ checkpointedNumber: CheckpointNumber(1) });
        const invalidValidation = makeInvalidValidation(CheckpointNumber(2));
        l2BlockSource.getPendingChainValidationStatus.mockResolvedValue(invalidValidation);
        const invalidateRequest = makeInvalidateRequest(CheckpointNumber(2));
        publisher.simulateInvalidateCheckpoint.mockResolvedValue(invalidateRequest);

        await pipelinedJob.executeAndAwait();

        expect(publisher.simulateInvalidateCheckpoint).toHaveBeenCalledWith(invalidValidation);
        expect(publisher.enqueueInvalidateCheckpoint).toHaveBeenCalledWith(invalidateRequest, expect.any(Object));
        expect(publisher.enqueueProposeCheckpoint).toHaveBeenCalledTimes(1);
        expect(mismatchEvents).toHaveLength(0);
        // The publication preflight sees L1 as it will be once the invalidation bundled ahead of the propose runs.
        const publicationPlan = publisher.validateCheckpointHeaderAndInbox.mock.calls[1][2];
        expect(publicationPlan?.chainTipsOverride).toEqual({ pending: CheckpointNumber(1) });
      });

      it('still sends the invalidation when the publication preflight abandons the proposal', async () => {
        const pipelinedJob = await createPipelinedJobWithBlock(undefined);
        mockL2BlockSource({ checkpointedNumber: CheckpointNumber(1) });
        l2BlockSource.getPendingChainValidationStatus.mockResolvedValue(makeInvalidValidation(CheckpointNumber(2)));
        const invalidateRequest = makeInvalidateRequest(CheckpointNumber(2));
        publisher.simulateInvalidateCheckpoint.mockResolvedValue(invalidateRequest);
        publisher.validateCheckpointHeaderAndInbox
          .mockResolvedValueOnce(0n)
          .mockRejectedValueOnce(new Error('publication preflight failed'));

        await pipelinedJob.executeAndAwait();

        expect(publisher.enqueueInvalidateCheckpoint).toHaveBeenCalledWith(invalidateRequest, expect.any(Object));
        expect(publisher.enqueueProposeCheckpoint).not.toHaveBeenCalled();
        expect(publisher.sendRequestsAt).toHaveBeenCalled();
        expect(publisher.enqueueInvalidateCheckpoint.mock.invocationCallOrder[0]).toBeLessThan(
          publisher.sendRequestsAt.mock.invocationCallOrder[0],
        );
      });

      it('proposes without the override when the bad checkpoint was already removed from L1', async () => {
        const pipelinedJob = await createPipelinedJobWithBlock(undefined);
        mockL2BlockSource({ checkpointedNumber: CheckpointNumber(1) });
        l2BlockSource.getPendingChainValidationStatus.mockResolvedValue(makeInvalidValidation(CheckpointNumber(2)));
        publisher.simulateInvalidateCheckpoint.mockResolvedValue(undefined);

        await pipelinedJob.executeAndAwait();

        expect(publisher.enqueueInvalidateCheckpoint).not.toHaveBeenCalled();
        expect(publisher.enqueueProposeCheckpoint).toHaveBeenCalledTimes(1);
        expect(mismatchEvents).toHaveLength(0);
        expect(publisher.validateCheckpointHeaderAndInbox.mock.calls[1][2]).toBeUndefined();
      });

      it('skips the proposal but still sends the slot requests when the invalidation cannot be simulated', async () => {
        const pipelinedJob = await createPipelinedJobWithBlock(undefined);
        mockL2BlockSource({ checkpointedNumber: CheckpointNumber(1) });
        l2BlockSource.getPendingChainValidationStatus.mockResolvedValue(makeInvalidValidation(CheckpointNumber(2)));
        publisher.simulateInvalidateCheckpoint.mockRejectedValue(new Error('L1 RPC error'));

        await pipelinedJob.executeAndAwait();

        expect(publisher.enqueueProposeCheckpoint).not.toHaveBeenCalled();
        expect(publisher.sendRequestsAt).toHaveBeenCalledWith(SlotNumber(newSlotNumber + 1));
        expect(mismatchEvents).toHaveLength(1);
      });

      it('still sends the slot requests when the invalid proposed parent cannot be invalidated', async () => {
        const pipelinedJob = await createPipelinedJobWithBlock(proposedParent);
        mockL2BlockSource({ checkpointedNumber: CheckpointNumber(1), checkpointedHash: parentCheckpointHash });
        l2BlockSource.getPendingChainValidationStatus.mockResolvedValue(makeInvalidValidation(CheckpointNumber(1)));
        publisher.simulateInvalidateCheckpoint.mockRejectedValue(new Error('L1 RPC error'));

        await pipelinedJob.executeAndAwait();

        expect(publisher.enqueueProposeCheckpoint).not.toHaveBeenCalled();
        expect(publisher.sendRequestsAt).toHaveBeenCalledWith(SlotNumber(newSlotNumber + 1));
      });

      /** Creates a job for checkpoint 2 whose build started on an invalid checkpoint 2 and rolled L1 back to 1. */
      function createJobBuiltOnRolledBackTip(): Promise<TestCheckpointProposalJob> {
        return createPipelinedJobWithBlock(undefined, { invalidateToPendingCheckpointNumber: CheckpointNumber(1) });
      }

      // The job is told only where the build rolled L1 back to, never which checkpoint it rolled back from, so the
      // invalidation it sends is always the one created at the parent check, and there is exactly one. That covers both
      // the checkpoint the build saw and a different invalid one its proposer posted at the same number in the meantime.
      it('invalidates the checkpoint L1 holds at publish time when the one seen at build time was replaced', async () => {
        const pipelinedJob = await createJobBuiltOnRolledBackTip();
        mockL2BlockSource({ checkpointedNumber: CheckpointNumber(1) });
        const replacement = makeInvalidValidation(CheckpointNumber(2));
        l2BlockSource.getPendingChainValidationStatus.mockResolvedValue(replacement);
        const replacementInvalidation = makeInvalidateRequest(CheckpointNumber(2));
        publisher.simulateInvalidateCheckpoint.mockResolvedValue(replacementInvalidation);

        await pipelinedJob.executeAndAwait();

        expect(publisher.simulateInvalidateCheckpoint).toHaveBeenCalledWith(replacement);
        expect(publisher.enqueueInvalidateCheckpoint.mock.calls).toEqual([
          [replacementInvalidation, expect.any(Object)],
        ]);
        expect(publisher.enqueueProposeCheckpoint).toHaveBeenCalledTimes(1);
        expect(mismatchEvents).toHaveLength(0);
        const publicationPlan = publisher.validateCheckpointHeaderAndInbox.mock.calls[1][2];
        expect(publicationPlan?.chainTipsOverride).toEqual({ pending: CheckpointNumber(1) });
      });

      it('proposes without an invalidation when the checkpoint the build rolled back from is gone by publish time', async () => {
        const pipelinedJob = await createJobBuiltOnRolledBackTip();
        mockL2BlockSource({ checkpointedNumber: CheckpointNumber(1) });

        await pipelinedJob.executeAndAwait();

        expect(publisher.enqueueInvalidateCheckpoint).not.toHaveBeenCalled();
        expect(publisher.enqueueProposeCheckpoint).toHaveBeenCalledTimes(1);
        expect(mismatchEvents).toHaveLength(0);
        expect(publisher.validateCheckpointHeaderAndInbox.mock.calls[1][2]).toBeUndefined();
      });

      describe('when nothing is built', () => {
        it('sends the votes with an invalidation of the checkpoint L1 holds by then', async () => {
          const pipelinedJob = await createJobBuiltOnRolledBackTip();
          checkpointBuilder.errorOnBuild = new Error('Block build failed');
          const invalidValidation = makeInvalidValidation(CheckpointNumber(2));
          l2BlockSource.getPendingChainValidationStatus.mockResolvedValue(invalidValidation);
          const invalidateRequest = makeInvalidateRequest(CheckpointNumber(2));
          publisher.simulateInvalidateCheckpoint.mockResolvedValue(invalidateRequest);

          await expect(pipelinedJob.executeAndAwait()).resolves.toBeUndefined();

          expect(publisher.simulateInvalidateCheckpoint).toHaveBeenCalledWith(invalidValidation);
          expect(publisher.enqueueInvalidateCheckpoint.mock.calls).toEqual([[invalidateRequest, expect.any(Object)]]);
          expect(publisher.enqueueProposeCheckpoint).not.toHaveBeenCalled();
          expect(publisher.sendRequestsAt).toHaveBeenCalledWith(SlotNumber(newSlotNumber + 1));
          expect(publisher.enqueueInvalidateCheckpoint.mock.invocationCallOrder[0]).toBeLessThan(
            publisher.sendRequestsAt.mock.invocationCallOrder[0],
          );
        });

        it('still sends the votes when the invalidation cannot be created', async () => {
          const pipelinedJob = await createJobBuiltOnRolledBackTip();
          checkpointBuilder.errorOnBuild = new Error('Block build failed');
          l2BlockSource.getPendingChainValidationStatus.mockResolvedValue(makeInvalidValidation(CheckpointNumber(2)));
          publisher.simulateInvalidateCheckpoint.mockRejectedValue(new Error('simulation failed'));

          await expect(pipelinedJob.executeAndAwait()).resolves.toBeUndefined();

          expect(publisher.enqueueInvalidateCheckpoint).not.toHaveBeenCalled();
          expect(publisher.sendRequestsAt).toHaveBeenCalledWith(SlotNumber(newSlotNumber + 1));
        });

        it('sends the votes without reading the pending chain when the build did not roll back', async () => {
          const pipelinedJob = await createPipelinedJobWithBlock(undefined);
          checkpointBuilder.errorOnBuild = new Error('Block build failed');
          l2BlockSource.getPendingChainValidationStatus.mockResolvedValue(makeInvalidValidation(CheckpointNumber(2)));

          await expect(pipelinedJob.executeAndAwait()).resolves.toBeUndefined();

          expect(l2BlockSource.getPendingChainValidationStatus).not.toHaveBeenCalled();
          expect(publisher.enqueueInvalidateCheckpoint).not.toHaveBeenCalled();
          expect(publisher.sendRequestsAt).toHaveBeenCalledWith(SlotNumber(newSlotNumber + 1));
        });
      });

      it('skips proposal and enqueues invalidation when the invalid checkpoint is not the one above its parent', async () => {
        const pipelinedJob = await createPipelinedJobWithBlock(undefined);
        mockL2BlockSource({ checkpointedNumber: CheckpointNumber(0) });
        const invalidValidation = makeInvalidValidation(CheckpointNumber(1));
        l2BlockSource.getPendingChainValidationStatus.mockResolvedValue(invalidValidation);
        const invalidateRequest = makeInvalidateRequest(CheckpointNumber(1));
        publisher.simulateInvalidateCheckpoint.mockResolvedValue(invalidateRequest);

        await pipelinedJob.executeAndAwait();

        expect(publisher.enqueueProposeCheckpoint).not.toHaveBeenCalled();
        expect(publisher.simulateInvalidateCheckpoint).toHaveBeenCalledWith(invalidValidation);
        expect(publisher.enqueueInvalidateCheckpoint).toHaveBeenCalledWith(invalidateRequest, expect.any(Object));
        expect(publisher.sendRequestsAt).toHaveBeenCalled();
        expect(mismatchEvents).toEqual([expect.objectContaining({ reason: 'parent-invalid-attestations' })]);
      });

      it('skips proposal when skipInvalidateBlockAsProposer prevents removing the bad checkpoint', async () => {
        const pipelinedJob = await createPipelinedJobWithBlock(undefined);
        pipelinedJob.updateConfig({ skipInvalidateBlockAsProposer: true });
        mockL2BlockSource({ checkpointedNumber: CheckpointNumber(1) });
        l2BlockSource.getPendingChainValidationStatus.mockResolvedValue(makeInvalidValidation(CheckpointNumber(2)));

        await pipelinedJob.executeAndAwait();

        expect(publisher.enqueueProposeCheckpoint).not.toHaveBeenCalled();
        expect(publisher.enqueueInvalidateCheckpoint).not.toHaveBeenCalled();
        expect(mismatchEvents).toEqual([expect.objectContaining({ reason: 'parent-invalid-attestations' })]);
      });
    });
  });

  describe('multiple block mode', () => {
    beforeEach(() => {
      // Keep the real L1 publish budget and use the largest block duration that fits a 24s slot
      // under the stricter timing guards.
      job.setTimetable(
        makeProposerTimetable({
          l1Constants,
          blockDurationMs: 3000,
        }),
      );
    });

    // A block past the first carrying neither txs nor messages is pure padding, so minValidTxsPerBlock: 0 must
    // not reach the builder for it.
    it('floors minValidTxs at 1 past the first block even when configured to 0', async () => {
      jest
        .spyOn(job.getTimetable(), 'selectNextSubslot')
        .mockReturnValueOnce(subslot(10, 0, false))
        .mockReturnValueOnce(subslot(18, 1, true))
        .mockReturnValue(noSubslot());

      const { lastBlock } = await setupMultipleBlocks(2, [2, 1]);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(lastBlock));

      job.updateConfig({ minValidTxsPerBlock: 0 });
      await job.executeAndAwait();

      expect(checkpointBuilder.buildBlockCalls).toHaveLength(2);
      expect(checkpointBuilder.buildBlockCalls[0].opts.minValidTxs).toBe(0);
      expect(checkpointBuilder.buildBlockCalls[1].opts.minValidTxs).toBe(1);
    });

    // A mid-checkpoint block consuming messages is proven by the no-txs block-root circuit, so the floor must
    // not apply to it or a message-only block could never be built past index 0.
    it('leaves minValidTxs at 0 past the first block when the block consumes messages', async () => {
      jest
        .spyOn(job.getTimetable(), 'selectNextSubslot')
        .mockReturnValueOnce(subslot(10, 0, false))
        .mockReturnValueOnce(subslot(18, 1, true))
        .mockReturnValue(noSubslot());

      // Two messages observed before the first block, two more arriving between the blocks.
      streamingInbox.set([new Fr(1), new Fr(2)]);
      jest.spyOn(job, 'waitUntilNextSubslot').mockImplementation(() => {
        streamingInbox.append([new Fr(3), new Fr(4)], { closeBucket: true });
        return Promise.resolve();
      });

      const { lastBlock } = await setupMultipleBlocks(2, [2, 0]);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(lastBlock));

      job.updateConfig({ minValidTxsPerBlock: 0 });
      await job.executeAndAwait();

      expect(checkpointBuilder.buildBlockCalls).toHaveLength(2);
      expect(checkpointBuilder.buildBlockCalls[1].opts.l1ToL2Messages).toEqual([new Fr(3), new Fr(4)]);
      expect(checkpointBuilder.buildBlockCalls[1].opts.minValidTxs).toBe(0);
    });

    it('builds multiple blocks with sufficient txs', async () => {
      // Mock timetable to allow 2 blocks
      jest
        .spyOn(job.getTimetable(), 'selectNextSubslot')
        .mockReturnValueOnce(subslot(10, 0, false))
        .mockReturnValueOnce(subslot(18, 1, true))
        .mockReturnValue(noSubslot());

      // Set up test data for 2 blocks
      const { lastBlock } = await setupMultipleBlocks(2, [2, 1]);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(lastBlock));

      // Install spy on waitUntilNextSubslot to verify it's called with expected deadlines
      const waitSpy = jest.spyOn(job, 'waitUntilNextSubslot');

      const checkpoint = await job.executeAndAwait();

      expect(checkpoint).toBeDefined();
      expect(checkpointBuilder.buildBlockCalls).toHaveLength(2);
      expect(validatorClient.collectAttestations).toHaveBeenCalledTimes(1);
      expect(publisher.enqueueProposeCheckpoint).toHaveBeenCalledTimes(1);

      // Verify waitUntilNextSubslot was called between blocks
      // After building the first non-last block, it waits for the next block time
      expect(waitSpy).toHaveBeenCalledTimes(1);
      // The deadline passed is the absolute sub-slot start timestamp
      expect(waitSpy.mock.calls[0][0]).toEqual(buildFrameStartSeconds() + 10);
    });

    it('builds a single empty block when no txs are available and no min txs required', async () => {
      // Mock timetable to have two sub-slots
      jest
        .spyOn(job.getTimetable(), 'selectNextSubslot')
        .mockReturnValueOnce(subslot(2, 0, false))
        .mockReturnValueOnce(subslot(4, 1, true))
        .mockReturnValue(noSubslot());

      // Set up test data for an empty block
      const { lastBlock } = await setupMultipleBlocks(1, [0]);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(lastBlock));

      // Install spy on waitUntilNextSubslot to verify it's called with expected deadlines
      const waitSpy = jest.spyOn(job, 'waitUntilNextSubslot');

      job.updateConfig({ minTxsPerBlock: 0 });
      const checkpoint = await job.executeAndAwait();

      expect(checkpoint).toBeDefined();
      expect(checkpointBuilder.buildBlockCalls).toHaveLength(1);
      expect(validatorClient.collectAttestations).toHaveBeenCalledTimes(1);
      expect(publisher.enqueueProposeCheckpoint).toHaveBeenCalledTimes(1);

      // Verify waitUntilNextSubslot was called between blocks
      expect(waitSpy).toHaveBeenCalledTimes(1);
      // The deadline passed is the absolute sub-slot start timestamp
      expect(waitSpy.mock.calls[0][0]).toEqual(buildFrameStartSeconds() + 2);
    });

    it('builds a single block when not enough txs are available but we build empty checkpoints', async () => {
      // Mock timetable to have two sub-slots
      jest
        .spyOn(job.getTimetable(), 'selectNextSubslot')
        .mockReturnValueOnce(subslot(2, 0, false))
        .mockReturnValueOnce(subslot(4, 1, true))
        .mockReturnValue(noSubslot());

      // Set up test data for a block with only 2 txs, note that min txs is 5
      const { lastBlock } = await setupMultipleBlocks(1, [2]);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(lastBlock));

      // Install spy on waitUntilNextSubslot to verify it's called with expected deadlines
      const waitSpy = jest.spyOn(job, 'waitUntilNextSubslot');

      job.updateConfig({ minTxsPerBlock: 5, buildCheckpointIfEmpty: true });
      const checkpoint = await job.executeAndAwait();

      expect(checkpoint).toBeDefined();
      expect(checkpointBuilder.buildBlockCalls).toHaveLength(1);
      expect(validatorClient.collectAttestations).toHaveBeenCalledTimes(1);
      expect(publisher.enqueueProposeCheckpoint).toHaveBeenCalledTimes(1);

      // Verify waitUntilNextSubslot was called between blocks
      expect(waitSpy).toHaveBeenCalledTimes(1);
      // The deadline passed is the absolute sub-slot start timestamp
      expect(waitSpy.mock.calls[0][0]).toEqual(buildFrameStartSeconds() + 2);
    });

    it('does not build anything if not enough txs and we do not build empty checkpoints', async () => {
      // Mock timetable to have two sub-slots
      jest
        .spyOn(job.getTimetable(), 'selectNextSubslot')
        .mockReturnValueOnce(subslot(2, 0, false))
        .mockReturnValueOnce(subslot(4, 1, true))
        .mockReturnValue(noSubslot());

      // Not enough txs to build a block
      p2p.getPendingTxCount.mockResolvedValue(2);
      p2p.hasEligiblePendingTxs.mockImplementation(minCount => Promise.resolve(2 >= minCount));

      // Install spy on waitUntilNextSubslot to verify it's called with expected deadlines
      const waitSpy = jest.spyOn(job, 'waitUntilNextSubslot');

      job.updateConfig({ minTxsPerBlock: 5, buildCheckpointIfEmpty: false });
      const checkpoint = await job.executeAndAwait();

      expect(checkpoint).toBeUndefined();
      expect(checkpointBuilder.buildBlockCalls).toHaveLength(0);
      expect(validatorClient.collectAttestations).toHaveBeenCalledTimes(0);
      expect(publisher.enqueueProposeCheckpoint).toHaveBeenCalledTimes(0);

      // Verify waitUntilNextSubslot was called between blocks
      expect(waitSpy).toHaveBeenCalledTimes(1);
      // The deadline passed is the absolute sub-slot start timestamp
      expect(waitSpy.mock.calls[0][0]).toEqual(buildFrameStartSeconds() + 2);
    });

    it('does not build when pending txs are not yet age-eligible and the wait deadline has passed', async () => {
      // A single buildable sub-slot is available, so the only thing that can stop the build is the
      // age-eligibility gate. The mempool holds plenty of pending txs, but none are old enough to build.
      jest
        .spyOn(job.getTimetable(), 'selectNextSubslot')
        .mockReturnValueOnce(subslot(10, 0, true))
        .mockReturnValue(noSubslot());

      // 10 pending txs (>= minTxsPerBlock) but 0 eligible: the builder's eligible iterator would yield nothing.
      p2p.getPendingTxCount.mockResolvedValue(10);
      p2p.hasEligiblePendingTxs.mockResolvedValue(false);

      // Place us past the wait-for-txs deadline (subslot deadline at +10s, minus minBlockDuration 2s = +8s),
      // so waitForMinTxs gives up on its first poll instead of spinning on the polling interval.
      dateProvider.setTime((buildFrameStartSeconds() + 9) * 1000);

      job.updateConfig({ minTxsPerBlock: 5, buildCheckpointIfEmpty: false });
      const checkpoint = await job.executeAndAwait();

      // The gate must wait for eligibility rather than read the raw pending count: no block is built.
      expect(checkpoint).toBeUndefined();
      expect(checkpointBuilder.buildBlockCalls).toHaveLength(0);
      expect(publisher.enqueueProposeCheckpoint).not.toHaveBeenCalled();
    });

    it('stops building when selectNextSubslot returns false', async () => {
      // Mock timetable to stop after 1 block (simulating time running out)
      jest
        .spyOn(job.getTimetable(), 'selectNextSubslot')
        .mockReturnValueOnce(subslot(10, 0, false))
        .mockReturnValue(noSubslot());

      const txs = await Promise.all([makeTx(1, chainId), makeTx(2, chainId)]);
      const block = await makeBlock(txs, globalVariables);

      p2p.getPendingTxCount.mockResolvedValue(10);
      p2p.hasEligiblePendingTxs.mockImplementation(minCount => Promise.resolve(10 >= minCount));
      p2p.iterateEligiblePendingTxs.mockImplementation(() => mockTxIterator(Promise.resolve(txs)));

      checkpointBuilder.seedBlocks([block], [txs]);

      validatorClient.collectAttestations.mockResolvedValue(getAttestations(block));

      // Install spy on waitUntilNextSubslot
      const waitSpy = jest.spyOn(job, 'waitUntilNextSubslot');

      const checkpoint = await job.executeAndAwait();

      expect(checkpoint).toBeDefined();
      // Only one block built due to time constraints
      expect(checkpointBuilder.buildBlockCalls).toHaveLength(1);
      expect(publisher.enqueueProposeCheckpoint).toHaveBeenCalledTimes(1);

      // Since isLastBlock was false but canStart became false after first block,
      // waitUntilNextSubslot should have been called once (after first block, before checking canStart again)
      expect(waitSpy).toHaveBeenCalledTimes(1);
    });

    it('calls waitUntilNextSubslot with expected deadline based on block duration', async () => {
      const blockDurationSeconds = 3; // 3000ms / 1000

      // Mock timetable to allow 3 blocks
      jest
        .spyOn(job.getTimetable(), 'selectNextSubslot')
        .mockReturnValueOnce(subslot(2 + blockDurationSeconds, 0, false))
        .mockReturnValueOnce(subslot(2 + 2 * blockDurationSeconds, 1, false))
        .mockReturnValueOnce(subslot(2 + 3 * blockDurationSeconds, 2, true))
        .mockReturnValue(noSubslot());

      // Set up test data for 3 blocks
      const { lastBlock } = await setupMultipleBlocks(3, 1);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(lastBlock));

      const waitSpy = jest.spyOn(job, 'waitUntilNextSubslot');

      await job.executeAndAwait();

      // With 3 blocks where the 3rd is the last, waitUntilNextSubslot should be called twice
      // (after block 1 and block 2, but not after block 3 since it's the last)
      expect(waitSpy).toHaveBeenCalledTimes(2);
      expect(waitSpy.mock.calls[0][0]).toEqual(buildFrameStartSeconds() + 5);
      expect(waitSpy.mock.calls[1][0]).toEqual(buildFrameStartSeconds() + 8);
    });

    it('does not call waitUntilNextSubslot when building the last block', async () => {
      // Mock timetable to allow only 1 block (which is the last)
      jest.spyOn(job.getTimetable(), 'selectNextSubslot').mockReturnValue(subslot(30, 0, true));

      const txs = await Promise.all([makeTx(1, chainId)]);
      const block = await makeBlock(txs, globalVariables);

      p2p.getPendingTxCount.mockResolvedValue(10);
      p2p.hasEligiblePendingTxs.mockImplementation(minCount => Promise.resolve(10 >= minCount));
      p2p.iterateEligiblePendingTxs.mockImplementation(() => mockTxIterator(Promise.resolve(txs)));

      checkpointBuilder.seedBlocks([block], [txs]);

      validatorClient.collectAttestations.mockResolvedValue(getAttestations(block));

      const waitSpy = jest.spyOn(job, 'waitUntilNextSubslot');

      const checkpoint = await job.executeAndAwait();

      expect(checkpoint).toBeDefined();
      expect(checkpointBuilder.buildBlockCalls).toHaveLength(1);

      // waitUntilNextSubslot should NOT be called since the only block is the last block
      expect(waitSpy).not.toHaveBeenCalled();
    });

    it('stops at maxBlocksPerCheckpoint even when the timetable would allow more', async () => {
      jest
        .spyOn(job.getTimetable(), 'selectNextSubslot')
        .mockReturnValueOnce(subslot(4, 0, false))
        .mockReturnValueOnce(subslot(8, 1, false))
        .mockReturnValueOnce(subslot(12, 2, true))
        .mockReturnValue(noSubslot());

      const { lastBlock } = await setupMultipleBlocks(3, 1);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(lastBlock));

      job.updateConfig({ maxBlocksPerCheckpoint: 2 });

      const checkpoint = await job.executeAndAwait();

      expect(checkpoint).toBeDefined();
      expect(checkpointBuilder.buildBlockCalls).toHaveLength(2);
      expect(publisher.enqueueProposeCheckpoint).toHaveBeenCalledTimes(1);
    });
  });

  describe('streaming inbox', () => {
    const leaves = (count: number, from = 1) => times(count, i => new Fr(from + i));
    /** Mocks `count` sub-slots, the last one flagged as the checkpoint's final block. */
    const mockSubslots = (count: number) => {
      const spy = jest.spyOn(job.getTimetable(), 'selectNextSubslot');
      for (let i = 0; i < count; i++) {
        spy.mockReturnValueOnce(subslot(10 + 8 * i, i, i === count - 1));
      }
      spy.mockReturnValue(noSubslot());
      jest.spyOn(job.getTimetable(), 'getMaxBlocksPerCheckpoint').mockReturnValue(count);
    };
    /** Mocks `startable` sub-slots out of `maxBlocks`, so the loop runs out of time before the final one. */
    const mockSubslotsRunningOut = (startable: number, maxBlocks: number) => {
      const spy = jest.spyOn(job.getTimetable(), 'selectNextSubslot');
      for (let i = 0; i < startable; i++) {
        spy.mockReturnValueOnce(subslot(10 + 8 * i, i, false));
      }
      spy.mockReturnValue(noSubslot());
      jest.spyOn(job.getTimetable(), 'getMaxBlocksPerCheckpoint').mockReturnValue(maxBlocks);
      job.updateConfig({ maxBlocksPerCheckpoint: maxBlocks });
    };
    /** Runs `fn` after the `afterBlock`-th block has been built, from the wait for the next sub-slot. */
    const betweenBlocks = (afterBlock: number, fn: () => void) => {
      let waits = 0;
      jest.spyOn(job, 'waitUntilNextSubslot').mockImplementation(() => {
        if (++waits === afterBlock) {
          fn();
        }
        return Promise.resolve();
      });
    };
    const bundleLengths = () => checkpointBuilder.buildBlockCalls.map(call => call.opts.l1ToL2Messages?.length);
    const signedPrefixes = () =>
      validatorClient.createBlockProposal.mock.calls.map(call => call[6].inboxRollingHash.toString());
    const prefixAt = (count: number) => streamingInbox.positionAt(BigInt(count)).rollingHash.toString();
    /** The `[start, end)` bounds of every local message-range read, in order. */
    const rangeReads = () => l1ToL2MessageSource.getL1ToL2MessageRange.mock.calls.map(([start, end]) => [start, end]);
    /** The bounds of every local message-range read taken from a cursor at `start`. */
    const rangeReadsFrom = (start: number) => rangeReads().filter(([from]) => from === BigInt(start));
    const preflightTotals = () =>
      publisher.validateCheckpointHeaderAndInbox.mock.calls.map(call => call[1].expectedTotal);

    beforeEach(() => {
      job.setTimetable(makeProposerTimetable({ l1Constants, blockDurationMs: 3000 }));
    });

    it('consumes every observed message with no L1 query and completes at the tip on the final block', async () => {
      mockSubslots(2);
      streamingInbox.set(leaves(5));
      publisher.validateCheckpointHeaderAndInbox.mockResolvedValue(7n);

      const { lastBlock } = await setupMultipleBlocks(2, [2, 1]);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(lastBlock));

      const checkpoint = await job.executeAndAwait();

      expect(checkpoint).toBeDefined();
      // Streaming has no bulk per-checkpoint list; every message reaches the builder through a block.
      expect(checkpointsBuilder.startCheckpointCalls).toHaveLength(1);
      // The first block greedily consumes all five messages; the final block finds nothing more and completes at
      // the tip, where the only Inbox query of the checkpoint resolves the live bucket end.
      expect(bundleLengths()).toEqual([5, 0]);
      expect(signedPrefixes()).toEqual([prefixAt(5), prefixAt(5)]);
      expect(inbox.getBucketAtOrBeforeTotal).toHaveBeenCalledTimes(1);
      expect(inbox.getBucketAtOrBeforeTotal).toHaveBeenCalledWith(5n);
      // Pre-gossip and pre-publication preflights both check the final total; the send uses the hint of the latter.
      expect(preflightTotals()).toEqual([5n, 5n]);
      expect(publisher.enqueueProposeCheckpoint.mock.calls[0][3]).toBe(7n);
    });

    it('produces a message-only block when messages are observed and no txs are pending', async () => {
      mockSubslots(1);
      streamingInbox.set(leaves(5));

      // Empty tx pool with the min-txs threshold at its default of one and no empty-checkpoint building: the
      // observed messages alone must count as work, producing a zero-tx (message-only) block.
      const { lastBlock } = await setupMultipleBlocks(1, [0]);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(lastBlock));

      job.updateConfig({ minTxsPerBlock: 1, buildCheckpointIfEmpty: false });
      const checkpoint = await job.executeAndAwait();

      expect(checkpoint).toBeDefined();
      expect(bundleLengths()).toEqual([5]);
      expect(publisher.enqueueProposeCheckpoint).toHaveBeenCalledTimes(1);
    });

    it('publishes with the preflight bucket hint when the final block fails to build after earlier consumption', async () => {
      // Two sub-slots. The first block consumes the observed messages as a message-only block. The final sub-slot
      // block has no txs and nothing left to consume, so it fails to build and is not held for broadcast. The hint
      // published with the checkpoint must still be the one resolved for the header's final position.
      mockSubslots(2);
      streamingInbox.set(leaves(5));
      publisher.validateCheckpointHeaderAndInbox.mockResolvedValue(2n);

      const { lastBlock } = await setupMultipleBlocks(1, [0]);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(lastBlock));

      job.updateConfig({ minTxsPerBlock: 1, buildCheckpointIfEmpty: false });
      const checkpoint = await job.executeAndAwait();

      expect(checkpoint).toBeDefined();
      expect(checkpointBuilder.buildBlockCalls).toHaveLength(1);
      expect(publisher.enqueueProposeCheckpoint).toHaveBeenCalledTimes(1);
      expect(preflightTotals()).toEqual([5n, 5n]);
      expect(publisher.enqueueProposeCheckpoint.mock.calls[0][3]).toBe(2n);
    });

    it('re-offers the same messages to the next block when a build fails', async () => {
      // The first sub-slot selects the five observed messages and then fails to build. The cursor is only advanced
      // by a block that built, so the retry in the next sub-slot re-derives the same range instead of losing it.
      mockSubslots(2);
      streamingInbox.set(leaves(5));
      checkpointBuilder.errorOnBuild = new InsufficientValidTxsError(0, 1, []);
      betweenBlocks(1, () => {
        checkpointBuilder.errorOnBuild = undefined;
      });

      const { lastBlock } = await setupMultipleBlocks(1, [1]);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(lastBlock));

      const checkpoint = await job.executeAndAwait();

      expect(checkpoint).toBeDefined();
      expect(bundleLengths()).toEqual([5, 5]);
      expect(signedPrefixes()).toEqual([prefixAt(5)]);
    });

    it('consumes a full block toward the endpoint instead of stopping at the threshold', async () => {
      // The archiver lags at 700 for three blocks (greedy ends 256, 512, 700) and then catches up to 1300, with live
      // ends 956, 1000, 1256 and 1300. Block 4's greedy end (956) passes the threshold, so it resolves the endpoint
      // within the checkpoint cap (1000) and consumes a full block toward it, ending inside the bucket that ends at
      // 1000. Block 5 is final and finishes on 1000.
      mockSubslots(5);
      job.updateConfig({ maxBlocksPerCheckpoint: 5 });
      streamingInbox.set(leaves(700), [256n, 512n, 700n]);
      betweenBlocks(3, () => {
        streamingInbox.append(leaves(256, 701), { closeBucket: true });
        streamingInbox.append(leaves(44, 957), { closeBucket: true });
        streamingInbox.append(leaves(256, 1001), { closeBucket: true });
        streamingInbox.append(leaves(44, 1257), { closeBucket: true });
      });

      const { lastBlock } = await setupMultipleBlocks(5, [1, 1, 1, 1, 1]);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(lastBlock));

      const checkpoint = await job.executeAndAwait();

      expect(checkpoint).toBeDefined();
      expect(bundleLengths()).toEqual([256, 256, 188, 256, 44]);
      expect(signedPrefixes().slice(-2)).toEqual([prefixAt(956), prefixAt(1000)]);
      // Block 4 asks for the whole checkpoint cap; block 5, being final, only for what it can carry.
      expect(inbox.getBucketAtOrBeforeTotal.mock.calls.map(call => call[0])).toEqual([1024n, 1024n]);
      expect(preflightTotals()).toEqual([1000n, 1000n]);
    });

    it('takes the safe local step when the resolved endpoint is behind the cursor on a non-final block', async () => {
      // The bucket the cursor sits in ends at 1000, which the archiver has not synced, so nothing above 700 resolves
      // within the bound. The block still advances to the threshold rather than consuming nothing.
      mockSubslots(5);
      job.updateConfig({ maxBlocksPerCheckpoint: 5 });
      streamingInbox.set(leaves(700), [256n, 512n, 700n]);
      betweenBlocks(3, () => {
        streamingInbox.append(leaves(200, 701), { closeBucket: false });
        streamingInbox.setBucketEnds([256n, 512n, 1000n]);
      });
      const blocksBuiltAtInboxQuery: number[] = [];
      const resolveBucket = inbox.getBucketAtOrBeforeTotal.getMockImplementation()!;
      inbox.getBucketAtOrBeforeTotal.mockImplementation(upperBound => {
        blocksBuiltAtInboxQuery.push(checkpointBuilder.buildBlockCalls.length);
        return resolveBucket(upperBound);
      });

      const { lastBlock } = await setupMultipleBlocks(5, [1, 1, 1, 1, 1]);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(lastBlock));

      await job.executeAndAwait();

      expect(bundleLengths().slice(0, 4)).toEqual([256, 256, 188, 68]);
      // The fourth block did consult L1; its endpoint was simply not usable, so it took the safe local step.
      expect(blocksBuiltAtInboxQuery[0]).toEqual(3);
      expect(signedPrefixes()[3]).toEqual(prefixAt(768));
    });

    it('splits a bucket on a block that consulted L1, then finishes the checkpoint on the next one', async () => {
      // Live ends 750, 1006 and 1024 above the cursor. A block bounded by its own reach would pick 750 and strand
      // the bucket ending at 1024; the checkpoint-wide bound lets block 4 take a full block into the 1006 bucket and
      // block 5 finish at 1024.
      mockSubslots(5);
      job.updateConfig({ maxBlocksPerCheckpoint: 5 });
      streamingInbox.set(leaves(700), [256n, 512n, 700n]);
      betweenBlocks(3, () => {
        streamingInbox.append(leaves(50, 701), { closeBucket: true });
        streamingInbox.append(leaves(256, 751), { closeBucket: true });
        streamingInbox.append(leaves(18, 1007), { closeBucket: true });
      });

      const { lastBlock } = await setupMultipleBlocks(5, [1, 1, 1, 1, 1]);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(lastBlock));

      const checkpoint = await job.executeAndAwait();

      expect(checkpoint).toBeDefined();
      expect(bundleLengths()).toEqual([256, 256, 188, 256, 68]);
      // Block 4 ends mid-bucket at 956 and signs the hash there, not the resolved endpoint's at 1024.
      expect(signedPrefixes().slice(-2)).toEqual([prefixAt(956), prefixAt(1024)]);
      expect(preflightTotals()).toEqual([1024n, 1024n]);
    });

    it('does not consult L1 while a large backlog is consumed in steps below the threshold', async () => {
      // Everything is observed from the first block, but blocks 1..3 end at 256, 512 and 768, none of them above the
      // threshold, so only the final block resolves an endpoint.
      mockSubslots(4);
      job.updateConfig({ maxBlocksPerCheckpoint: 4 });
      streamingInbox.set(leaves(1124), [100n, 356n, 612n, 868n, 1124n]);
      const blocksBuiltAtInboxQuery: number[] = [];
      const resolveBucket = inbox.getBucketAtOrBeforeTotal.getMockImplementation()!;
      inbox.getBucketAtOrBeforeTotal.mockImplementation(upperBound => {
        blocksBuiltAtInboxQuery.push(checkpointBuilder.buildBlockCalls.length);
        return resolveBucket(upperBound);
      });

      const { lastBlock } = await setupMultipleBlocks(4, [1, 1, 1, 1]);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(lastBlock));

      await job.executeAndAwait();

      expect(bundleLengths()).toEqual([256, 256, 256, 100]);
      expect(blocksBuiltAtInboxQuery).toEqual([3]);
    });

    it('stops at the last endpoint within the cap rather than signing the greedy 1024', async () => {
      // Live ends 100/356/612/868/1124 with the whole backlog observed: 1124 is past the cap, so the checkpoint ends
      // at 868 and the sub-slots after it consume nothing.
      mockSubslots(5);
      job.updateConfig({ maxBlocksPerCheckpoint: 5 });
      streamingInbox.set(leaves(1124), [100n, 356n, 612n, 868n, 1124n]);

      const { lastBlock } = await setupMultipleBlocks(5, [1, 1, 1, 1, 1]);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(lastBlock));

      const checkpoint = await job.executeAndAwait();

      expect(checkpoint).toBeDefined();
      expect(bundleLengths()).toEqual([256, 256, 256, 100, 0]);
      expect(signedPrefixes().slice(-2)).toEqual([prefixAt(868), prefixAt(868)]);
      expect(preflightTotals()).toEqual([868n, 868n]);
    });

    it('ends the final block on the endpoint even when the safe local step reaches further', async () => {
      // The archiver holds 500 messages but only 300 of them are in closed buckets. The final block's safe local
      // step would take all 500, which is not a live bucket end and cannot be published; it must take 300.
      mockSubslots(2);
      job.updateConfig({ maxBlocksPerCheckpoint: 2 });
      streamingInbox.set(leaves(500), [300n]);

      const { lastBlock } = await setupMultipleBlocks(2, [1, 1]);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(lastBlock));

      const checkpoint = await job.executeAndAwait();

      expect(checkpoint).toBeDefined();
      expect(bundleLengths()).toEqual([256, 44]);
      expect(signedPrefixes().at(-1)).toEqual(prefixAt(300));
      expect(preflightTotals()).toEqual([300n, 300n]);
    });

    it('reuses the endpoint snapshot on a block that ends exactly on the resolved endpoint', async () => {
      // Same shape as above: the final block lands on 300, the endpoint the resolver read and authenticated against
      // the cursor. That snapshot is the bundle, so the prefix [256, 300) is read once and not again.
      mockSubslots(2);
      job.updateConfig({ maxBlocksPerCheckpoint: 2 });
      streamingInbox.set(leaves(500), [300n]);

      const { lastBlock } = await setupMultipleBlocks(2, [1, 1]);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(lastBlock));

      const checkpoint = await job.executeAndAwait();

      expect(checkpoint).toBeDefined();
      expect(bundleLengths()).toEqual([256, 44]);
      expect(signedPrefixes().at(-1)).toEqual(prefixAt(300));
      expect(rangeReads()).toEqual([
        [0n, 256n],
        [256n, 300n],
      ]);
    });

    it('reads its own range on a block that ends short of the resolved endpoint', async () => {
      // Block 4 crosses the threshold, resolves the endpoint at 1024 and takes a full block toward it, stopping at
      // 956. The endpoint's range is not the bundle, so the block reads [700, 956) itself and signs the hash there.
      mockSubslots(5);
      job.updateConfig({ maxBlocksPerCheckpoint: 5 });
      streamingInbox.set(leaves(700), [256n, 512n, 700n]);
      betweenBlocks(3, () => {
        streamingInbox.append(leaves(50, 701), { closeBucket: true });
        streamingInbox.append(leaves(256, 751), { closeBucket: true });
        streamingInbox.append(leaves(18, 1007), { closeBucket: true });
      });

      const { lastBlock } = await setupMultipleBlocks(5, [1, 1, 1, 1, 1]);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(lastBlock));

      const checkpoint = await job.executeAndAwait();

      expect(checkpoint).toBeDefined();
      expect(bundleLengths()).toEqual([256, 256, 188, 256, 68]);
      expect(signedPrefixes().slice(-2)).toEqual([prefixAt(956), prefixAt(1024)]);
      expect(rangeReadsFrom(700)).toEqual([
        [700n, 1024n],
        [700n, 956n],
      ]);
    });

    it('reads its own range on a block that ends past the resolved endpoint', async () => {
      // The archiver's synced tip catches up twice, so the tip is mocked directly rather than moved between two
      // blocks. Block 4 sees 900 messages and live ends up to 750: the safe local step (768) reaches past that
      // endpoint, so the block takes 768 and must read [700, 768) rather than carry the hash at 750. The final
      // block sees the whole log and finishes on the live end at 1000.
      mockSubslots(5);
      job.updateConfig({ maxBlocksPerCheckpoint: 5 });
      streamingInbox.set(leaves(1000), [256n, 512n, 700n, 750n, 1000n]);
      const syncedTips = [700n, 700n, 700n, 900n];
      l1ToL2MessageSource.getSyncedMessagePosition.mockImplementation(() =>
        Promise.resolve(streamingInbox.positionAt(syncedTips[checkpointBuilder.buildBlockCalls.length] ?? 1000n)),
      );

      const { lastBlock } = await setupMultipleBlocks(5, [1, 1, 1, 1, 1]);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(lastBlock));

      const checkpoint = await job.executeAndAwait();

      expect(checkpoint).toBeDefined();
      expect(bundleLengths()).toEqual([256, 256, 188, 68, 232]);
      expect(signedPrefixes().slice(-2)).toEqual([prefixAt(768), prefixAt(1000)]);
      expect(rangeReadsFrom(700)).toEqual([
        [700n, 750n],
        [700n, 768n],
      ]);
    });

    it('selects 800 rather than signing 956 after partial blocks reached 700 for live ends 444/700/800/1056', async () => {
      // The archiver lags at 700 for three blocks (greedy ends 256, 512, 700) and then catches up to 1056. The
      // final block's lookup is bounded by what it alone can carry, so it takes 800, not 1056.
      mockSubslots(4);
      job.updateConfig({ maxBlocksPerCheckpoint: 4 });
      streamingInbox.set(leaves(700), [444n, 700n]);
      betweenBlocks(3, () => {
        streamingInbox.append(leaves(100, 701), { closeBucket: true });
        streamingInbox.append(leaves(256, 801), { closeBucket: true });
      });

      const { lastBlock } = await setupMultipleBlocks(4, [1, 1, 1, 1]);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(lastBlock));

      const checkpoint = await job.executeAndAwait();

      expect(checkpoint).toBeDefined();
      expect(bundleLengths()).toEqual([256, 256, 188, 100]);
      expect(signedPrefixes().at(-1)).toEqual(prefixAt(800));
      expect(inbox.getBucketAtOrBeforeTotal).toHaveBeenCalledTimes(1);
      expect(inbox.getBucketAtOrBeforeTotal).toHaveBeenCalledWith(956n);
    });

    it('clears a full backlog by the fourth block and consumes nothing in the sub-slots after it', async () => {
      // Live ends 256/512/768/1000 with 1300 observed. Block 4's greedy end (1024) passes the threshold, so it
      // resolves 1000 and lands on it; the checkpoint is publishable from there on.
      mockSubslots(8);
      job.updateConfig({ maxBlocksPerCheckpoint: 8 });
      streamingInbox.set(leaves(1300), [256n, 512n, 768n, 1000n]);

      const { lastBlock } = await setupMultipleBlocks(8, [1, 1, 1, 1, 1, 1, 1, 1]);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(lastBlock));

      const checkpoint = await job.executeAndAwait();

      expect(checkpoint).toBeDefined();
      expect(bundleLengths()).toEqual([256, 256, 256, 232, 0, 0, 0, 0]);
      expect(signedPrefixes().slice(-5)).toEqual(Array(5).fill(prefixAt(1000)));
      // Past the threshold every later block resolves again; none of them can advance beyond 1000.
      expect(inbox.getBucketAtOrBeforeTotal).toHaveBeenCalledTimes(5);
      expect(preflightTotals()).toEqual([1000n, 1000n]);
    });

    it('publishes the full backlog even when the blocks after the crossing block are lost', async () => {
      mockSubslots(8);
      job.updateConfig({ maxBlocksPerCheckpoint: 8 });
      streamingInbox.set(leaves(1300), [256n, 512n, 768n, 1000n]);
      betweenBlocks(4, () => (checkpointBuilder.errorOnBuild = new Error('builder unavailable')));

      const { lastBlock } = await setupMultipleBlocks(8, [1, 1, 1, 1, 1, 1, 1, 1]);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(lastBlock));

      const checkpoint = await job.executeAndAwait();

      expect(checkpoint).toBeDefined();
      expect(preflightTotals()).toEqual([1000n, 1000n]);
      expect(publisher.enqueueProposeCheckpoint).toHaveBeenCalledTimes(1);
    });

    it('treats the block that reaches the checkpoint block cap as the final block', async () => {
      // Eight sub-slots on the timetable but only four blocks allowed: the fourth has to land on a live bucket end.
      mockSubslots(8);
      job.updateConfig({ maxBlocksPerCheckpoint: 4 });
      streamingInbox.set(leaves(900), [256n, 512n, 868n]);

      const { lastBlock } = await setupMultipleBlocks(4, [1, 1, 1, 1]);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(lastBlock));

      const checkpoint = await job.executeAndAwait();

      expect(checkpoint).toBeDefined();
      expect(bundleLengths()).toEqual([256, 256, 256, 100]);
      expect(preflightTotals()).toEqual([868n, 868n]);
    });

    it('gossips the cap block standalone when the operator cap is below the timetable capacity', async () => {
      // Three sub-slots on the timetable but only two blocks allowed: block two ends the checkpoint's Inbox
      // consumption, yet the schedule does not flag it as last, so it is gossiped on its own and nothing is held.
      mockSubslots(3);
      job.updateConfig({ maxBlocksPerCheckpoint: 2 });
      streamingInbox.set(leaves(300), [256n, 300n]);

      const { lastBlock } = await setupMultipleBlocks(2, [1, 1]);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(lastBlock));

      const checkpoint = await job.executeAndAwait();

      expect(checkpoint).toBeDefined();
      expect(bundleLengths()).toEqual([256, 44]);
      expect(inbox.getBucketAtOrBeforeTotal).toHaveBeenCalledWith(300n);
      expect(p2p.broadcastProposal).toHaveBeenCalledTimes(2);
      expect(validatorClient.createCheckpointProposal.mock.calls[0][4]).toBeUndefined();
      expect(checkpointMetrics.noteCheckpointBlockBuilt).toHaveBeenLastCalledWith(expect.any(Number), {
        isFirstBlock: false,
        isLastBlock: false,
      });
    });

    it('builds a forced tx-less block to end the checkpoint when the timetable runs out', async () => {
      // Three sub-slots are configured but only two can start: the second block's completion overruns, so the
      // cursor is left at 512 with no block having landed on a live bucket end.
      mockSubslotsRunningOut(2, 3);
      // Before the ideal last-block build time, so the forced block gets that deadline rather than the hard stop.
      dateProvider.setTime((job.getTimetable().getLastBlockBuildTime(SlotNumber(newSlotNumber)) - 1) * 1000);
      streamingInbox.set(leaves(700), [256n, 512n, 700n]);

      const { lastBlock } = await setupMultipleBlocks(3, [1, 1, 0]);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(lastBlock));

      const checkpoint = await job.executeAndAwait();

      expect(checkpoint).toBeDefined();
      expect(bundleLengths()).toEqual([256, 256, 188]);
      expect(signedPrefixes().at(-1)).toEqual(prefixAt(700));
      expect(preflightTotals()).toEqual([700n, 700n]);
      // The forced block is bounded by the proposer's last-block build time, never by the attestation deadline.
      const forcedDeadline = checkpointBuilder.buildBlockCalls[2].opts.deadline;
      expect(forcedDeadline).toEqual(
        new Date(job.getTimetable().getLastBlockBuildTime(SlotNumber(newSlotNumber)) * 1000),
      );
      expect(forcedDeadline!.getTime()).toBeLessThan(
        job.getTimetable().getAttestationDeadline(SlotNumber(newSlotNumber)) * 1000,
      );
    });

    it('signs the forced block with the same proposal options as every other block', async () => {
      mockSubslotsRunningOut(2, 3);
      job.updateConfig({ invalidBlockProposalIndexWithinCheckpoint: IndexWithinCheckpoint(2) });
      streamingInbox.set(leaves(700), [256n, 512n, 700n]);

      const { blocks, lastBlock } = await setupMultipleBlocks(3, [1, 1, 0]);
      blocks.forEach((block, i) => (block.indexWithinCheckpoint = IndexWithinCheckpoint(i)));
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(lastBlock));

      await job.executeAndAwait();

      expect(bundleLengths()).toEqual([256, 256, 188]);
      // The forced tail block is the one at the configured index, so it is the only one flagged invalid.
      expect(
        validatorClient.createBlockProposal.mock.calls.map(call => call[7]?.broadcastInvalidBlockProposal),
      ).toEqual([false, false, true]);
    });

    it('builds the forced block after a block that consulted L1 and ended inside a bucket', async () => {
      // Block 4 crosses the threshold and stops at 956, inside the bucket that ends at 1006; having consulted L1 is
      // not the same as having ended on an endpoint, so the tail still has to be built.
      mockSubslotsRunningOut(4, 5);
      streamingInbox.set(leaves(700), [256n, 512n, 700n]);
      betweenBlocks(3, () => {
        streamingInbox.append(leaves(50, 701), { closeBucket: true });
        streamingInbox.append(leaves(256, 751), { closeBucket: true });
        streamingInbox.append(leaves(18, 1007), { closeBucket: true });
      });

      const { lastBlock } = await setupMultipleBlocks(5, [1, 1, 1, 1, 0]);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(lastBlock));

      const checkpoint = await job.executeAndAwait();

      expect(checkpoint).toBeDefined();
      expect(bundleLengths()).toEqual([256, 256, 188, 256, 68]);
      expect(signedPrefixes().at(-1)).toEqual(prefixAt(1024));
      expect(preflightTotals()).toEqual([1024n, 1024n]);
    });

    it('builds the forced block after an ordinary block that consumed nothing', async () => {
      // Block 3 builds on txs alone with nothing new to consume, so the cursor is still at the unaligned 512 when
      // the schedule runs out. The endpoint that closes at 700 only becomes visible afterwards.
      mockSubslotsRunningOut(3, 4);
      streamingInbox.set(leaves(512), [256n, 512n]);
      betweenBlocks(3, () => streamingInbox.append(leaves(188, 513), { closeBucket: true }));

      const { lastBlock } = await setupMultipleBlocks(4, [1, 1, 1, 0]);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(lastBlock));

      const checkpoint = await job.executeAndAwait();

      expect(checkpoint).toBeDefined();
      expect(bundleLengths()).toEqual([256, 256, 0, 188]);
      expect(signedPrefixes().at(-1)).toEqual(prefixAt(700));
      expect(preflightTotals()).toEqual([700n, 700n]);
    });

    it('builds no forced block when the cursor already sits on a live endpoint', async () => {
      mockSubslotsRunningOut(3, 4);
      streamingInbox.set(leaves(700), [256n, 512n, 700n]);

      const { lastBlock } = await setupMultipleBlocks(3, [1, 1, 1]);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(lastBlock));

      const checkpoint = await job.executeAndAwait();

      expect(checkpoint).toBeDefined();
      expect(bundleLengths()).toEqual([256, 256, 188]);
      // The tail check still resolves once; it just finds nothing to build.
      expect(inbox.getBucketAtOrBeforeTotal).toHaveBeenCalledTimes(1);
      expect(preflightTotals()).toEqual([700n, 700n]);
    });

    it('abandons the checkpoint when the forced block finds no live endpoint above the cursor', async () => {
      // Only one closed bucket, at 256; the blocks consumed past it and nothing above the cursor is live.
      mockSubslotsRunningOut(2, 3);
      streamingInbox.set(leaves(700), [256n]);

      const { lastBlock } = await setupMultipleBlocks(2, [1, 1]);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(lastBlock));

      const checkpoint = await job.executeAndAwait();

      expect(checkpoint).toBeUndefined();
      expect(checkpointBuilder.buildBlockCalls).toHaveLength(2);
      expect(publisher.enqueueProposeCheckpoint).not.toHaveBeenCalled();
      expect(metrics.recordCheckpointProposalFailed).toHaveBeenCalledWith('inbox_completion_unresolved');
    });

    it('abandons the checkpoint when the final block cannot complete at a live endpoint', async () => {
      // 900 messages in one open bucket: greedy blocks reach 256 and 512, and the final block's reachable bound
      // (768) has no live bucket end at or above the cursor, so no checkpoint ending here can be published.
      mockSubslots(3);
      job.updateConfig({ maxBlocksPerCheckpoint: 3 });
      streamingInbox.set(leaves(900), []);

      const { lastBlock } = await setupMultipleBlocks(3, [1, 1, 1]);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(lastBlock));

      const checkpoint = await job.executeAndAwait();

      expect(checkpoint).toBeUndefined();
      expect(checkpointBuilder.buildBlockCalls).toHaveLength(2);
      expect(p2p.broadcastCheckpointProposal).not.toHaveBeenCalled();
      expect(publisher.enqueueProposeCheckpoint).not.toHaveBeenCalled();
      expect(metrics.recordCheckpointProposalFailed).toHaveBeenCalledWith('inbox_completion_unresolved');
    });

    it('retries completion on a later block when no live endpoint is reachable yet', async () => {
      // Completion is entered on the fourth block, but L1 has closed no bucket at or below the bound yet; the block
      // consumes nothing and the final block resolves the endpoint once it appears.
      mockSubslots(5);
      job.updateConfig({ maxBlocksPerCheckpoint: 5 });
      streamingInbox.set(leaves(1000), []);
      betweenBlocks(4, () => streamingInbox.setBucketEnds([1000n]));

      const { lastBlock } = await setupMultipleBlocks(5, [1, 1, 1, 1, 1]);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(lastBlock));

      const checkpoint = await job.executeAndAwait();

      expect(checkpoint).toBeDefined();
      expect(bundleLengths()).toEqual([256, 256, 256, 0, 232]);
      expect(inbox.getBucketAtOrBeforeTotal).toHaveBeenCalledTimes(2);
    });

    it('abandons the checkpoint when the local message prefix changes under already signed blocks', async () => {
      mockSubslots(2);
      streamingInbox.set(leaves(5));
      // A content-changing L1 reorg replaces the messages the first block consumed before the second block builds.
      betweenBlocks(1, () => streamingInbox.set(leaves(5, 1000)));

      const { lastBlock } = await setupMultipleBlocks(2, [1, 1]);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(lastBlock));

      const checkpoint = await job.executeAndAwait();

      expect(checkpoint).toBeUndefined();
      expect(checkpointBuilder.buildBlockCalls).toHaveLength(1);
      expect(publisher.enqueueProposeCheckpoint).not.toHaveBeenCalled();
      expect(metrics.recordCheckpointProposalFailed).toHaveBeenCalledWith('inbox_prefix_reorged');
    });

    it('abandons the slot when the pre-gossip preflight rejects the checkpoint', async () => {
      mockSubslots(1);
      streamingInbox.set(leaves(5));
      publisher.validateCheckpointHeaderAndInbox.mockRejectedValue(new Error('Rollup__InboxTotalNotAtBucketBoundary'));

      const { lastBlock } = await setupMultipleBlocks(1, [1]);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(lastBlock));

      const checkpoint = await job.executeAndAwait();

      expect(checkpoint).toBeUndefined();
      expect(p2p.broadcastCheckpointProposal).not.toHaveBeenCalled();
      expect(metrics.recordCheckpointProposalFailed).toHaveBeenCalledWith('header_validation_failed');
    });

    it('re-runs the preflight before publishing and takes its bucket hint', async () => {
      mockSubslots(1);
      streamingInbox.set(leaves(5));
      publisher.validateCheckpointHeaderAndInbox.mockResolvedValueOnce(3n).mockResolvedValueOnce(4n);

      const { lastBlock } = await setupMultipleBlocks(1, [1]);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(lastBlock));

      await job.executeAndAwait();

      expect(publisher.validateCheckpointHeaderAndInbox).toHaveBeenCalledTimes(2);
      // The pre-gossip call carries the build-time simulation plan; the pre-publication call carries no synthetic
      // overrides, so L1's real parent and prune state decide.
      expect(publisher.validateCheckpointHeaderAndInbox.mock.calls[1][2]).toBeUndefined();
      expect(publisher.enqueueProposeCheckpoint.mock.calls[0][3]).toBe(4n);
    });

    it('abandons publication when the pre-publication preflight rejects the checkpoint', async () => {
      mockSubslots(1);
      streamingInbox.set(leaves(5));
      publisher.validateCheckpointHeaderAndInbox
        .mockResolvedValueOnce(3n)
        .mockRejectedValueOnce(new Error('Rollup__UnexpectedParentCheckpoint'));

      const { lastBlock } = await setupMultipleBlocks(1, [1]);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(lastBlock));

      const publishFailed = jest.fn();
      job.eventEmitter.on('checkpoint-publish-failed', publishFailed);

      const checkpoint = await job.executeAndAwait();

      // The checkpoint was built and gossiped, but never sent.
      expect(checkpoint).toBeDefined();
      expect(publisher.enqueueProposeCheckpoint).not.toHaveBeenCalled();
      expect(metrics.recordCheckpointProposalFailed).toHaveBeenCalledWith('publication_preflight_failed');
      expect(publishFailed).toHaveBeenCalledWith({ slot: SlotNumber(newSlotNumber) });
    });

    it('abandons publication when the archiver no longer holds the checkpoint blocks', async () => {
      mockSubslots(1);
      streamingInbox.set(leaves(5));
      // The archiver pruned the built block (or holds a different one at that number) by the time the slot arrives.
      l2BlockSource.getBlockData.mockResolvedValue(undefined);

      const { lastBlock } = await setupMultipleBlocks(1, [1]);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(lastBlock));

      const checkpoint = await job.executeAndAwait();

      expect(checkpoint).toBeDefined();
      expect(publisher.enqueueProposeCheckpoint).not.toHaveBeenCalled();
      expect(metrics.recordCheckpointProposalFailed).toHaveBeenCalledWith('checkpoint_blocks_pruned');
    });

    it('publishes despite pruned blocks when the parent checkpoint gate is skipped', async () => {
      mockSubslots(1);
      streamingInbox.set(leaves(5));
      // Rejecting the parent this checkpoint descends from is what prunes these blocks, so under the flag that asks
      // for exactly that descendant the prune must not abandon the slot.
      job.updateConfig({ skipWaitForValidParentCheckpointOnL1: true });
      l2BlockSource.getBlockData.mockResolvedValue(undefined);

      const { lastBlock } = await setupMultipleBlocks(1, [1]);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(lastBlock));

      await job.executeAndAwait();

      expect(publisher.enqueueProposeCheckpoint).toHaveBeenCalledTimes(1);
      expect(metrics.recordCheckpointProposalFailed).not.toHaveBeenCalledWith('checkpoint_blocks_pruned');
    });

    // The preflights are L1 simulations awaited inside the duty; a slow provider must not carry the job past the
    // point at which its signature or its send could still land.
    describe('preflight deadlines', () => {
      const attestationDeadlineMs = () => job.getTimetable().getAttestationDeadline(SlotNumber(newSlotNumber)) * 1000;
      const l1PublishDeadlineMs = () =>
        (Number(l1Constants.l1GenesisTime) + newSlotNumber * slotDuration + slotDuration - ethereumSlotDuration) * 1000;

      it('does not sign the checkpoint when the pre-gossip preflight resolves after the attestation deadline', async () => {
        mockSubslots(1);
        streamingInbox.set(leaves(2));
        publisher.validateCheckpointHeaderAndInbox.mockImplementation(() => {
          dateProvider.setTime(attestationDeadlineMs() + 1_000);
          return Promise.resolve(0n);
        });
        await setupMultipleBlocks(1, [1]);

        const checkpoint = await job.executeAndAwait();

        expect(checkpoint).toBeUndefined();
        expect(validatorClient.createCheckpointProposal).not.toHaveBeenCalled();
        expect(p2p.broadcastCheckpointProposal).not.toHaveBeenCalled();
        expect(metrics.recordCheckpointProposalFailed).toHaveBeenCalledWith('header_validation_timeout');
      });

      it('abandons a pre-gossip preflight that does not answer within the remaining attestation window', async () => {
        mockSubslots(1);
        streamingInbox.set(leaves(2));
        publisher.validateCheckpointHeaderAndInbox.mockImplementation(() => new Promise<bigint>(() => {}));
        await setupMultipleBlocks(1, [1]);
        // Once the block is built there are 200ms left to gossip a proposal validators could still attest to.
        const completeCheckpoint = checkpointBuilder.completeCheckpoint.bind(checkpointBuilder);
        jest.spyOn(checkpointBuilder, 'completeCheckpoint').mockImplementation(() => {
          dateProvider.setTime(attestationDeadlineMs() - 200);
          return completeCheckpoint();
        });

        const checkpoint = await job.executeAndAwait();

        expect(checkpoint).toBeUndefined();
        expect(validatorClient.createCheckpointProposal).not.toHaveBeenCalled();
        expect(metrics.recordCheckpointProposalFailed).toHaveBeenCalledWith('header_validation_timeout');
      });

      it('does not sign the checkpoint when the job is interrupted while the pre-gossip preflight runs', async () => {
        mockSubslots(1);
        streamingInbox.set(leaves(2));
        publisher.validateCheckpointHeaderAndInbox.mockImplementation(() => {
          job.interrupt();
          return Promise.resolve(0n);
        });
        await setupMultipleBlocks(1, [1]);

        const checkpoint = await job.executeAndAwait();

        expect(checkpoint).toBeUndefined();
        expect(validatorClient.createCheckpointProposal).not.toHaveBeenCalled();
        expect(p2p.broadcastCheckpointProposal).not.toHaveBeenCalled();
      });

      it('does not enqueue the checkpoint when the pre-publication preflight resolves after the L1 publish deadline', async () => {
        mockSubslots(1);
        streamingInbox.set(leaves(2));
        publisher.validateCheckpointHeaderAndInbox.mockResolvedValueOnce(0n).mockImplementationOnce(() => {
          dateProvider.setTime(l1PublishDeadlineMs() + 1_000);
          return Promise.resolve(0n);
        });
        const { lastBlock } = await setupMultipleBlocks(1, [1]);
        validatorClient.collectAttestations.mockResolvedValue(getAttestations(lastBlock));

        const checkpoint = await job.executeAndAwait();

        expect(checkpoint).toBeDefined();
        expect(publisher.enqueueProposeCheckpoint).not.toHaveBeenCalled();
        expect(metrics.recordCheckpointProposalFailed).toHaveBeenCalledWith('publication_preflight_timeout');
      });

      it('abandons a pre-publication preflight that does not answer before the L1 publish deadline', async () => {
        mockSubslots(1);
        streamingInbox.set(leaves(2));
        publisher.validateCheckpointHeaderAndInbox
          .mockResolvedValueOnce(0n)
          .mockImplementationOnce(() => new Promise<bigint>(() => {}));
        const { lastBlock } = await setupMultipleBlocks(1, [1]);
        // Attestations arrive with 200ms left before the last L1 block of the target slot.
        validatorClient.collectAttestations.mockImplementation(() => {
          dateProvider.setTime(l1PublishDeadlineMs() - 200);
          return Promise.resolve(getAttestations(lastBlock));
        });

        const checkpoint = await job.executeAndAwait();

        expect(checkpoint).toBeDefined();
        expect(publisher.enqueueProposeCheckpoint).not.toHaveBeenCalled();
        expect(metrics.recordCheckpointProposalFailed).toHaveBeenCalledWith('publication_preflight_timeout');
      });
    });
  });

  // The injected checkpoint-phase hook is the barrier an e2e test uses to change L1 between two blocks of one
  // checkpoint. What makes it usable is exactly where it sits: after the block is committed to the proposer's own
  // archiver and before that block reaches the network or the next block freezes its message range.
  describe('checkpoint phase test hooks', () => {
    const leaves = (count: number, from = 1) => times(count, i => new Fr(from + i));

    /** Mocks `count` sub-slots, the last one flagged as the checkpoint's final block. */
    const mockSubslots = (hookedJob: TestCheckpointProposalJob, count: number) => {
      const spy = jest.spyOn(hookedJob.getTimetable(), 'selectNextSubslot');
      for (let i = 0; i < count; i++) {
        spy.mockReturnValueOnce(subslot(10 + 8 * i, i, i === count - 1));
      }
      spy.mockReturnValue(noSubslot());
      jest.spyOn(hookedJob.getTimetable(), 'getMaxBlocksPerCheckpoint').mockReturnValue(count);
    };

    /** Creates a job whose hook records every event it receives, over a timetable that fits multiple blocks. */
    const createHookedJob = (onCheckpointPhase: (event: CheckpointProposalJobTestEvent) => Promise<void>) => {
      const hookedJob = createCheckpointProposalJob({ testHooks: { onCheckpointPhase } });
      hookedJob.setTimetable(makeProposerTimetable({ l1Constants, blockDurationMs: 3000 }));
      return hookedJob;
    };

    it('fires once for every block built, in order, with that block’s identity', async () => {
      const events: CheckpointProposalJobTestEvent[] = [];
      // The block the builder just returned, hashed while the hook holds it: completing the checkpoint renumbers and
      // re-chains the seeded blocks afterwards, so their final hashes are not the ones the blocks had here.
      const hashesWhenHeld: BlockHash[] = [];
      const hookedJob = createHookedJob(async event => {
        events.push(event);
        hashesWhenHeld.push(await checkpointBuilder.getBuiltBlocks().at(-1)!.hash());
      });
      mockSubslots(hookedJob, 2);
      const { blocks, lastBlock } = await setupMultipleBlocks(2, [2, 1]);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(lastBlock));

      await hookedJob.executeAndAwait();

      expect(events.map(e => e.phase)).toEqual(['block-ready-to-broadcast', 'block-ready-to-broadcast']);
      expect(events.map(e => e.blockNumber)).toEqual(blocks.map(b => b.number));
      expect(events.map(e => e.indexWithinCheckpoint)).toEqual([0, 1]);
      expect(events.map(e => e.slot)).toEqual([SlotNumber(newSlotNumber), SlotNumber(newSlotNumber)]);
      expect(events.map(e => e.checkpointNumber)).toEqual([checkpointNumber, checkpointNumber]);
      expect(events.map(e => e.blockHash)).toEqual(hashesWhenHeld);
      // Only the checkpoint's final block travels with the checkpoint proposal rather than on its own.
      expect(events.map(e => e.isStandalone)).toEqual([true, false]);
      // One sub-slot is left after block zero of a two-block checkpoint, and none after the last.
      expect(events.map(e => e.remainingBuildSubslots)).toEqual([1, 0]);
    });

    it('fires after the block is stored by the archiver and before it is gossiped', async () => {
      const observed: { stored: boolean; broadcast: boolean }[] = [];
      const hookedJob = createHookedJob(() => {
        observed.push({
          stored: blockSink.addBlock.mock.calls.length > observed.length,
          broadcast: p2p.broadcastProposal.mock.calls.length > 0,
        });
        return Promise.resolve();
      });
      mockSubslots(hookedJob, 2);
      const { lastBlock } = await setupMultipleBlocks(2, [2, 1]);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(lastBlock));

      await hookedJob.executeAndAwait();

      // At block zero's hook the block is already in the archiver and nothing has been gossiped yet. The second
      // hook sees the first block's gossip, which is what proves the first hook ran ahead of it.
      expect(observed).toEqual([
        { stored: true, broadcast: false },
        { stored: true, broadcast: true },
      ]);
    });

    it('holds the standalone gossip and the next block until the hook resolves', async () => {
      const { promise: held, resolve: release } = promiseWithResolvers<void>();
      const { promise: entered, resolve: markEntered } = promiseWithResolvers<void>();
      const hookedJob = createHookedJob(async event => {
        if (event.indexWithinCheckpoint === 0) {
          markEntered();
          await held;
        }
      });
      mockSubslots(hookedJob, 2);
      const { lastBlock } = await setupMultipleBlocks(2, [2, 1]);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(lastBlock));

      const running = hookedJob.executeAndAwait();
      await entered;
      // While the hook is held, block zero has not reached the network and block one has not been built.
      expect(p2p.broadcastProposal).not.toHaveBeenCalled();
      expect(checkpointBuilder.buildBlockCalls).toHaveLength(1);

      release();
      await running;
      expect(checkpointBuilder.buildBlockCalls).toHaveLength(2);
      expect(p2p.broadcastProposal).toHaveBeenCalledTimes(1);
    });

    it('reports the message prefix the block signed, before the next block selects its range', async () => {
      const events: CheckpointProposalJobTestEvent[] = [];
      const hookedJob = createHookedJob(event => {
        events.push(event);
        // Messages arriving inside the hook belong to the next block, never to the one that just closed.
        streamingInbox.append(leaves(2, 100 + events.length), { closeBucket: true });
        return Promise.resolve();
      });
      mockSubslots(hookedJob, 2);
      streamingInbox.set(leaves(3));
      publisher.validateCheckpointHeaderAndInbox.mockResolvedValue(0n);
      const { lastBlock } = await setupMultipleBlocks(2, [2, 1]);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(lastBlock));

      await hookedJob.executeAndAwait();

      // Block zero saw three messages; the two appended from its own hook are consumed by block one.
      expect(events.map(e => e.consumedMessageCount)).toEqual([3n, 5n]);
      expect(events.map(e => e.inboxPrefixRef.inboxRollingHash.toString())).toEqual([
        streamingInbox.positionAt(3n).rollingHash.toString(),
        streamingInbox.positionAt(5n).rollingHash.toString(),
      ]);
      expect(checkpointBuilder.buildBlockCalls.map(call => call.opts.l1ToL2Messages?.length)).toEqual([3, 2]);
    });

    it('carries a send deadline that is still open at the first block of the checkpoint', async () => {
      const events: CheckpointProposalJobTestEvent[] = [];
      const hookedJob = createHookedJob(event => {
        events.push(event);
        return Promise.resolve();
      });
      mockSubslots(hookedJob, 2);
      const { lastBlock } = await setupMultipleBlocks(2, [2, 1]);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(lastBlock));

      await hookedJob.executeAndAwait();

      const timetable = hookedJob.getTimetable();
      const expected = new Date(
        (timetable.getCheckpointProposalReceiveDeadline(SlotNumber(newSlotNumber)) - timetable.p2pPropagationTime) *
          1000,
      );
      expect(events.map(e => e.proposalSendDeadline)).toEqual([expected, expected]);
      // The send deadline is downstream of block building: a hook released before it still leaves the checkpoint
      // publishable, which is the budget an e2e gate has to reason about.
      expect(events[0].proposalSendDeadline.getTime()).toBeGreaterThan(
        timetable.getLastBlockBuildTime(SlotNumber(newSlotNumber)) * 1000,
      );
    });

    // A hook that holds the job spends the slot's real budget, so `remainingBuildSubslots` is stale the moment it is
    // read and the event carries the proposer's own scheduling view instead. What that view must model is the build
    // loop's *next iteration*, which does not happen now: the loop waits out the sub-slot this block was built in
    // before re-selecting. Asking the timetable at the current instant instead reports the sub-slot just used
    // whenever the block finished early, which is the ordinary case.
    describe('scheduling view', () => {
      /**
       * Drives the build loop through `indices`, with each sub-slot carrying the deadline the real timetable gives
       * that index, so the schedule queries and the assertions below agree on what a sub-slot is. Non-contiguous
       * indices model sub-slots the loop never built in (a proposer that started late, or a build that failed and
       * was retried), which is exactly where the sub-slot index and the index within the checkpoint diverge.
       */
      const runOverSubslots = async (indices: number[], txsPerBlock: number[]) => {
        const events: CheckpointProposalJobTestEvent[] = [];
        const hookedJob = createHookedJob(event => {
          events.push(event);
          return Promise.resolve();
        });
        const timetable = hookedJob.getTimetable();
        const slot = SlotNumber(newSlotNumber);
        const spy = jest.spyOn(timetable, 'selectNextSubslot');
        indices.forEach((index, i) =>
          spy.mockReturnValueOnce({
            canStart: true,
            index,
            deadline: timetable.getBlockBuildDeadline(slot, index),
            isLastBlock: i === indices.length - 1,
          }),
        );
        spy.mockReturnValue(noSubslot());
        const { lastBlock } = await setupMultipleBlocks(txsPerBlock.length, txsPerBlock);
        validatorClient.collectAttestations.mockResolvedValue(getAttestations(lastBlock));

        await hookedJob.executeAndAwait();
        // The schedule queries call through to the timetable, so the sub-slot mock has to be gone before they are
        // asked anything: it is the build loop's script, not the scheduler under test.
        spy.mockRestore();
        return { events, timetable, slot };
      };

      /**
       * The latest instant at which the timetable would still hand back the sub-slot a block was built in: one
       * minimum block duration before its deadline. The boundary case of a block finishing early, and the one that
       * separates asking the timetable now from asking it for the loop's next iteration.
       */
      const finishedEarly = (timetable: ProposerTimetable, slot: SlotNumber, event: CheckpointProposalJobTestEvent) =>
        timetable.getBlockBuildDeadline(slot, event.subslotIndex) - timetable.minBlockDuration;

      it('answers for the next loop iteration, not for the instant the block finished', async () => {
        const { events, timetable, slot } = await runOverSubslots([0, 1], [2, 1]);
        const first = events[0];
        const early = finishedEarly(timetable, slot, first);

        // The timetable, asked directly, still offers the sub-slot block zero was just built in — the loop has not
        // waited it out yet. Answering the hook with that would call the block it already built "another block".
        expect(timetable.selectNextSubslot(slot, early).index).toEqual(first.subslotIndex);
        expect(first.schedule.selectNextBuildSubslot(early).index).toBeGreaterThan(first.subslotIndex);
        expect(first.schedule.canBuildAnotherBlock(early)).toBe(true);

        // Once the build frame is spent no further block is startable, whenever the question is asked.
        const spent = timetable.getBlockBuildDeadline(slot, timetable.getMaxBlocksPerCheckpoint() - 1);
        expect(first.schedule.selectNextBuildSubslot(spent).canStart).toBe(false);
        expect(first.schedule.canBuildAnotherBlock(spent)).toBe(false);
      });

      // A sub-slot the loop never produced a block in still advances the timetable index, so the sub-slot index and
      // the index within the checkpoint diverge. Comparing the next sub-slot against the checkpoint index would
      // report a sub-slot the loop has already left behind as still available.
      it('reports the sub-slot the block was built in, not its index within the checkpoint', async () => {
        const { events, timetable, slot } = await runOverSubslots([1, 3], [2, 1]);

        expect(events.map(e => e.indexWithinCheckpoint)).toEqual([0, 1]);
        expect(events.map(e => e.subslotIndex)).toEqual([1, 3]);

        const first = events[0];
        const early = finishedEarly(timetable, slot, first);
        // Against the checkpoint index (0) sub-slot one would look like "another block"; it is the one just built.
        expect(first.schedule.selectNextBuildSubslot(early).index).toBeGreaterThan(first.subslotIndex);
        expect(first.schedule.canBuildAnotherBlock(early)).toBe(true);
      });

      // Time left in the slot is not the only bound: the checkpoint's block-count cap stops the loop regardless of
      // how many sub-slots the timetable still offers.
      it('reports no further block once the checkpoint block cap is reached', async () => {
        const events: CheckpointProposalJobTestEvent[] = [];
        const hookedJob = createHookedJob(event => {
          events.push(event);
          return Promise.resolve();
        });
        hookedJob.updateConfig({ maxBlocksPerCheckpoint: 2 });
        const timetable = hookedJob.getTimetable();
        const slot = SlotNumber(newSlotNumber);
        const spy = jest.spyOn(timetable, 'selectNextSubslot');
        [0, 1].forEach(index =>
          spy.mockReturnValueOnce({
            canStart: true,
            index,
            deadline: timetable.getBlockBuildDeadline(slot, index),
            isLastBlock: false,
          }),
        );
        spy.mockReturnValue(noSubslot());
        const { lastBlock } = await setupMultipleBlocks(2, [2, 1]);
        validatorClient.collectAttestations.mockResolvedValue(getAttestations(lastBlock));

        await hookedJob.executeAndAwait();
        spy.mockRestore();

        const [first, second] = events;
        // Sub-slots remain for both, so the only thing stopping a third block is the cap of two.
        expect(first.schedule.canBuildAnotherBlock(finishedEarly(timetable, slot, first))).toBe(true);
        expect(second.schedule.selectNextBuildSubslot(finishedEarly(timetable, slot, second)).canStart).toBe(true);
        expect(second.schedule.canBuildAnotherBlock(finishedEarly(timetable, slot, second))).toBe(false);
      });

      it('exposes this slot’s consensus bounds', async () => {
        const { events, timetable, slot } = await runOverSubslots([0, 1], [2, 1]);
        for (const event of events) {
          expect(event.schedule.getProposalReceiveDeadlineSeconds()).toEqual(
            timetable.getCheckpointProposalReceiveDeadline(slot),
          );
          expect(event.schedule.getProposalReceiveStartSeconds()).toEqual(
            timetable.getCheckpointProposalReceiveStart(slot),
          );
          expect(event.schedule.getAttestationDeadlineSeconds()).toEqual(timetable.getAttestationDeadline(slot));
        }
      });
    });

    it('aborts the checkpoint when the hook throws, without gossiping the block', async () => {
      const hookedJob = createHookedJob(() => Promise.reject(new Error('hook failed')));
      mockSubslots(hookedJob, 2);
      const { lastBlock } = await setupMultipleBlocks(2, [2, 1]);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(lastBlock));

      expect(await hookedJob.executeAndAwait()).toBeUndefined();
      expect(p2p.broadcastProposal).not.toHaveBeenCalled();
      expect(publisher.enqueueProposeCheckpoint).not.toHaveBeenCalled();
    });

    it('builds the same checkpoint with no hooks injected', async () => {
      const plainJob = createCheckpointProposalJob();
      plainJob.setTimetable(makeProposerTimetable({ l1Constants, blockDurationMs: 3000 }));
      mockSubslots(plainJob, 2);
      const { lastBlock } = await setupMultipleBlocks(2, [2, 1]);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(lastBlock));

      expect(await plainJob.executeAndAwait()).toBeDefined();
      expect(checkpointBuilder.buildBlockCalls).toHaveLength(2);
      expect(p2p.broadcastProposal).toHaveBeenCalledTimes(1);
    });
  });

  describe('build single block', () => {
    it('does not build a block if not enough valid txs are collected', async () => {
      // We have enough txs, but not enough valid ones
      job.updateConfig({ minTxsPerBlock: 3, minValidTxsPerBlock: 2 });
      const txs = await timesAsync(3, i => makeTx(i + 1, chainId));
      mockPendingTxs(p2p, txs);

      const checkpointBuilder = mock<CheckpointBuilder>();
      const failedTxs: FailedTx[] = txs.slice(1).map(tx => ({ tx, error: new Error('Invalid tx') }));
      checkpointBuilder.buildBlock.mockRejectedValue(new InsufficientValidTxsError(1, 2, failedTxs));

      const result = await job.buildSingleBlock(checkpointBuilder, {
        blockNumber: newBlockNumber,
        indexWithinCheckpoint: IndexWithinCheckpoint(1),
        buildDeadline: undefined,
        blockTimestamp: 0n,
        txHashesAlreadyIncluded: new Set<string>(),
        l1ToL2Messages: [],
      });

      expect(result).toEqual({ kind: 'skipped', reason: 'insufficient-valid-txs' });
      expect(p2p.handleFailedExecution).toHaveBeenCalledWith(failedTxs.map(ftx => ftx.tx.txHash));
    });

    it('does not build a block if checkpoint builder fails with invalid txs', async () => {
      job.updateConfig({ minTxsPerBlock: 3 });
      const txs = await timesAsync(3, i => makeTx(i + 1, chainId));
      mockPendingTxs(p2p, txs);

      const checkpointBuilder = mock<CheckpointBuilder>();
      const failedTxs: FailedTx[] = txs.slice(1).map(tx => ({ tx, error: new Error('Invalid tx') }));
      checkpointBuilder.buildBlock.mockRejectedValue(new InsufficientValidTxsError(0, 3, failedTxs));

      const result = await job.buildSingleBlock(checkpointBuilder, {
        blockNumber: newBlockNumber,
        indexWithinCheckpoint: IndexWithinCheckpoint(1),
        buildDeadline: undefined,
        blockTimestamp: 0n,
        txHashesAlreadyIncluded: new Set<string>(),
        l1ToL2Messages: [],
      });

      expect(result).toEqual({ kind: 'skipped', reason: 'insufficient-valid-txs' });
      expect(p2p.handleFailedExecution).toHaveBeenCalledWith(failedTxs.map(ftx => ftx.tx.txHash));
    });
  });

  describe('timing edge cases', () => {
    beforeEach(() => {
      // Single-block timetable started at the build-frame opening, so the real timetable selects exactly
      // one block. Tests that mock selectNextSubslot below override this.
      job.setTimetable(makeProposerTimetable({ l1Constants, blockDurationMs: 9000 }));
      dateProvider.setTime(buildFrameStartSeconds() * 1000);
    });

    it('handles insufficient time remaining in slot', async () => {
      // Mock selectNextSubslot to return false (not enough time)
      jest.spyOn(job.getTimetable(), 'selectNextSubslot').mockReturnValue(noSubslot());

      const txs = await Promise.all([makeTx(1, chainId)]);
      p2p.getPendingTxCount.mockResolvedValue(txs.length);
      p2p.hasEligiblePendingTxs.mockImplementation(minCount => Promise.resolve(txs.length >= minCount));
      p2p.iterateEligiblePendingTxs.mockImplementation(() => mockTxIterator(Promise.resolve(txs)));

      const checkpoint = await job.executeAndAwait();

      // Should return undefined when no time available
      expect(checkpoint).toBeUndefined();
      expect(checkpointBuilder.buildBlockCalls).toHaveLength(0);
    });

    it('forces checkpoint build when buildCheckpointIfEmpty is true and time allows', async () => {
      // Mock minimal txs (less than minTxsPerBlock)
      p2p.getPendingTxCount.mockResolvedValue(1);
      p2p.hasEligiblePendingTxs.mockImplementation(minCount => Promise.resolve(1 >= minCount));
      const txs = await Promise.all([makeTx(1, chainId)]);
      p2p.iterateEligiblePendingTxs.mockImplementation(() => mockTxIterator(Promise.resolve(txs)));

      const block = await makeBlock(txs, globalVariables);
      checkpointBuilder.seedBlocks([block], [txs]);

      validatorClient.collectAttestations.mockResolvedValue(getAttestations(block));

      const checkpoint = await job.executeAndAwait();

      expect(checkpoint).toBeDefined();
      expect(checkpointBuilder.buildBlockCalls).toHaveLength(1);
    });

    it('respects buildDeadline when checking time availability', async () => {
      // Mock selectNextSubslot to indicate we're at the deadline
      jest
        .spyOn(job.getTimetable(), 'selectNextSubslot')
        .mockReturnValueOnce(subslot(1, 0, true)) // Very tight deadline
        .mockReturnValue(noSubslot());

      const txs = await Promise.all([makeTx(1, chainId)]);
      const block = await makeBlock(txs, globalVariables);

      p2p.getPendingTxCount.mockResolvedValue(txs.length);
      p2p.hasEligiblePendingTxs.mockImplementation(minCount => Promise.resolve(txs.length >= minCount));
      p2p.iterateEligiblePendingTxs.mockImplementation(() => mockTxIterator(Promise.resolve(txs)));

      checkpointBuilder.seedBlocks([block], [txs]);

      validatorClient.collectAttestations.mockResolvedValue(getAttestations(block));

      const checkpoint = await job.executeAndAwait();

      // Should still complete if first block succeeds
      expect(checkpoint).toBeDefined();
      expect(checkpointBuilder.buildBlockCalls).toHaveLength(1);
    });
  });

  describe('error handling', () => {
    beforeEach(() => {
      // Single-block timetable started at the build-frame opening, so the real timetable selects exactly one block.
      job.setTimetable(makeProposerTimetable({ l1Constants, blockDurationMs: 9000 }));
      dateProvider.setTime(buildFrameStartSeconds() * 1000);
    });

    it('handles block build failure gracefully', async () => {
      const txs = await Promise.all([makeTx(1, chainId)]);
      p2p.getPendingTxCount.mockResolvedValue(txs.length);
      p2p.hasEligiblePendingTxs.mockImplementation(minCount => Promise.resolve(txs.length >= minCount));
      p2p.iterateEligiblePendingTxs.mockImplementation(() => mockTxIterator(Promise.resolve(txs)));

      // Set up MockCheckpointBuilder to throw on build
      checkpointBuilder.errorOnBuild = new Error('Block build failed');

      // The job catches the error internally and returns undefined
      const checkpoint = await job.executeAndAwait();
      expect(checkpoint).toBeUndefined();
    });

    it('handles attestation collection timeout', async () => {
      const { txs, block } = await setupTxsAndBlock(p2p, globalVariables, 1, chainId);
      checkpointBuilder.seedBlocks([block], [txs]);

      // Mock collectAttestations to fail with timeout
      validatorClient.collectAttestations.mockRejectedValue(new AttestationTimeoutError(0, 3, SlotNumber.ZERO));

      // Checkpoint is returned after broadcast — attestation failure happens in the background
      const checkpoint = await job.executeAndAwait();

      expect(checkpoint).toBeDefined();
      expect(validatorClient.collectAttestations).toHaveBeenCalled();
    });

    it('interrupts a pending L1 submission waiting for archiver sync', async () => {
      const { txs, block } = await setupTxsAndBlock(p2p, globalVariables, 1, chainId);
      checkpointBuilder.seedBlocks([block], [txs]);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(block));
      l2BlockSource.getSyncedL2SlotNumber.mockResolvedValue(undefined);

      const checkpoint = await job.execute();
      expect(checkpoint).toBeDefined();

      const pendingSubmission = job.awaitPendingSubmission().then(() => 'stopped' as const);
      job.interrupt();

      let timeout: NodeJS.Timeout | undefined;
      try {
        const result = await Promise.race([
          pendingSubmission,
          new Promise<'timed-out'>(resolve => {
            timeout = setTimeout(() => resolve('timed-out'), 1000);
          }),
        ]);
        expect(result).toBe('stopped');
      } finally {
        if (timeout) {
          clearTimeout(timeout);
        }
      }
    });

    it('interrupts a pending L1 submission sleeping in the publisher', async () => {
      const { txs, block } = await setupTxsAndBlock(p2p, globalVariables, 1, chainId);
      checkpointBuilder.seedBlocks([block], [txs]);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(block));

      // Simulate sendRequestsAt sleeping until the target slot: the promise only resolves once
      // the publisher itself is interrupted.
      const sendDeferred = promiseWithResolvers<undefined>();
      publisher.sendRequestsAt.mockReturnValue(sendDeferred.promise);
      publisher.interrupt.mockImplementation(() => sendDeferred.resolve(undefined));

      let disposed = false;
      publisher[Symbol.dispose].mockImplementation(() => {
        disposed = true;
      });
      const checkpoint = await job.execute();
      expect(disposed).toBe(false);
      expect(checkpoint).toBeDefined();

      const pendingSubmission = job.awaitPendingSubmission().then(() => 'stopped' as const);
      job.interrupt();

      let timeout: NodeJS.Timeout | undefined;
      try {
        const result = await Promise.race([
          pendingSubmission,
          new Promise<'timed-out'>(resolve => {
            timeout = setTimeout(() => resolve('timed-out'), 1000);
          }),
        ]);
        expect(result).toBe('stopped');
        expect(disposed).toBe(true);
      } finally {
        if (timeout) {
          clearTimeout(timeout);
        }
      }
    });

    it('aborts checkpoint when syncing proposed block to archiver fails', async () => {
      const { txs, block } = await setupTxsAndBlock(p2p, globalVariables, 1, chainId);
      checkpointBuilder.seedBlocks([block], [txs]);

      // Mock blockSink.addBlock to reject, simulating a consistency error
      blockSink.addBlock.mockRejectedValue(new Error('Consistency error: block does not match world state'));

      const checkpoint = await job.execute();

      // The checkpoint should be aborted since the archiver sync failure now propagates
      expect(checkpoint).toBeUndefined();
      expect(blockSink.addBlock).toHaveBeenCalledWith(block, expect.any(InboxMessagePrefixRef));
      // Should not attempt to collect attestations since the error aborts the loop
      expect(validatorClient.collectAttestations).not.toHaveBeenCalled();
    });

    it.each([true, false])(
      'preserves fee comparison after disposal when fisherman builds a checkpoint: %s',
      async builds => {
        job.updateConfig({ fishermanMode: true, buildCheckpointIfEmpty: true, minTxsPerBlock: 0 });
        if (builds) {
          const { txs, block } = await setupTxsAndBlock(p2p, globalVariables, 1, chainId);
          checkpointBuilder.seedBlocks([block], [txs]);
        } else {
          jest.spyOn(job.getTimetable(), 'selectNextSubslot').mockReturnValue(noSubslot());
        }

        const comparison = [
          {
            strategyId: 'test',
            strategyName: 'Test strategy',
            totalAnalyses: 1,
            inclusionCount: 1,
            inclusionRate: 1,
            avgEstimatedCostEth: 0.001,
            totalEstimatedCostEth: 0.001,
            avgOverpaymentEth: 0,
            totalOverpaymentEth: 0,
            avgPriorityFeeDeltaGwei: 0,
          },
        ];
        const analyzer = mock<L1FeeAnalyzer>();
        analyzer.getStrategyComparison.mockReturnValue(comparison);
        publisher.getL1FeeAnalyzer.mockReturnValue(analyzer);
        let disposed = false;
        publisher[Symbol.dispose].mockImplementation(() => {
          disposed = true;
          publisher.getL1FeeAnalyzer.mockImplementation(() => {
            throw new Error('Publisher disposed');
          });
          analyzer.getStrategyComparison.mockImplementation(() => {
            throw new Error('Analyzer disposed');
          });
        });

        const checkpoint = await job.executeAndAwait();

        expect(checkpoint !== undefined).toBe(builds);
        expect(disposed).toBe(true);
        expect(job.getFeeStrategyComparison()).toEqual(comparison);
      },
    );

    it('does not push proposed block to archiver in fisherman mode', async () => {
      job.updateConfig({ fishermanMode: true, buildCheckpointIfEmpty: true, minTxsPerBlock: 0 });

      const emptyBlock = await makeBlock([], globalVariables);
      checkpointBuilder.seedBlocks([emptyBlock], [[]]);

      // In fisherman mode execute() always returns undefined (handled internally via handleCheckpointEndAsFisherman)
      let disposed = false;
      publisher[Symbol.dispose].mockImplementation(() => {
        disposed = true;
      });
      await job.executeAndAwait();
      expect(disposed).toBe(true);

      // Fisherman still builds the block
      expect(checkpointBuilder.buildBlockCalls).toHaveLength(1);
      // But must NOT push to the archiver — that was the bug causing reorgs on mainnet
      expect(blockSink.addBlock).not.toHaveBeenCalled();
      expect(blockSink.addProposedCheckpoint).not.toHaveBeenCalled();
    });

    it('handles empty committee gracefully', async () => {
      // Mock empty committee
      epochCache.getCommittee.mockResolvedValue(
        makeCommitteeLookup({
          committee: [],
          seed: 0n,
          epoch: EpochNumber(1),
          isEscapeHatchOpen: false,
        }),
      );

      const { txs, block } = await setupTxsAndBlock(p2p, globalVariables, 1, chainId);
      checkpointBuilder.seedBlocks([block], [txs]);

      const checkpoint = await job.executeAndAwait();

      // Should complete even with empty committee
      expect(checkpoint).toBeDefined();
    });
  });

  describe('attestation collection', () => {
    beforeEach(() => {
      // Single-block timetable started at the build-frame opening, so the real timetable selects exactly one block.
      job.setTimetable(makeProposerTimetable({ l1Constants, blockDurationMs: 9000 }));
      dateProvider.setTime(buildFrameStartSeconds() * 1000);
    });

    it('collects attestations in normal flow', async () => {
      const { txs, block } = await setupTxsAndBlock(p2p, globalVariables, 1, chainId);
      checkpointBuilder.seedBlocks([block], [txs]);

      const attestations = getAttestations(block);
      validatorClient.collectAttestations.mockResolvedValue(attestations);

      const checkpoint = await job.executeAndAwait();

      expect(checkpoint).toBeDefined();
      expect(validatorClient.collectAttestations).toHaveBeenCalled();
    });

    it('handles attestation collection throwing TimeoutError', async () => {
      const { txs, block } = await setupTxsAndBlock(p2p, globalVariables, 1, chainId);
      checkpointBuilder.seedBlocks([block], [txs]);

      validatorClient.collectAttestations.mockRejectedValue(new TimeoutError('Attestation collection timed out'));

      await job.executeAndAwait();

      // Should handle timeout gracefully (in background pipeline)
      expect(validatorClient.collectAttestations).toHaveBeenCalled();
    });
  });

  describe('blocks of an abandoned checkpoint', () => {
    /** The proposer's local chain past the parent block, as the archiver behind the block sink holds it. */
    let localBlocks: L2Block[];

    const localBlockNumbers = () => localBlocks.map(block => block.number);
    const proposedTip = () => localBlocks.at(-1)?.number ?? lastBlockNumber;
    const mockSubslots = (count: number) => {
      const spy = jest.spyOn(job.getTimetable(), 'selectNextSubslot');
      for (let i = 0; i < count; i++) {
        spy.mockReturnValueOnce(subslot(10 + 8 * i, i, i === count - 1));
      }
      spy.mockReturnValue(noSubslot());
      jest.spyOn(job.getTimetable(), 'getMaxBlocksPerCheckpoint').mockReturnValue(count);
    };

    beforeEach(() => {
      job.setTimetable(makeProposerTimetable({ l1Constants, blockDurationMs: 3000 }));
      localBlocks = [];
      blockSink.addBlock.mockImplementation(block => {
        localBlocks.push(block);
        return Promise.resolve();
      });
      // Prunes whenever asked for the job's own blocks, without the archiver's checkpoint guard, so a test that keeps
      // the blocks shows the job never asked rather than the archiver refusing.
      blockSink.pruneAbandonedProposedBlocks.mockImplementation(async (afterBlockNumber, firstBlockHash) => {
        const first = localBlocks.find(block => block.number === afterBlockNumber + 1);
        if (first === undefined || !(await first.hash()).equals(firstBlockHash)) {
          return [];
        }
        const pruned = localBlocks.filter(block => block.number > afterBlockNumber).map(block => block.number);
        localBlocks = localBlocks.filter(block => block.number <= afterBlockNumber);
        return pruned;
      });
    });

    it('prunes every block of the checkpoint when the pre-broadcast preflight rejects it', async () => {
      mockSubslots(2);
      publisher.validateCheckpointHeaderAndInbox.mockRejectedValue(new Error('Rollup__UnconsumedInboxMessages(6)'));
      await setupMultipleBlocks(2, [1, 1]);

      const checkpoint = await job.executeAndAwait();

      expect(checkpoint).toBeUndefined();
      expect(checkpointBuilder.buildBlockCalls).toHaveLength(2);
      expect(p2p.broadcastCheckpointProposal).not.toHaveBeenCalled();
      expect(localBlockNumbers()).toEqual([]);
      expect(proposedTip()).toEqual(lastBlockNumber);
    });

    it('prunes the blocks already pushed when the streaming Inbox abandons the checkpoint mid-way', async () => {
      mockSubslots(2);
      streamingInbox.set([new Fr(1), new Fr(2)]);
      // A content-changing L1 reorg replaces the messages the first block consumed before the second block builds.
      jest.spyOn(job, 'waitUntilNextSubslot').mockImplementation(() => {
        streamingInbox.set([new Fr(1000), new Fr(1001)]);
        return Promise.resolve();
      });
      await setupMultipleBlocks(2, [1, 1]);

      const checkpoint = await job.executeAndAwait();

      expect(checkpoint).toBeUndefined();
      expect(metrics.recordCheckpointProposalFailed).toHaveBeenCalledWith('inbox_prefix_reorged');
      expect(checkpointBuilder.buildBlockCalls).toHaveLength(1);
      expect(localBlockNumbers()).toEqual([]);
    });

    it('prunes the blocks when the archiver refuses the proposed checkpoint', async () => {
      mockSubslots(2);
      blockSink.addProposedCheckpoint.mockRejectedValue(new Error('proposed checkpoint slot expired'));
      await setupMultipleBlocks(2, [1, 1]);

      const checkpoint = await job.executeAndAwait();

      expect(checkpoint).toBeUndefined();
      expect(p2p.broadcastCheckpointProposal).not.toHaveBeenCalled();
      expect(localBlockNumbers()).toEqual([]);
    });

    it('prunes the blocks when the checkpoint has fewer blocks than the configured minimum', async () => {
      mockSubslots(2);
      job.updateConfig({ minBlocksForCheckpoint: 3 });
      await setupMultipleBlocks(2, [1, 1]);

      const checkpoint = await job.executeAndAwait();

      expect(checkpoint).toBeUndefined();
      expect(checkpointBuilder.buildBlockCalls).toHaveLength(2);
      expect(localBlockNumbers()).toEqual([]);
    });

    it('keeps the blocks of a checkpoint handed to the archiver and broadcast', async () => {
      mockSubslots(2);
      const { blocks, lastBlock } = await setupMultipleBlocks(2, [1, 1]);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(lastBlock));

      const checkpoint = await job.executeAndAwait();

      expect(checkpoint).toBeDefined();
      expect(localBlockNumbers()).toEqual(blocks.map(block => block.number));
    });

    it('keeps the blocks of a checkpoint handed to the archiver even when its broadcast fails', async () => {
      mockSubslots(2);
      p2p.broadcastCheckpointProposal.mockRejectedValue(new Error('gossipsub publish failed'));
      const { blocks } = await setupMultipleBlocks(2, [1, 1]);

      const checkpoint = await job.executeAndAwait();

      expect(checkpoint).toBeUndefined();
      expect(localBlockNumbers()).toEqual(blocks.map(block => block.number));
    });

    it('still gives up the slot when the prune itself fails', async () => {
      mockSubslots(2);
      publisher.validateCheckpointHeaderAndInbox.mockRejectedValue(new Error('Rollup__UnconsumedInboxMessages(6)'));
      blockSink.pruneAbandonedProposedBlocks.mockRejectedValue(new Error('Archiver stopped'));
      await setupMultipleBlocks(2, [1, 1]);

      const checkpoint = await job.executeAndAwait();

      expect(checkpoint).toBeUndefined();
      expect(publisher.sendRequestsAt).toHaveBeenCalledWith(SlotNumber(newSlotNumber));
    });

    it.each([
      ['already signed', () => new DutyAlreadySignedError(SlotNumber(1), DutyType.BLOCK_PROPOSAL, 1, 'node-2')],
      [
        'blocked by slashing protection',
        () => new SlashingProtectionError(SlotNumber(1), DutyType.BLOCK_PROPOSAL, 1, 'hash1', 'hash2', 'node-2'),
      ],
    ])('leaves the blocks to the orphan prune when an HA peer holds the slot (%s)', async (_, makeError) => {
      mockSubslots(2);
      const { blocks } = await setupMultipleBlocks(2, [1, 1]);
      const sign = validatorClient.createBlockProposal.getMockImplementation()!;
      let signed = 0;
      validatorClient.createBlockProposal.mockImplementation((...args) => {
        if (++signed === 2) {
          throw makeError();
        }
        return sign(...args);
      });

      const checkpoint = await job.executeAndAwait();

      expect(checkpoint).toBeUndefined();
      expect(localBlockNumbers()).toEqual([blocks[0].number]);
    });

    it.each([
      ['already signed', () => new DutyAlreadySignedError(SlotNumber(1), DutyType.CHECKPOINT_PROPOSAL, -1, 'node-2')],
      [
        'blocked by slashing protection',
        () => new SlashingProtectionError(SlotNumber(1), DutyType.CHECKPOINT_PROPOSAL, -1, 'hash1', 'hash2', 'node-2'),
      ],
    ])(
      'leaves the blocks to the orphan prune when an HA peer signed the checkpoint proposal (%s)',
      async (_, makeError) => {
        mockSubslots(2);
        validatorClient.createCheckpointProposal.mockRejectedValue(makeError());
        const { blocks } = await setupMultipleBlocks(2, [1, 1]);

        const checkpoint = await job.executeAndAwait();

        expect(checkpoint).toBeUndefined();
        expect(localBlockNumbers()).toEqual(blocks.map(block => block.number));
      },
    );

    it('leaves the blocks to the orphan prune when the job is interrupted', async () => {
      mockSubslots(2);
      publisher.validateCheckpointHeaderAndInbox.mockImplementation(() => {
        job.interrupt();
        return Promise.resolve(0n);
      });
      const { blocks } = await setupMultipleBlocks(2, [1, 1]);

      const checkpoint = await job.executeAndAwait();

      expect(checkpoint).toBeUndefined();
      expect(localBlockNumbers()).toEqual(blocks.map(block => block.number));
    });
  });

  describe('high-availability error handling during block building', () => {
    it('should stop checkpoint building when block proposal throws DutyAlreadySignedError on first block', async () => {
      // Set up test data for 3 blocks (to verify it stops even with multiple blocks configured)
      const { lastBlock } = await setupMultipleBlocks(3, 1);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(lastBlock));

      // Create job first
      job.setTimetable(
        makeProposerTimetable({
          l1Constants,
          blockDurationMs: 3000,
        }),
      );

      // Mock timetable to allow multiple blocks
      jest
        .spyOn(job.getTimetable(), 'selectNextSubslot')
        .mockReturnValueOnce(subslot(4, 0, false))
        .mockReturnValueOnce(subslot(8, 1, false))
        .mockReturnValueOnce(subslot(12, 2, false))
        .mockReturnValue(noSubslot());

      // Mock to throw on first block proposal
      validatorClient.createBlockProposal.mockImplementation(() => {
        throw new DutyAlreadySignedError(SlotNumber(1), DutyType.BLOCK_PROPOSAL, 0, 'node-2');
      });

      const result = await job.executeAndAwait();

      // Should return undefined and stop building
      expect(result).toBeUndefined();
      // Should have attempted only 1 block proposal (first one threw)
      expect(validatorClient.createBlockProposal).toHaveBeenCalledTimes(1);
      // Should not have attempted checkpoint proposal
      expect(validatorClient.createCheckpointProposal).not.toHaveBeenCalled();
      // Should not publish anything
      expect(publisher.enqueueProposeCheckpoint).not.toHaveBeenCalled();
    });

    it('should stop checkpoint building when block proposal throws SlashingProtectionError on first block', async () => {
      // Set up test data for 3 blocks (to verify it stops even with multiple blocks configured)
      const { lastBlock } = await setupMultipleBlocks(3, 1);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(lastBlock));

      // Create job first
      job.setTimetable(
        makeProposerTimetable({
          l1Constants,
          blockDurationMs: 3000,
        }),
      );

      // Mock timetable to allow multiple blocks
      jest
        .spyOn(job.getTimetable(), 'selectNextSubslot')
        .mockReturnValueOnce(subslot(4, 0, false))
        .mockReturnValueOnce(subslot(8, 1, false))
        .mockReturnValueOnce(subslot(12, 2, false))
        .mockReturnValue(noSubslot());

      // Mock to throw on first block proposal
      validatorClient.createBlockProposal.mockImplementation(() => {
        throw new SlashingProtectionError(SlotNumber(1), DutyType.BLOCK_PROPOSAL, 0, 'hash1', 'hash2', 'node-1');
      });

      const result = await job.executeAndAwait();

      // Should return undefined and stop building
      expect(result).toBeUndefined();
      // Should have attempted only 1 block proposal (first one threw)
      expect(validatorClient.createBlockProposal).toHaveBeenCalledTimes(1);
      // Should not have attempted checkpoint proposal
      expect(validatorClient.createCheckpointProposal).not.toHaveBeenCalled();
      // Should not publish anything
      expect(publisher.enqueueProposeCheckpoint).not.toHaveBeenCalled();
    });
  });

  describe('L1 gas price above the publisher cap before broadcast', () => {
    const aboveCap = { baseFee: 10n, priorityFee: 2n, limit: 11n };

    beforeEach(() => {
      timetable = makeSingleBlockTimetable();
      job.setTimetable(timetable);
      dateProvider.setTime(buildFrameStartSeconds() * 1000);
    });

    it('abandons the checkpoint before signing or gossiping when L1 gas price exceeds the cap', async () => {
      publisher.getL1GasPriceAboveCap.mockResolvedValue(aboveCap);
      const { txs, block } = await setupTxsAndBlock(p2p, globalVariables, 1, chainId);
      checkpointBuilder.seedBlocks([block], [txs]);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(block));

      const checkpoint = await job.executeAndAwait();

      expect(checkpoint).toBeUndefined();
      expect(checkpointBuilder.buildBlockCalls).toHaveLength(1);
      expect(validatorClient.createCheckpointProposal).not.toHaveBeenCalled();
      expect(blockSink.addProposedCheckpoint).not.toHaveBeenCalled();
      expect(p2p.broadcastCheckpointProposal).not.toHaveBeenCalled();
      expect(publisher.enqueueProposeCheckpoint).not.toHaveBeenCalled();
      expect(blockSink.pruneAbandonedProposedBlocks).toHaveBeenCalledTimes(1);
      expect(publisher.sendRequestsAt).toHaveBeenCalledWith(SlotNumber(newSlotNumber));
      expect(metrics.recordCheckpointProposalFailed).toHaveBeenCalledWith('l1_gas_price_above_cap');
    });

    it('broadcasts and proposes above the cap when skipping is disabled', async () => {
      job.updateConfig({ skipBuildingAboveL1GasPriceMax: false });
      publisher.getL1GasPriceAboveCap.mockResolvedValue(aboveCap);
      const { txs, block } = await setupTxsAndBlock(p2p, globalVariables, 1, chainId);
      checkpointBuilder.seedBlocks([block], [txs]);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(block));

      const checkpoint = await job.executeAndAwait();

      expect(checkpoint).toBeDefined();
      expect(p2p.broadcastCheckpointProposal).toHaveBeenCalledTimes(1);
      expect(publisher.enqueueProposeCheckpoint).toHaveBeenCalledTimes(1);
      expect(publisher.getL1GasPriceAboveCap).not.toHaveBeenCalled();
    });

    it('broadcasts and proposes anyway when comparing the L1 gas price fails', async () => {
      publisher.getL1GasPriceAboveCap.mockRejectedValue(new Error('rpc unavailable'));
      const { txs, block } = await setupTxsAndBlock(p2p, globalVariables, 1, chainId);
      checkpointBuilder.seedBlocks([block], [txs]);
      validatorClient.collectAttestations.mockResolvedValue(getAttestations(block));

      const checkpoint = await job.executeAndAwait();

      expect(checkpoint).toBeDefined();
      expect(p2p.broadcastCheckpointProposal).toHaveBeenCalledTimes(1);
      expect(publisher.enqueueProposeCheckpoint).toHaveBeenCalledTimes(1);
    });

    it('still returns the built checkpoint in fisherman mode when L1 gas price exceeds the cap', async () => {
      job.updateConfig({ fishermanMode: true });
      publisher.getL1GasPriceAboveCap.mockResolvedValue(aboveCap);
      const { txs, block } = await setupTxsAndBlock(p2p, globalVariables, 1, chainId);
      checkpointBuilder.seedBlocks([block], [txs]);

      const checkpoint = await job.executeAndAwait();

      expect(checkpoint).toBeDefined();
      expect(publisher.getL1GasPriceAboveCap).not.toHaveBeenCalled();
    });
  });
});

class TestCheckpointProposalJob extends CheckpointProposalJob {
  declare public eventEmitter: EventEmitter;

  /** Override to be a no-op for testing - allows tests to run without timing delays */
  public override waitUntilNextSubslot(nextSubslotStart: number): Promise<void> {
    this.log.warn(`Skipping waitUntilNextSubslot(${nextSubslotStart}) in test`);
    return Promise.resolve();
  }

  /** Awaits the sequencer's shared tracker so tests observe the backgrounded L1 submission completing. */
  public async awaitPendingSubmission(): Promise<void> {
    await this.pendingRequests.awaitRequests();
  }

  /** Wraps execute + awaitPendingSubmission so tests see the full pipeline complete. */
  public async executeAndAwait(): Promise<Checkpoint | undefined> {
    const result = await this.execute();
    await this.awaitPendingSubmission();
    return result;
  }

  /** Update config for testing - allows tests to modify config after job creation */
  public updateConfig(partialConfig: Partial<ResolvedSequencerConfig>): void {
    this.config = { ...this.config, ...partialConfig };
  }

  /** Set timetable for testing - allows tests to modify timetable after job creation */
  public setTimetable(newTimetable: ProposerTimetable): void {
    this.timetable = newTimetable;
  }

  /** Get timetable for testing - allows tests to spy on methods */
  public getTimetable(): ProposerTimetable {
    return this.timetable;
  }

  /** Expose internal buildSingleBlock method */
  public override buildSingleBlock(
    checkpointBuilder: CheckpointBuilder,
    opts: {
      forceCreate?: boolean;
      blockTimestamp: bigint;
      blockNumber: BlockNumber;
      indexWithinCheckpoint: IndexWithinCheckpoint;
      buildDeadline: Date | undefined;
      txHashesAlreadyIncluded: Set<string>;
      l1ToL2Messages: Fr[];
    },
  ): ReturnType<CheckpointProposalJob['buildSingleBlock']> {
    return super.buildSingleBlock(checkpointBuilder, opts);
  }
}

/** Creates a CheckpointData from a Checkpoint for testing. */
function toCheckpointData(checkpoint: Checkpoint): CheckpointData {
  return {
    checkpointNumber: checkpoint.number,
    header: checkpoint.header,
    archive: checkpoint.archive,
    checkpointOutHash: checkpoint.getCheckpointOutHash(),
    startBlock: BlockNumber(checkpoint.blocks[0]?.number ?? 1),
    blockCount: checkpoint.blocks.length,
    feeAssetPriceModifier: checkpoint.feeAssetPriceModifier,
    attestations: [],
    verbatimAttestations: CommitteeAttestationsAndSigners.packAttestations([]),
    l1: L1PublishedData.random(),
  };
}
