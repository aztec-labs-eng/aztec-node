import { ARCHIVE_HEIGHT } from '@aztec-labs/constants';
import type { RollupContract } from '@aztec-labs/ethereum/contracts';
import {
  BlockNumber,
  CheckpointNumber,
  EpochNumber,
  IndexWithinCheckpoint,
  SlotNumber,
  TreeLeafIndex,
} from '@aztec-labs/foundation/branded-types';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { SiblingPath } from '@aztec-labs/foundation/trees';
import type { EpochProverFactory } from '@aztec-labs/prover-client';
import type { ChonkVerifierProofResult } from '@aztec-labs/prover-client/orchestrator';
import type { AvmSimulator } from '@aztec-labs/simulator/server';
import {
  type BlockData,
  BlockHash,
  type BlockQuery,
  Body,
  CommitteeAttestationsAndSigners,
  L2Block,
  type L2BlockSource,
  type L2BlockStreamEvent,
  type L2Tips,
  type L2TipsMemoryStore,
} from '@aztec-labs/stdlib/block';
import { Checkpoint, type CheckpointData, L1PublishedData, PublishedCheckpoint } from '@aztec-labs/stdlib/checkpoint';
import type { ContractDataSource } from '@aztec-labs/stdlib/contract';
import { EmptyL1RollupConstants, getEpochAtSlot } from '@aztec-labs/stdlib/epoch-helpers';
import type {
  EpochProverManager,
  ITxProvider,
  MerkleTreeReadOperations,
  ProofSpendLimit,
  WorldStateSyncStatus,
  WorldStateSynchronizer,
  WorldStateSynchronizerStatus,
} from '@aztec-labs/stdlib/interfaces/server';
import type { InboxMessageRange, L1ToL2MessageSource } from '@aztec-labs/stdlib/messaging';
import { CheckpointHeader } from '@aztec-labs/stdlib/rollup';
import { AppendOnlyTreeSnapshot, type MerkleTreeId, type TreeHeights } from '@aztec-labs/stdlib/trees';
import { BlockHeader, GlobalVariables, PartialStateReference, StateReference } from '@aztec-labs/stdlib/tx';
import { L1Metrics } from '@aztec-labs/telemetry-client';
import { jest } from '@jest/globals';
import { mock } from 'jest-mock-extended';

import type { CheckpointFollower } from './checkpoint-follower.js';
import type { EarlyBlockProver } from './early-block-prover.js';
import type { EpochExpirySweep } from './epoch-expiry-sweep.js';
import type { EpochProofStatus } from './epoch-proof-status.js';
import type { FailureUploader } from './failure-uploader.js';
import type { PrivateProofAttempts } from './private-attempts/private-proof-attempts.js';
import type { ProofPublishingService } from './proof-publishing-service.js';
import type { ProverNodePublisher } from './prover-node-publisher.js';
import { ProverNode } from './prover-node.js';
import type { ProverPublisherFactory } from './prover-publisher-factory.js';
import { SessionManager } from './session-manager.js';
import { TestSpendLimit } from './test/spend_limit.js';
import { StubCheckpointProver } from './test/stub-checkpoint-prover.js';

describe('ProverNode', () => {
  let proverNode: TestProverNode;
  /** The node's chain follower, which handles block stream events. */
  let follower: CheckpointFollower;

  let prover: ReturnType<typeof mock<EpochProverManager & EpochProverFactory>>;
  let publisherFactory: ReturnType<typeof mock<ProverPublisherFactory>>;
  let publisher: ReturnType<typeof mock<ProverNodePublisher>>;
  let l2BlockSource: ReturnType<typeof mock<L2BlockSource>>;
  let l1ToL2MessageSource: ReturnType<typeof mock<L1ToL2MessageSource>>;
  let contractDataSource: ReturnType<typeof mock<ContractDataSource>>;
  let worldState: ReturnType<typeof mock<WorldStateSynchronizer>>;
  let txProvider: ReturnType<typeof mock<ITxProvider>>;
  let rollupContract: ReturnType<typeof mock<RollupContract>>;
  let l1Metrics: ReturnType<typeof mock<L1Metrics>>;
  let avmSimulator: ReturnType<typeof mock<AvmSimulator>>;
  let sessionManager: ReturnType<typeof mock<SessionManager>>;
  let publishingService: ReturnType<typeof mock<ProofPublishingService>>;
  /** Stands in for the L1 read of this prover's full-epoch proof registration. */
  let readOwnFullEpochProof: jest.SpiedFunction<EpochProofStatus['readOwnFullEpochProof']>;

  // epochDuration=1 ⇒ slot N lives in epoch N. proofSubmissionEpochs=1 ⇒ deadline for
  // epoch E is the start of epoch E+2, so epoch E expires once latestEpoch >= E+2.
  const l1Constants = { ...EmptyL1RollupConstants, epochDuration: 1, proofSubmissionEpochs: 1 };

  beforeEach(() => {
    prover = mock<EpochProverManager & EpochProverFactory>();
    publisherFactory = mock<ProverPublisherFactory>();
    publisher = mock<ProverNodePublisher>();
    l2BlockSource = mock<L2BlockSource>();
    l1ToL2MessageSource = mock<L1ToL2MessageSource>();
    contractDataSource = mock<ContractDataSource>();
    worldState = mock<WorldStateSynchronizer>();
    txProvider = mock<ITxProvider>();
    rollupContract = mock<RollupContract>();
    l1Metrics = mock<L1Metrics>();
    avmSimulator = mock<AvmSimulator>();
    sessionManager = mock<SessionManager>();
    publishingService = mock<ProofPublishingService>();

    prover.getProverId.mockReturnValue(EthAddress.ZERO);
    // World state keeps all history unless a test prunes it.
    mockOldestHistoricBlock(0);
    l2BlockSource.getGenesisBlockHash.mockReturnValue(BlockHash.ZERO);
    l2BlockSource.getL1Constants.mockResolvedValue(l1Constants);
    l2BlockSource.getL2Tips.mockResolvedValue({} as L2Tips);
    // Registering a checkpoint reads the consumed messages as a compact leaf-count range; these tests
    // exercise dispatch and pruning, not message content, so an empty range ending at the zero hash every
    // `makeCheckpoint` commits to by default suffices.
    l1ToL2MessageSource.getL1ToL2MessageRange.mockResolvedValue(makeMessageRange([], Fr.ZERO));
    publisherFactory.create.mockResolvedValue(publisher);

    proverNode = createProverNode({});
    mined.clear();
  });

  // ---------------- event dispatch ----------------

  /** Builds an L2TipId (block + checkpoint id) for block/checkpoint number `n`. */
  const makeTipId = (n: number) => ({
    block: { number: BlockNumber(n), hash: `0x0${n}` },
    checkpoint: { number: CheckpointNumber(n), hash: `0x0${n}` },
  });

  it('dispatches chain-checkpointed: catches up and registers the checkpoint', async () => {
    setupNotFullyProven();
    const event = mineCheckpoint(makeCheckpoint(1, 1, 1));

    await follower.handleBlockStreamEvent(event);

    expect(proverNode.getCheckpointStore().listAll().length).toBe(1);
    expect(sessionManager.onCheckpointAdded).toHaveBeenCalledWith(EpochNumber(1));
  });

  it.each([
    { tip: 3, where: 'at' },
    { tip: 2, where: 'below' },
  ])('ignores a checkpointed tip $where the catch-up cursor', async ({ tip }) => {
    setupNotFullyProven();
    const event = mineCheckpoint(makeCheckpoint(tip, tip, tip));
    setCursor(CheckpointNumber(3));

    await follower.handleBlockStreamEvent(event);

    // Nothing is fetched: a tip below the cursor would otherwise ask the archiver for a negative count.
    expect(l2BlockSource.getCheckpointsData).not.toHaveBeenCalled();
    expect(proverNode.getCheckpointStore().listAll()).toEqual([]);
    expect(follower.getLastProcessedCheckpoint()).toEqual(CheckpointNumber(3));
  });

  it('registers the first checkpoint with a zero previous inbox rolling hash', async () => {
    setupNotFullyProven();
    // The checkpoint's own hash is nonzero, so passing it on as the previous hash fails the assertion below.
    const inboxRollingHash = Fr.random();
    serveMessageRange([Fr.random()], inboxRollingHash);
    const event = mineCheckpoint(makeCheckpoint(1, 1, 1, Fr.random(), inboxRollingHash, 1));

    await follower.handleBlockStreamEvent(event);

    const [registered] = proverNode.getCheckpointStore().listAll();
    expect(registered.previousInboxRollingHash).toEqual(Fr.ZERO);
  });

  it('resets the catch-up cursor to zero on a prune to genesis without reading block data', async () => {
    setupNotFullyProven();
    await follower.handleBlockStreamEvent(mineCheckpoint(makeCheckpoint(1, 1, 1)));
    expect(follower.getLastProcessedCheckpoint()).toEqual(CheckpointNumber(1));
    l2BlockSource.getBlockData.mockRejectedValue(new Error('block data must not be read for a prune to genesis'));

    await follower.handleBlockStreamEvent({
      type: 'chain-pruned',
      block: { number: BlockNumber(0), hash: '0x00' },
      checkpointed: makeTipId(0),
      proven: makeTipId(0),
    });

    expect(proverNode.getCheckpointStore().listAll()).toEqual([]);
    expect(sessionManager.onPrune).toHaveBeenCalledWith([EpochNumber(1)]);
    expect(follower.getLastProcessedCheckpoint()).toEqual(CheckpointNumber(0));
  });

  it('caps the catch-up fetch at two epochs when resyncing far behind the checkpointed tip', async () => {
    // epochDuration=1 ⇒ two epochs' worth of checkpoints is 2. Cursor sits at checkpoint 0 while the
    // checkpointed tip has jumped to 100 (e.g. the prover node was offline for a long time). We must not
    // fetch all 100 checkpoints: epochs that far back are past their proof-submission window and cannot be
    // proven anyway, so the catch-up should fetch only the most recent two epochs' worth (checkpoints 99 and
    // 100) and skip the rest, leaving the cursor advanced past them so they are never retried.
    setupNotFullyProven();
    const fetchSpy = l2BlockSource.getCheckpointsData;
    mineCheckpoint(makeCheckpoint(99, 99, 99));
    const event = mineCheckpoint(makeCheckpoint(100, 100, 100));
    setCursor(CheckpointNumber.ZERO);

    await follower.handleBlockStreamEvent(event);

    // Only the most recent two epochs' worth were fetched and registered; the cursor lands at the tip.
    const fetchRanges = fetchSpy.mock.calls.map(([q]) => q).filter(q => 'from' in q);
    expect(fetchRanges).toEqual([{ from: CheckpointNumber(99), limit: 2 }]);
    expect(
      proverNode
        .getCheckpointStore()
        .listAll()
        .map(p => p.id),
    ).toHaveLength(2);
    expect(follower.getLastProcessedCheckpoint()).toEqual(CheckpointNumber(100));
  });

  it('dispatches chain-pruned through cancelAndRemoveAboveBlock and notifies the session manager only when affected', async () => {
    // No registered checkpoints — nothing to prune.
    await follower.handleBlockStreamEvent({
      type: 'chain-pruned',
      block: { number: BlockNumber(0), hash: '0x00' },
      checkpointed: makeTipId(0),
      proven: makeTipId(0),
    });
    expect(sessionManager.onPrune).not.toHaveBeenCalled();

    // Register a checkpoint (cp 2 at block 2), then prune to block 1. The checkpoint's only block (2) is above the
    // prune target, so it is cancelled and removed and its epoch (2) is reported.
    setupNotFullyProven();
    await follower.handleBlockStreamEvent(mineCheckpoint(makeCheckpoint(2, 2, 2)));
    // The prune target (block 1) resolves to checkpoint 1, clamping the cursor to checkpoint 0.
    l2BlockSource.getBlockData.mockResolvedValue(makeBlockData({ checkpointNumber: CheckpointNumber(1) }));

    await follower.handleBlockStreamEvent({
      type: 'chain-pruned',
      block: { number: BlockNumber(1), hash: '0x01' },
      checkpointed: makeTipId(1),
      proven: makeTipId(1),
    });
    expect(sessionManager.onPrune).toHaveBeenCalledWith([EpochNumber(2)]);
    expect(follower.getLastProcessedCheckpoint()).toEqual(CheckpointNumber(0));
  });

  it('marks an orphaned checkpoint and reprocesses its same-number rebuild despite an inflated checkpointed tip', async () => {
    // Regression for keying the prune off event.checkpointed (the source's CURRENT checkpointed tip) rather than
    // event.block (the prune target). Register checkpoint 3 (block 3, epoch 3). A reorg drops block 3, but by the time
    // the prune is observed the source has already re-checkpointed a replacement at the SAME number 3, so the event's
    // checkpointed tip still reports number 3 — above the real prune target. Keying off that inflated number would
    // (a) leave the orphaned prover canonical and (b) clamp the cursor to 3, permanently skipping the rebuilt
    // checkpoint. Keying off the prune-target block (2) marks the orphan and clamps the cursor below 3 so the rebuild
    // reprocesses.
    setupNotFullyProven();
    const original = makeCheckpoint(3, 3, 3, Fr.random());
    await follower.handleBlockStreamEvent(mineCheckpoint(original));
    expect(follower.getLastProcessedCheckpoint()).toEqual(CheckpointNumber(3));
    const originalProver = proverNode.getCheckpointStore().listAll()[0];

    // The prune target is block 2 (in checkpoint 2), but the event's checkpointed tip is inflated to the rebuilt 3.
    // getBlockData also feeds collectRegisterData when the rebuild re-registers, so it carries a header too.
    l2BlockSource.getBlockData.mockResolvedValue(makeBlockData({ checkpointNumber: CheckpointNumber(2) }));
    await follower.handleBlockStreamEvent({
      type: 'chain-pruned',
      block: { number: BlockNumber(2), hash: '0x02' },
      checkpointed: makeTipId(3),
      proven: makeTipId(2),
    });

    // The orphaned prover for checkpoint 3 is cancelled and removed from the store, and the cursor was clamped below 3.
    expect(originalProver.isCancelled()).toBe(true);
    expect(proverNode.getCheckpointStore().getByCheckpoint(original)).toBeUndefined();
    expect(follower.getLastProcessedCheckpoint()).toEqual(CheckpointNumber(1));

    // The rebuilt checkpoint 3 (distinct archive root) is now served by the source. A fresh chain-checkpointed(3)
    // re-registers it because the cursor sits below 3.
    sessionManager.onCheckpointAdded.mockClear();
    const rebuilt = makeCheckpoint(3, 3, 3, Fr.random());
    await follower.handleBlockStreamEvent(mineCheckpoint(rebuilt));
    expect(sessionManager.onCheckpointAdded).toHaveBeenCalledWith(EpochNumber(3));
    expect(proverNode.getCheckpointStore().getByCheckpoint(rebuilt)).toBeDefined();
    expect(follower.getLastProcessedCheckpoint()).toEqual(CheckpointNumber(3));
  });

  it('throws on a prune whose target block data is missing, leaving provers and cursor untouched for retry', async () => {
    // The cursor floor is resolved before any prover is removed, so a missing-data prune throws without side effects
    // and the next pass retries the whole handler (the tips cursor only advances on success).
    setupNotFullyProven();
    await follower.handleBlockStreamEvent(mineCheckpoint(makeCheckpoint(3, 3, 3)));
    expect(follower.getLastProcessedCheckpoint()).toEqual(CheckpointNumber(3));
    const registeredProver = proverNode.getCheckpointStore().listAll()[0];

    l2BlockSource.getBlockData.mockResolvedValue(undefined);
    await expect(
      follower.handleBlockStreamEvent({
        type: 'chain-pruned',
        block: { number: BlockNumber(2), hash: '0x02' },
        checkpointed: makeTipId(3),
        proven: makeTipId(2),
      }),
    ).rejects.toThrow(/No block data found for prune target/);

    expect(registeredProver.isCancelled()).toBe(false);
    expect(proverNode.getCheckpointStore().listAll()).toContain(registeredProver);
    expect(sessionManager.onPrune).not.toHaveBeenCalled();
    expect(follower.getLastProcessedCheckpoint()).toEqual(CheckpointNumber(3));
  });

  it('dispatches chain-proven to publishingService.onChainProven', async () => {
    await follower.handleBlockStreamEvent({
      type: 'chain-proven',
      block: { number: BlockNumber(7), hash: '0x07' },
      checkpoint: { number: CheckpointNumber(7), hash: '0x07' },
    });
    expect(publishingService.onChainProven).toHaveBeenCalledWith(BlockNumber(7));
  });

  it('the expiry sweep releases the chonk cache and reaps the store for elapsed epochs', async () => {
    // The sweep is driven solely by the periodic ticker (callCheckEpochExpiry mimics one tick).
    // Latest synced L2 slot = 4 ⇒ latestEpoch = 4 ⇒ epochs 0..2 are past their submission
    // window (deadline = E+2 with proofSubmissionEpochs=1).
    l2BlockSource.getSyncedL2SlotNumber.mockResolvedValue(SlotNumber(4));

    const expiredBlock = await L2Block.random(BlockNumber(1), { txsPerBlock: 1 });
    l2BlockSource.getCheckpointsData.mockResolvedValue([
      mock<CheckpointData>({ startBlock: BlockNumber(1), blockCount: 1 }),
    ]);
    l2BlockSource.getBlocks.mockResolvedValue([expiredBlock]);

    const txHash = expiredBlock.body.txEffects[0].txHash.toString();
    const cache = proverNode.getChonkCache();
    void cache.getOrCompute(txHash, () => Promise.resolve(mock<ChonkVerifierProofResult>()));
    expect(cache.get(txHash)).toBeDefined();

    const reapSpy = jest.spyOn(proverNode.getCheckpointStore(), 'reapExpired');

    await proverNode.getExpirySweep().sweep();

    expect(cache.get(txHash)).toBeUndefined();
    // Three expired epochs ⇒ reapExpired called once per epoch.
    expect(reapSpy.mock.calls.map(([e]) => Number(e))).toEqual([0, 1, 2]);
  });

  it('the expiry sweep does not expire an epoch twice', async () => {
    l2BlockSource.getSyncedL2SlotNumber.mockResolvedValue(SlotNumber(4));
    l2BlockSource.getCheckpointsData.mockResolvedValue([]);
    const reapSpy = jest.spyOn(proverNode.getCheckpointStore(), 'reapExpired');

    await proverNode.getExpirySweep().sweep();
    expect(reapSpy.mock.calls.length).toBe(3);
    reapSpy.mockClear();

    // Same latest slot ⇒ nothing new should expire on a subsequent sweep.
    await proverNode.getExpirySweep().sweep();
    expect(reapSpy).not.toHaveBeenCalled();
  });

  it('the expiry sweep leaves alone the epochs it was started after', async () => {
    // At slot 4, epochs 0 to 2 are expired. A sweep started after epoch 1 only has epoch 2 left to expire.
    l2BlockSource.getSyncedL2SlotNumber.mockResolvedValue(SlotNumber(4));
    l2BlockSource.getBlocks.mockResolvedValue([]);
    const reapSpy = jest.spyOn(proverNode.getCheckpointStore(), 'reapExpired');
    const sweep = proverNode.getExpirySweep();

    sweep.start(EpochNumber(1));
    await sweep.stop();

    expect(reapSpy.mock.calls.map(([e]) => Number(e))).toEqual([2]);
  });

  it('starts the expiry sweep after the epoch the follower resumes after', async () => {
    jest.spyOn(follower, 'start').mockResolvedValue(EpochNumber(4));
    const sweepStart = jest.spyOn(proverNode.getExpirySweep(), 'start').mockReturnValue();

    await proverNode.start();
    await proverNode.stop();

    expect(sweepStart).toHaveBeenCalledWith(EpochNumber(4));
  });

  it('the expiry sweep does nothing while the archiver has no synced slot', async () => {
    l2BlockSource.getSyncedL2SlotNumber.mockResolvedValue(undefined);
    const reapSpy = jest.spyOn(proverNode.getCheckpointStore(), 'reapExpired');

    await proverNode.getExpirySweep().sweep();
    expect(reapSpy).not.toHaveBeenCalled();
  });

  // ---------------- expiry only reaps; the failure upload is not on this path ----------------

  it('the expiry sweep reaps the store but uploads nothing', async () => {
    // The post-mortem upload fires from the session-failure path (onSessionFailed)
    setupNotFullyProven();
    await follower.handleBlockStreamEvent(mineCheckpoint(makeCheckpoint(3, 3, 3)));
    expect(proverNode.getCheckpointStore().listAll().length).toBe(1);

    const uploadSpy = jest.spyOn(proverNode, 'tryUploadEpochFailure');
    const reapSpy = jest.spyOn(proverNode.getCheckpointStore(), 'reapExpired');
    l2BlockSource.getBlocks.mockResolvedValue([]);

    l2BlockSource.getSyncedL2SlotNumber.mockResolvedValue(SlotNumber(5));
    await proverNode.getExpirySweep().sweep();

    expect(uploadSpy).not.toHaveBeenCalled();
    expect(reapSpy.mock.calls.map(([e]) => Number(e))).toEqual([0, 1, 2, 3]);
  });

  it('propagates a checkpoint registration failure and leaves the tips store unadvanced (A-1041)', async () => {
    setupNotFullyProven();
    // Registration fails: worldState.syncImmediate (inside collectRegisterData) rejects. The
    // failure propagates rather than being swallowed, so the checkpoint is never registered and
    // the tips stay put for the L2BlockStream to retry.
    worldState.syncImmediate.mockRejectedValue(new Error('boom'));

    const event = mineCheckpoint(makeCheckpoint(1, 1, 1));

    await expect(follower.handleBlockStreamEvent(event)).rejects.toThrow('boom');

    // Tips left unadvanced; nothing was registered, the session manager wasn't notified, and the catch-up
    // cursor stays behind so the next pass retries this checkpoint.
    expect(await proverNode.getTipsStore().getL2BlockHash(BlockNumber(1))).toBeUndefined();
    expect(proverNode.getCheckpointStore().listAll()).toHaveLength(0);
    expect(sessionManager.onCheckpointAdded).not.toHaveBeenCalled();
    expect(follower.getLastProcessedCheckpoint()).toEqual(CheckpointNumber.ZERO);
  });

  it('refuses a checkpoint whose messages do not match its inbox rolling hash, then registers it once they do', async () => {
    // The message source still serves a pre-reorg message list of the right length: its end hash differs from the
    // one the checkpoint committed to. Registering would freeze the stale list into the prover, so the pass fails
    // and the cursor stays put; once the source has recovered, redelivering the event registers the corrected list.
    setupNotFullyProven();
    const inboxRollingHash = Fr.random();
    const checkpoint = makeCheckpoint(1, 1, 1, Fr.random(), inboxRollingHash, 2);
    const event = mineCheckpoint(checkpoint);

    serveMessageRange([Fr.random(), Fr.random()], Fr.random());
    await expect(follower.handleBlockStreamEvent(event)).rejects.toThrow(/do not match its inbox rolling hash/);
    expect(proverNode.getCheckpointStore().getByCheckpoint(checkpoint)).toBeUndefined();
    expect(proverNode.getCheckpointStore().listAll()).toHaveLength(0);
    expect(follower.getLastProcessedCheckpoint()).toEqual(CheckpointNumber.ZERO);

    const corrected = [Fr.random(), Fr.random()];
    serveMessageRange(corrected, inboxRollingHash);
    await follower.handleBlockStreamEvent(event);
    expect(proverNode.getCheckpointStore().getByCheckpoint(checkpoint)?.l1ToL2Messages).toEqual(corrected);
    expect(follower.getLastProcessedCheckpoint()).toEqual(CheckpointNumber(1));
  });

  it('registers a checkpoint with the messages whose end hash matches its inbox rolling hash', async () => {
    setupNotFullyProven();
    const inboxRollingHash = Fr.random();
    const checkpoint = makeCheckpoint(1, 1, 1, Fr.random(), inboxRollingHash, 2);
    const messages = [Fr.random(), Fr.random()];
    serveMessageRange(messages, inboxRollingHash);

    await follower.handleBlockStreamEvent(mineCheckpoint(checkpoint));

    expect(proverNode.getCheckpointStore().getByCheckpoint(checkpoint)?.l1ToL2Messages).toEqual(messages);
    expect(follower.getLastProcessedCheckpoint()).toEqual(CheckpointNumber(1));
  });

  it('leaves the tips store unadvanced when a handler propagates an error', async () => {
    // The prune handler throws when it cannot resolve the prune target's block data. That failure
    // propagates before the tips-store update, so the error surfaces to the L2BlockStream and the
    // tips stay put for a retry on the next poll.
    l2BlockSource.getBlockData.mockResolvedValue(undefined);

    const event: L2BlockStreamEvent = {
      type: 'chain-pruned',
      block: { number: BlockNumber(1), hash: '0x01' },
      checkpointed: makeTipId(1),
      proven: makeTipId(1),
    };

    await expect(follower.handleBlockStreamEvent(event)).rejects.toThrow(/cannot clamp checkpoint cursor/);

    // Tips left unadvanced so the L2BlockStream re-emits this event on its next poll.
    expect(await proverNode.getTipsStore().getL2BlockHash(BlockNumber(1))).toBeUndefined();
  });

  // ---------------- handleCheckpointEvent gating ----------------

  it('skips registration when the epoch is fully proven and our full-epoch proof of it is on L1', async () => {
    // Proven block sits at the last block of epoch 1 (epochDuration=1, slot=1). Block 2 must be
    // absent so isProvenBlockLastOfItsEpoch falls through to isEpochComplete and reports the
    // proven tip as the epoch's last block.
    l2BlockSource.getBlockNumber.mockResolvedValue(BlockNumber(1));
    l2BlockSource.getBlockData.mockImplementation(query =>
      Promise.resolve(
        'number' in query && query.number === 1
          ? makeBlockData({
              header: BlockHeader.empty({ globalVariables: GlobalVariables.empty({ slotNumber: SlotNumber(1) }) }),
            })
          : undefined,
      ),
    );
    l2BlockSource.isEpochComplete.mockResolvedValue(true);
    readOwnFullEpochProof.mockImplementation((epoch, length) =>
      Promise.resolve(epoch === EpochNumber(1) && length === 1),
    );

    await follower.handleBlockStreamEvent(mineCheckpoint(makeCheckpoint(1, 1, 1)));

    expect(proverNode.getCheckpointStore().listAll().length).toBe(0);
    expect(sessionManager.onCheckpointAdded).not.toHaveBeenCalled();
    // The whole-epoch skip still advances the cursor so we don't re-evaluate it next pass.
    expect(follower.getLastProcessedCheckpoint()).toEqual(CheckpointNumber(1));
  });

  it.each([
    { registration: false, why: 'is not on L1' },
    { registration: undefined, why: 'cannot be read from L1' },
  ])('registers a fully-proven epoch while our full-epoch proof of it $why', async ({ registration }) => {
    // The proof that moved the tip over epoch 1 may be another prover's, or one that landed while the
    // epoch was open. L1 still rewards our full-epoch proof, so the epoch's checkpoints must be proven. An unread
    // registration must not stall the catch-up; reconcile checks again before proving.
    setupRegistrationSuccess();
    setupEpochOneFullyProven();
    // Only the epoch's real checkpoint count gets this answer; any other count reads as registered and would skip.
    readOwnFullEpochProof.mockImplementation((epoch, length) =>
      Promise.resolve(epoch === EpochNumber(1) && length === 1 ? registration : true),
    );

    await follower.handleBlockStreamEvent(mineCheckpoint(makeCheckpoint(1, 1, 1)));

    expect(proverNode.getCheckpointStore().listAll().length).toBe(1);
    expect(sessionManager.onCheckpointAdded).toHaveBeenCalledWith(EpochNumber(1));
  });

  it('skips a fully-proven epoch when full-epoch proving is disabled', async () => {
    // Such a node never opens the full session and `startProof` refuses a covered epoch, so proving the epoch's
    // checkpoints would be wasted even though our full-epoch proof of it is not on L1.
    proverNode = createProverNode({ proverNodeDisableFullEpochProving: true });
    setupEpochOneFullyProven();
    readOwnFullEpochProof.mockResolvedValue(false);

    await follower.handleBlockStreamEvent(mineCheckpoint(makeCheckpoint(1, 1, 1)));

    expect(proverNode.getCheckpointStore().listAll().length).toBe(0);
    expect(sessionManager.onCheckpointAdded).not.toHaveBeenCalled();
  });

  it('skips a fully-proven epoch whose world-state history before it has been pruned', async () => {
    // Checkpoints 1-3 hold blocks 1-3 at slots 1-3, one epoch each. The catch-up resumes after checkpoint 2, and
    // registering checkpoint 3 reads the snapshot of block 2, which a small history retention has already pruned.
    setupRegistrationSuccess();
    mockChain({ provenBlock: 3, blockSlots: [0, 1, 2, 3] });
    mockOldestHistoricBlock(3);
    readOwnFullEpochProof.mockResolvedValue(false);
    setCursor(CheckpointNumber(2));

    await follower.handleBlockStreamEvent(mineCheckpoint(makeCheckpoint(3, 3, 3)));

    expect(proverNode.getCheckpointStore().listAll()).toEqual([]);
    expect(follower.getLastProcessedCheckpoint()).toEqual(CheckpointNumber(3));
  });

  it('skips epoch 0 when a snapshot after genesis has been pruned, and catches up past it', async () => {
    // Four-slot epochs. Epoch 0 holds checkpoints 1 and 2 (blocks 1 and 2, slots 1 and 2). Checkpoint 1 needs only
    // the genesis snapshot, but checkpoint 2 needs the snapshot of block 1, which is pruned. Checkpoint 3 (block 3,
    // slot 4) is in the next, unproven epoch and must still be registered. The catch-up walks from checkpoint 1.
    l2BlockSource.getL1Constants.mockResolvedValue({ ...l1Constants, epochDuration: 4 });
    setupRegistrationSuccess();
    mockChain({ provenBlock: 2, blockSlots: [0, 1, 2, 4] });
    mockOldestHistoricBlock(2);
    const snapshot = worldState.getSnapshot(BlockNumber(0));
    worldState.getSnapshot.mockImplementation(block => {
      if (block > 0 && block < 2) {
        throw new Error(`Snapshot ${block} has been pruned`);
      }
      return snapshot;
    });
    readOwnFullEpochProof.mockResolvedValue(false);
    mineCheckpoint(makeCheckpoint(1, 1, 1));
    mineCheckpoint(makeCheckpoint(2, 2, 2));
    const event = mineCheckpoint(makeCheckpoint(3, 4, 3));

    await follower.handleBlockStreamEvent(event);

    expect(
      proverNode
        .getCheckpointStore()
        .listAll()
        .map(p => p.checkpoint.number),
    ).toEqual([CheckpointNumber(3)]);
    expect(follower.getLastProcessedCheckpoint()).toEqual(CheckpointNumber(3));
  });

  it('skips epoch 0 when a snapshot inside its first multi-block checkpoint has been pruned', async () => {
    // Four-slot epochs. Epoch 0's only checkpoint holds blocks 1-3, so proving it reads the snapshots of blocks 0, 1
    // and 2. Block 1's snapshot is pruned. Checkpoint 2 (block 4, slot 4) is in the next, unproven epoch.
    l2BlockSource.getL1Constants.mockResolvedValue({ ...l1Constants, epochDuration: 4 });
    setupRegistrationSuccess();
    mockChain({ provenBlock: 3, blockSlots: [0, 1, 1, 1, 4] });
    mockOldestHistoricBlock(2);
    readOwnFullEpochProof.mockResolvedValue(false);
    const first = makeCheckpoint(1, 1, 1);
    mineCheckpoint(Checkpoint.from({ ...first, blocks: [1, 2, 3].map(n => makeBlock(n)) }));
    const event = mineCheckpoint(makeCheckpoint(2, 4, 4));

    await follower.handleBlockStreamEvent(event);

    expect(
      proverNode
        .getCheckpointStore()
        .listAll()
        .map(p => p.checkpoint.number),
    ).toEqual([CheckpointNumber(2)]);
  });

  it('registers the rest of a fully-proven epoch whose already-registered checkpoints need pruned history', async () => {
    // Four-slot epochs. Epoch 1 holds checkpoints 2 and 3 (blocks 2 and 3, slots 4 and 5). Checkpoint 2 was registered
    // before the proven tip covered the epoch. World state has since pruned block 1's snapshot, which only checkpoint
    // 2 needed; checkpoint 3 needs block 2's, which is still there.
    l2BlockSource.getL1Constants.mockResolvedValue({ ...l1Constants, epochDuration: 4 });
    setupRegistrationSuccess();
    mockChain({ provenBlock: 1, blockSlots: [0, 1, 4, 5] });
    readOwnFullEpochProof.mockResolvedValue(false);
    mineCheckpoint(makeCheckpoint(1, 1, 1));
    setCursor(CheckpointNumber(1));
    await follower.handleBlockStreamEvent(mineCheckpoint(makeCheckpoint(2, 4, 2)));

    mockChain({ provenBlock: 3, blockSlots: [0, 1, 4, 5] });
    mockOldestHistoricBlock(2);
    await follower.handleBlockStreamEvent(mineCheckpoint(makeCheckpoint(3, 5, 3)));

    expect(
      proverNode
        .getCheckpointStore()
        .listAll()
        .map(p => p.checkpoint.number),
    ).toEqual([CheckpointNumber(2), CheckpointNumber(3)]);
  });

  it('retries a stored checkpoint of a fully-proven epoch without rereading its pruned history', async () => {
    // Four-slot epochs. Epoch 1 holds checkpoints 2 and 3 (blocks 2 and 3, slots 4 and 5). Checkpoint 2 enters the
    // store but notifying the session manager fails, so the cursor stays at 1. World state then prunes block 1's
    // snapshot, which only checkpoint 2 needed.
    l2BlockSource.getL1Constants.mockResolvedValue({ ...l1Constants, epochDuration: 4 });
    setupRegistrationSuccess();
    mockChain({ provenBlock: 1, blockSlots: [0, 1, 4, 5] });
    readOwnFullEpochProof.mockResolvedValue(false);
    sessionManager.onCheckpointAdded.mockRejectedValueOnce(new Error('archiver unavailable'));
    mineCheckpoint(makeCheckpoint(1, 1, 1));
    setCursor(CheckpointNumber(1));
    await expect(follower.handleBlockStreamEvent(mineCheckpoint(makeCheckpoint(2, 4, 2)))).rejects.toThrow();

    mockChain({ provenBlock: 3, blockSlots: [0, 1, 4, 5] });
    mockOldestHistoricBlock(2);
    const snapshot = worldState.getSnapshot(BlockNumber(0));
    worldState.getSnapshot.mockImplementation(block => {
      if (block > 0 && block < 2) {
        throw new Error(`Snapshot ${block} has been pruned`);
      }
      return snapshot;
    });
    await follower.handleBlockStreamEvent(mineCheckpoint(makeCheckpoint(3, 5, 3)));

    expect(
      proverNode
        .getCheckpointStore()
        .listAll()
        .map(p => p.checkpoint.number),
    ).toEqual([CheckpointNumber(2), CheckpointNumber(3)]);
    expect(follower.getLastProcessedCheckpoint()).toEqual(CheckpointNumber(3));
  });

  it('skips a fully-proven epoch with our full-epoch proof on L1 while world state cannot report its history', async () => {
    // Checkpoint 3 (block 3, slot 3) is epoch 3's only checkpoint and needs block 2's snapshot. Registering it is not
    // needed, so a world-state status failure must not stall the catch-up on it.
    mockChain({ provenBlock: 3, blockSlots: [0, 1, 2, 3] });
    worldState.status.mockRejectedValue(new Error('world state unavailable'));
    readOwnFullEpochProof.mockResolvedValue(true);
    setCursor(CheckpointNumber(2));

    await follower.handleBlockStreamEvent(mineCheckpoint(makeCheckpoint(3, 3, 3)));

    expect(proverNode.getCheckpointStore().listAll()).toEqual([]);
    expect(follower.getLastProcessedCheckpoint()).toEqual(CheckpointNumber(3));
  });

  it('content-addresses the prover by the checkpoint archive root', async () => {
    setupNotFullyProven();
    const archiveRoot = Fr.random();

    await follower.handleBlockStreamEvent(mineCheckpoint(makeCheckpoint(1, 1, 2, archiveRoot)));

    const prover = proverNode.getCheckpointStore().listAll()[0];
    expect(prover.id).toContain(archiveRoot.toString());
  });

  it('uploads a checkpoint post-mortem when a registered checkpoint prover fails', async () => {
    // The store is wired so a checkpoint prover that fails (here its eager tx-gather rejects, as the
    // txProvider is unconfigured) routes through to tryUploadCheckpointFailure with that prover.
    setupNotFullyProven();
    const uploadSpy = jest.spyOn(proverNode, 'tryUploadCheckpointFailure').mockResolvedValue(undefined);

    await follower.handleBlockStreamEvent(mineCheckpoint(makeCheckpoint(3, 3, 3)));
    const prover = proverNode.getCheckpointStore().listAll()[0];
    // Wait for the eager pipeline to settle (it fails at gather), then the onFailed hook has fired.
    await prover.whenDone();

    expect(prover.isFailed()).toBe(true);
    expect(uploadSpy).toHaveBeenCalledWith(prover);
  });

  describe('isCheckpointCanonical', () => {
    it('is true when the archiver holds a block at the checkpoint tip with a matching archive root', async () => {
      const archiveRoot = Fr.random();
      const checkpoint = makeCheckpoint(3, 3, 3, archiveRoot);
      l2BlockSource.getBlock.mockResolvedValue(makeBlock(3, archiveRoot));

      await expect(proverNode.getFailureUploader().isCheckpointCanonical(checkpoint)).resolves.toBe(true);
    });

    it('is false when the checkpoint tip block was pruned out (archiver returns nothing)', async () => {
      const checkpoint = makeCheckpoint(3, 3, 3);
      l2BlockSource.getBlock.mockResolvedValue(undefined);

      await expect(proverNode.getFailureUploader().isCheckpointCanonical(checkpoint)).resolves.toBe(false);
    });

    it('is false when the tip block was replaced by a reorg (archive root differs)', async () => {
      const checkpoint = makeCheckpoint(3, 3, 3, Fr.random());
      l2BlockSource.getBlock.mockResolvedValue(makeBlock(3, Fr.random()));

      await expect(proverNode.getFailureUploader().isCheckpointCanonical(checkpoint)).resolves.toBe(false);
    });
  });

  it('does not upload a failed checkpoint that was pruned out of the canonical chain', async () => {
    // A prune-induced fork fault reaches onFailed just like a genuine sub-tree failure, but the pruned
    // checkpoint no longer exists on-chain — the expensive full snapshot must not be produced for it.
    proverNode = createProverNode({
      proverNodeFailedEpochStore: 'file:///tmp/does-not-matter',
      dataDirectory: '/tmp/does-not-matter',
      l1ChainId: 1,
      rollupVersion: 1,
    });
    const checkpoint = makeCheckpoint(3, 3, 3);
    l2BlockSource.getBlock.mockResolvedValue(undefined);
    const failedProver = new StubCheckpointProver({ checkpoint, epochNumber: EpochNumber(3) }, { isFailed: true });

    await expect(proverNode.tryUploadCheckpointFailure(failedProver)).resolves.toBeUndefined();
    expect(l2BlockSource.getBlock).toHaveBeenCalledWith({ number: checkpoint.blocks.at(-1)!.number });
    // World-state snapshotting is the first thing the real upload path touches; it must never be reached.
    expect(worldState.getSnapshot).not.toHaveBeenCalled();
  });

  // ---------------- forwarders ----------------

  it('startProof forwards to the session manager and returns the job id', async () => {
    sessionManager.startProof.mockResolvedValue('job-5');
    await expect(proverNode.startProof(EpochNumber(5))).resolves.toBe('job-5');
    expect(sessionManager.startProof).toHaveBeenCalledWith(EpochNumber(5), undefined);

    sessionManager.startProof.mockResolvedValue('job-5-12');
    await expect(proverNode.startProof(EpochNumber(5), 12)).resolves.toBe('job-5-12');
    expect(sessionManager.startProof).toHaveBeenCalledWith(EpochNumber(5), 12);
  });

  it('getJobs forwards to the session manager', async () => {
    sessionManager.getJobs.mockReturnValue([
      { uuid: 'a', status: 'awaiting-checkpoints', epochNumber: EpochNumber(3) },
    ]);
    const jobs = await proverNode.getJobs();
    expect(jobs).toEqual([{ uuid: 'a', status: 'awaiting-checkpoints', epochNumber: EpochNumber(3) }]);
  });

  it('watchJobs returns the jobs of now, and none before the session manager exists', () => {
    const jobs = [{ uuid: 'a', status: 'awaiting-checkpoints' as const, epochNumber: EpochNumber(3) }];
    sessionManager.getJobs.mockReturnValue(jobs);
    expect(proverNode.watchJobs(() => {}).jobs).toEqual(jobs);
    proverNode.clearSessionManager();
    expect(proverNode.watchJobs(() => {}).jobs).toEqual([]);
  });

  it('startProof throws when the session manager has not been constructed yet', async () => {
    proverNode.clearSessionManager();
    await expect(proverNode.startProof(EpochNumber(5))).rejects.toThrow(/not started/);
  });

  it('getJobs returns an empty array when the session manager has not been constructed', async () => {
    proverNode.clearSessionManager();
    await expect(proverNode.getJobs()).resolves.toEqual([]);
  });

  // ---------------- handleBlockStreamEvent: chain-proposed is a no-op ----------------

  it("'chain-proposed' invokes no event handler but records the tip", async () => {
    const reapSpy = jest.spyOn(proverNode.getCheckpointStore(), 'reapExpired');

    await follower.handleBlockStreamEvent({
      type: 'chain-proposed',
      block: { number: BlockNumber(1), hash: '0x01' },
      header: BlockHeader.empty(),
    });

    // No checkpoint, prune, or proven handler should have fired, and expiry is not on the event path.
    expect(sessionManager.onCheckpointAdded).not.toHaveBeenCalled();
    expect(sessionManager.onPrune).not.toHaveBeenCalled();
    expect(publishingService.onChainProven).not.toHaveBeenCalled();
    expect(reapSpy).not.toHaveBeenCalled();
    // The tips store recorded the proposed tip (it is the walk-back history in tips-only mode).
    expect(await proverNode.getTipsStore().getL2BlockHash(BlockNumber(1))).toEqual('0x01');
  });

  it('passes proposed, checkpointed and pruned tips to the early block prover when it is enabled', async () => {
    proverNode = createProverNode({ proverNodeEarlyBlockProving: true });
    const earlyBlockProver = proverNode.getEarlyBlockProver()!;
    const onChainProposed = jest.spyOn(earlyBlockProver, 'onChainProposed').mockReturnValue();
    const onChainCheckpointed = jest.spyOn(earlyBlockProver, 'onChainCheckpointed').mockReturnValue();
    const onChainPruned = jest.spyOn(earlyBlockProver, 'onChainPruned').mockReturnValue();
    setupNotFullyProven();

    await follower.handleBlockStreamEvent({
      type: 'chain-proposed',
      block: { number: BlockNumber(2), hash: '0x02' },
      header: BlockHeader.empty(),
    });
    expect(onChainProposed).toHaveBeenCalledWith(BlockNumber(2));

    await follower.handleBlockStreamEvent(mineCheckpoint(makeCheckpoint(1, 1, 1)));
    expect(onChainCheckpointed).toHaveBeenCalledWith(BlockNumber(1));

    // A prune that removes no checkpoint prover still reaches the early block prover.
    l2BlockSource.getBlockData.mockResolvedValue(makeBlockData({ checkpointNumber: CheckpointNumber(1) }));
    await follower.handleBlockStreamEvent({
      type: 'chain-pruned',
      block: { number: BlockNumber(1), hash: '0x01' },
      checkpointed: makeTipId(1),
      proven: makeTipId(1),
    });
    expect(sessionManager.onPrune).not.toHaveBeenCalled();
    expect(onChainPruned).toHaveBeenCalledWith(BlockNumber(1));
  });

  it('has no early block prover unless it is enabled', () => {
    expect(proverNode.getEarlyBlockProver()).toBeUndefined();
  });

  it('registers an early proposed checkpoint when early proving is enabled and promotes it on L1 confirmation', async () => {
    proverNode = createProverNode({ proverNodeEarlyBlockProving: true });
    setupNotFullyProven();
    l2BlockSource.getL1Constants.mockResolvedValue({
      ...EmptyL1RollupConstants,
      epochDuration: 4,
      proofSubmissionEpochs: 1,
    });

    const cp1 = makeCheckpoint(1, 1, 1);
    await follower.handleBlockStreamEvent(mineCheckpoint(cp1));
    const cp1Prover = proverNode.getCheckpointStore().getByCheckpoint(cp1);
    expect(cp1Prover?.isConfirmed()).toBe(true);

    const cp2 = makeCheckpoint(2, 2, 2);
    Object.assign(cp2.blocks[0], { archive: cp2.archive });
    l2BlockSource.getBlockNumber.mockImplementation(((query?: BlockQuery) =>
      Promise.resolve(
        query && 'tag' in query && query.tag === 'checkpointed' ? BlockNumber(1) : undefined,
      )) as L2BlockSource['getBlockNumber']);
    l2BlockSource.getBlockData.mockImplementation(query => {
      if ('number' in query && query.number === BlockNumber(1)) {
        return Promise.resolve({
          header: BlockHeader.empty({ globalVariables: GlobalVariables.empty({ slotNumber: SlotNumber(1) }) }),
        } as BlockData);
      }
      return Promise.resolve({ header: BlockHeader.empty() } as BlockData);
    });
    l2BlockSource.getProposedCheckpointData.mockResolvedValue({
      checkpointNumber: cp2.number,
      header: cp2.header,
      archive: cp2.archive,
      checkpointOutHash: Fr.ZERO,
      startBlock: cp2.blocks[0].number,
      blockCount: cp2.blocks.length,
      totalManaUsed: 0n,
      feeAssetPriceModifier: 0n,
      inboxMsgTotal: 0n,
    });
    l2BlockSource.getBlocks.mockResolvedValue(cp2.blocks);
    l1ToL2MessageSource.getL1ToL2MessageRange.mockResolvedValue({
      messages: [],
      start: { rollingHash: Fr.ZERO, totalMessageCount: 0n },
      end: { rollingHash: cp2.header.inboxRollingHash, totalMessageCount: 0n },
    });

    await follower.syncProposedCheckpoint();

    const earlyProver = proverNode.getCheckpointStore().getByCheckpoint(cp2);
    expect(earlyProver).toBeDefined();
    expect(earlyProver!.isConfirmed()).toBe(false);

    // Simulate the race where the archiver promotes cp2 to L1 (clearing proposedCheckpointData and advancing the
    // checkpointed tip) and syncProposedCheckpoint runs before the block stream delivers chain-checkpointed.
    l2BlockSource.getProposedCheckpointData.mockResolvedValue(undefined);
    l2BlockSource.getL2Tips.mockResolvedValue({
      checkpointed: {
        checkpoint: { number: cp2.number, hash: '0x02' },
        block: { number: BlockNumber(2), hash: '0x02' },
      },
    } as L2Tips);
    await follower.syncProposedCheckpoint();

    expect(earlyProver!.isCancelled()).toBe(false);
    expect(proverNode.getCheckpointStore().getByCheckpoint(cp2)).toBe(earlyProver);

    // When the matching checkpoint lands on L1, the same prover is promoted in place.
    await follower.handleBlockStreamEvent(mineCheckpoint(cp2));

    const confirmedProver = proverNode.getCheckpointStore().getByCheckpoint(cp2);
    expect(confirmedProver).toBe(earlyProver);
    expect(confirmedProver!.isConfirmed()).toBe(true);
  });

  it('registers a replacement proposed checkpoint early after a missed checkpoint prunes back to the confirmed tip', async () => {
    proverNode = createProverNode({ proverNodeEarlyBlockProving: true });
    setupNotFullyProven();
    l2BlockSource.getL1Constants.mockResolvedValue({
      ...EmptyL1RollupConstants,
      epochDuration: 4,
      proofSubmissionEpochs: 1,
    });

    // Checkpoint 1 (block 1) is confirmed on L1.
    const cp1 = makeCheckpoint(1, 1, 1);
    await follower.handleBlockStreamEvent(mineCheckpoint(cp1));

    const configureSlotMocks = (proposedCp: Checkpoint | undefined) => {
      l2BlockSource.getBlockNumber.mockImplementation(((query?: BlockQuery) =>
        Promise.resolve(
          query && 'tag' in query && query.tag === 'checkpointed' ? BlockNumber(1) : undefined,
        )) as L2BlockSource['getBlockNumber']);
      l2BlockSource.getBlockData.mockImplementation(query => {
        if ('number' in query && query.number === BlockNumber(1)) {
          return Promise.resolve({
            checkpointNumber: cp1.number,
            header: BlockHeader.empty({ globalVariables: GlobalVariables.empty({ slotNumber: SlotNumber(1) }) }),
          } as BlockData);
        }
        return Promise.resolve({ header: BlockHeader.empty() } as BlockData);
      });
      l2BlockSource.getProposedCheckpointData.mockResolvedValue(
        proposedCp
          ? {
              checkpointNumber: proposedCp.number,
              header: proposedCp.header,
              archive: proposedCp.archive,
              checkpointOutHash: Fr.ZERO,
              startBlock: proposedCp.blocks[0].number,
              blockCount: proposedCp.blocks.length,
              totalManaUsed: 0n,
              feeAssetPriceModifier: 0n,
              inboxMsgTotal: 0n,
            }
          : undefined,
      );
      if (proposedCp) {
        l2BlockSource.getBlocks.mockResolvedValue(proposedCp.blocks);
        l1ToL2MessageSource.getL1ToL2MessageRange.mockResolvedValue({
          messages: [],
          start: { rollingHash: Fr.ZERO, totalMessageCount: 0n },
          end: { rollingHash: proposedCp.header.inboxRollingHash, totalMessageCount: 0n },
        });
      }
    };

    // Proposed checkpoint 2 arrives at slot 2 and is registered early.
    const missedCp2 = makeCheckpoint(2, 2, 2);
    Object.assign(missedCp2.blocks[0], { archive: missedCp2.archive });
    configureSlotMocks(missedCp2);
    await follower.syncProposedCheckpoint();
    const missedProver = proverNode.getCheckpointStore().getByCheckpoint(missedCp2);
    expect(missedProver).toBeDefined();

    // Checkpoint 2 misses L1: the archiver prunes back to block 1 (the last block of confirmed checkpoint 1).
    configureSlotMocks(undefined);
    await follower.handleBlockStreamEvent({
      type: 'chain-pruned',
      block: { number: BlockNumber(1), hash: '0x01' },
      checkpointed: makeTipId(1),
      proven: makeTipId(0),
    });
    expect(missedProver!.isCancelled()).toBe(true);
    expect(follower.getLastProcessedCheckpoint()).toEqual(CheckpointNumber(1));

    // A replacement checkpoint 2 is proposed at slot 3 and must be registered early without waiting for L1.
    const replacementCp2 = makeCheckpoint(2, 3, 2);
    Object.assign(replacementCp2.blocks[0], { archive: replacementCp2.archive });
    configureSlotMocks(replacementCp2);
    await follower.syncProposedCheckpoint();

    const replacementProver = proverNode.getCheckpointStore().getByCheckpoint(replacementCp2);
    expect(replacementProver).toBeDefined();
    expect(replacementProver!.isConfirmed()).toBe(false);
  });

  // ---------------- checkEpochExpiry: latestEpoch < offset is a no-op ----------------

  it('the expiry sweep does nothing before the first proof-submission window has closed', async () => {
    // proofSubmissionEpochs=1 ⇒ offset=2. latestSlot=1 ⇒ latestEpoch=1 < 2.
    l2BlockSource.getSyncedL2SlotNumber.mockResolvedValue(SlotNumber(1));
    const reapSpy = jest.spyOn(proverNode.getCheckpointStore(), 'reapExpired');

    await proverNode.getExpirySweep().sweep();

    expect(reapSpy).not.toHaveBeenCalled();
    // High-water mark stays untouched.
    expect(proverNode.getExpirySweep().getLastExpiredEpoch()).toBeUndefined();
  });

  // ---------------- expireEpoch swallows getBlocks errors ----------------

  it('the expiry sweep still reaps the store when the chonk-release block fetch throws', async () => {
    // Three epochs would expire (latestSlot=4 ⇒ epochs 0..2). getBlocks throws for every call,
    // but reapExpired must still be invoked for each epoch and the high-water mark must still advance.
    l2BlockSource.getSyncedL2SlotNumber.mockResolvedValue(SlotNumber(4));
    l2BlockSource.getBlocks.mockRejectedValue(new Error('archiver unavailable'));
    const reapSpy = jest.spyOn(proverNode.getCheckpointStore(), 'reapExpired');

    await proverNode.getExpirySweep().sweep();

    expect(reapSpy.mock.calls.map(([e]) => Number(e))).toEqual([0, 1, 2]);
    expect(proverNode.getExpirySweep().getLastExpiredEpoch()).toEqual(EpochNumber(2));
  });

  // ---------------- handlePruneEvent dedupes affected epochs ----------------

  it('a prune reports each affected epoch once when several provers share it', async () => {
    // Suite default is epochDuration=1 (one slot per epoch ⇒ at most one prover per epoch).
    // To exercise dedup we need an epoch that holds multiple slots — override l1Constants
    // for this test to epochDuration=2 so slots 6 and 7 both live in epoch 3.
    const l1ConstantsTwo = { ...EmptyL1RollupConstants, epochDuration: 2, proofSubmissionEpochs: 1 };
    l2BlockSource.getL1Constants.mockResolvedValue(l1ConstantsTwo);
    setupRegistrationSuccess();

    // Register two checkpoints at slots 6 and 7 (both in epoch 3).
    await follower.handleBlockStreamEvent(mineCheckpoint(makeCheckpoint(1, 6, 6)));
    await follower.handleBlockStreamEvent(mineCheckpoint(makeCheckpoint(2, 7, 7)));
    expect(proverNode.getCheckpointStore().listAll().length).toBe(2);

    // Pruning to block 0 (genesis) marks both as pruned — onPrune must receive [EpochNumber(3)], not [3, 3].
    sessionManager.onPrune.mockClear();
    await follower.handleBlockStreamEvent({
      type: 'chain-pruned',
      block: { number: BlockNumber(0), hash: '0x00' },
      checkpointed: makeTipId(0),
      proven: makeTipId(0),
    });
    expect(sessionManager.onPrune).toHaveBeenCalledTimes(1);
    expect(sessionManager.onPrune).toHaveBeenCalledWith([EpochNumber(3)]);
  });

  describe('the epoch a restart resumes after', () => {
    // epochDuration=1 and proofSubmissionEpochs=1: at synced slot N, epochs up to N-2 can no longer be proven.
    it.each([
      { lastFullyProven: 5, syncedSlot: 6, expected: 4, why: 'lowers a proven epoch still in its window' },
      { lastFullyProven: 3, syncedSlot: 6, expected: 3, why: 'keeps an older fully-proven epoch' },
      {
        lastFullyProven: 5,
        syncedSlot: undefined,
        expected: 3,
        why: 'assumes the earliest epoch when no slot is synced',
      },
      { lastFullyProven: 0, syncedSlot: 1, expected: undefined, why: 'starts from scratch when no window has closed' },
      {
        lastFullyProven: undefined,
        syncedSlot: 6,
        expected: undefined,
        why: 'starts from scratch when nothing is proven',
      },
    ])('$why', async ({ lastFullyProven, syncedSlot, expected }) => {
      l2BlockSource.getSyncedL2SlotNumber.mockResolvedValue(
        syncedSlot === undefined ? undefined : SlotNumber(syncedSlot),
      );
      jest
        .spyOn(proverNode.getEpochProofStatus(), 'getLastFullyProvenEpoch')
        .mockResolvedValue(lastFullyProven === undefined ? undefined : EpochNumber(lastFullyProven));
      l2BlockSource.getCheckpointsData.mockResolvedValue([]);
      const result = await follower.seedCursor();
      expect(result).toEqual(expected === undefined ? undefined : EpochNumber(expected));
    });
  });

  it('a restart resumes before a fully-proven epoch that is still in its proof window', async () => {
    // epochDuration=1, proofSubmissionEpochs=1. Checkpoints 3, 4 and 5 sit at slots 3, 4 and 5. The proven tip is
    // block 5, the last block of epoch 5, and the chain is at slot 6, so only epochs up to 4 can no longer be proven.
    // The catch-up must revisit checkpoint 5 rather than resume after it.
    const checkpointSlots = [3, 4, 5].map(n => ({ checkpointNumber: CheckpointNumber(n), slot: SlotNumber(n) }));
    l2BlockSource.getBlockNumber.mockResolvedValue(BlockNumber(5));
    l2BlockSource.getBlockData.mockImplementation(query =>
      Promise.resolve(
        'number' in query && query.number === 5
          ? makeBlockData({
              header: BlockHeader.empty({ globalVariables: GlobalVariables.empty({ slotNumber: SlotNumber(5) }) }),
            })
          : undefined,
      ),
    );
    l2BlockSource.isEpochComplete.mockResolvedValue(true);
    l2BlockSource.getSyncedL2SlotNumber.mockResolvedValue(SlotNumber(6));
    l2BlockSource.getCheckpointsData.mockImplementation(query => {
      if (!('fromSlot' in query) || !query.reverse) {
        return Promise.resolve([]);
      }
      const atOrBefore = checkpointSlots.filter(c => c.slot <= query.fromSlot).reverse();
      return Promise.resolve(
        atOrBefore.slice(0, query.limit).map(c => mock<CheckpointData>({ checkpointNumber: c.checkpointNumber })),
      );
    });

    const resumeAfterEpoch = await follower.seedCursor();

    expect(follower.getLastProcessedCheckpoint()).toEqual(CheckpointNumber(4));
    // The node hands this epoch to the expiry sweep as already expired.
    expect(resumeAfterEpoch).toEqual(EpochNumber(4));
  });

  it('a restart seeds the cursor from the last checkpoint before an empty start epoch', async () => {
    // epochDuration=1: checkpoints sit at slots 2 and 3; the start epoch 5 holds none.
    const checkpointSlots = [
      { checkpointNumber: CheckpointNumber(1), slot: SlotNumber(2) },
      { checkpointNumber: CheckpointNumber(2), slot: SlotNumber(3) },
    ];
    l2BlockSource.getCheckpointsData.mockImplementation(query => {
      if (!('fromSlot' in query) || !query.reverse) {
        return Promise.resolve([]);
      }
      const atOrBefore = checkpointSlots.filter(c => c.slot <= query.fromSlot).reverse();
      return Promise.resolve(
        atOrBefore.slice(0, query.limit).map(c => mock<CheckpointData>({ checkpointNumber: c.checkpointNumber })),
      );
    });

    // The restart resumes after epoch 5: it is fully proven and, at slot 7, past its proof-submission window.
    jest.spyOn(proverNode.getEpochProofStatus(), 'getLastFullyProvenEpoch').mockResolvedValue(EpochNumber(5));
    l2BlockSource.getSyncedL2SlotNumber.mockResolvedValue(SlotNumber(7));

    await follower.seedCursor();

    expect(follower.getLastProcessedCheckpoint()).toEqual(CheckpointNumber(2));
  });

  // ---------------- helpers ----------------

  /** Places the follower's catch-up cursor directly, as if it had already processed up to this checkpoint. */
  function setCursor(checkpoint: CheckpointNumber) {
    follower['lastProcessedCheckpoint'] = checkpoint;
  }

  describe('with a limit for the proofs of part of an epoch', () => {
    const spends = [{ sender: EthAddress.random(), nonce: 3, maxSpend: 5n }];
    let limit: TestSpendLimit;

    beforeEach(() => {
      const privateAttempts = mock<PrivateProofAttempts>();
      privateAttempts.getPartialSpend.mockReturnValue(spends);
      proverNode = createProverNode({}, privateAttempts);
      limit = new TestSpendLimit();
    });

    it('has none without a relayer', () => {
      expect(proverNode.getSpendLimit()).toBeUndefined();
    });

    it('waits for the one of the relayer, which gets the proofs that can already be out', async () => {
      proverNode.waitForProofSpendLimit();
      await expect(proverNode.getSpendLimit()!.holdProofs(spends)).resolves.toHaveProperty('problem');
      await proverNode.setProofSpendLimit(limit);
      expect(limit.get(spends[0])).toEqual(5n);
      expect(proverNode.getSpendLimit()).toBe(limit);
    });

    it('goes on waiting if those cannot be recorded', async () => {
      proverNode.waitForProofSpendLimit();
      limit.adoptProofs = () => Promise.reject(new Error('disk full'));
      await expect(proverNode.setProofSpendLimit(limit)).rejects.toThrow('disk full');
      await expect(proverNode.getSpendLimit()!.holdProofs(spends)).resolves.toHaveProperty('problem');
    });
  });

  function createProverNode(
    config: ConstructorParameters<typeof TestProverNode>[10],
    privateAttempts?: PrivateProofAttempts,
  ): TestProverNode {
    const node = new TestProverNode(
      prover,
      publisherFactory,
      l2BlockSource,
      l1ToL2MessageSource,
      contractDataSource,
      worldState,
      { getTxProvider: () => txProvider },
      rollupContract,
      l1Metrics,
      avmSimulator,
      config,
      undefined,
      undefined,
      undefined,
      privateAttempts,
    );
    // Inject the session manager and publishing service without going through start() —
    // start() wires the publisher + block stream + ticker, none of which these unit tests
    // exercise.
    node.setSessionManager(sessionManager);
    node.setPublishingService(publishingService);
    readOwnFullEpochProof = jest.spyOn(node.getEpochProofStatus(), 'readOwnFullEpochProof').mockResolvedValue(false);
    follower = node.getCheckpointFollower();
    return node;
  }

  /**
   * Proven tip at block 1, the last block of epoch 1 (epochDuration=1, slot 1) with no block after it, so
   * `isEpochFullyProven(1)` holds. Blocks 0 and 1 have empty headers at slot 1, which registration reads as zero state.
   */
  function setupEpochOneFullyProven() {
    mockChain({ provenBlock: 1, blockSlots: [1, 1] });
  }

  /**
   * Mocks the proven tip at `provenBlock` and the archiver's block headers: block N exists at slot `blockSlots[N]`, with
   * an empty header that registration reads as zero state. Every epoch counts as complete.
   */
  function mockChain({ provenBlock, blockSlots }: { provenBlock: number; blockSlots: number[] }) {
    l2BlockSource.getBlockNumber.mockResolvedValue(BlockNumber(provenBlock));
    l2BlockSource.getBlockData.mockImplementation(query => {
      const slot = 'number' in query ? blockSlots[query.number] : undefined;
      return Promise.resolve(
        slot === undefined
          ? undefined
          : makeBlockData({
              header: BlockHeader.empty({ globalVariables: GlobalVariables.empty({ slotNumber: SlotNumber(slot) }) }),
            }),
      );
    });
    l2BlockSource.isEpochComplete.mockResolvedValue(true);
  }

  function makeBlockData(fields: Partial<BlockData> = {}): BlockData {
    return {
      header: BlockHeader.empty(),
      archive: AppendOnlyTreeSnapshot.empty(),
      blockHash: BlockHash.random(),
      checkpointNumber: CheckpointNumber(1),
      indexWithinCheckpoint: IndexWithinCheckpoint(0),
      ...fields,
    };
  }

  /** The light metadata the block source keeps for `checkpoint`. */
  function makeCheckpointData(checkpoint: Checkpoint): CheckpointData {
    return {
      checkpointNumber: checkpoint.number,
      header: checkpoint.header,
      archive: checkpoint.archive,
      startBlock: checkpoint.blocks[0].number,
      blockCount: checkpoint.blocks.length,
      checkpointOutHash: Fr.ZERO,
      feeAssetPriceModifier: 0n,
      attestations: [],
      verbatimAttestations: CommitteeAttestationsAndSigners.packAttestations([]),
      l1: L1PublishedData.random(),
    };
  }

  function mockOldestHistoricBlock(block: number) {
    worldState.status.mockResolvedValue(
      mock<WorldStateSynchronizerStatus>({
        syncSummary: mock<WorldStateSyncStatus>({ oldestHistoricBlockNumber: BlockNumber(block) }),
      }),
    );
  }

  /** Bypass `isEpochFullyProven` so checkpoint events register normally. */
  function setupNotFullyProven() {
    l2BlockSource.getBlockNumber.mockResolvedValue(undefined);
    setupRegistrationSuccess();
    // getBlockData returns a header that lets isEpochFullyProven bail out as "not proven"
    // and supplies a lastArchive.root plus an L1-to-L2 leaf count for collectRegisterData.
    l2BlockSource.getBlockData.mockResolvedValue(makeBlockData());
  }

  /**
   * Sets up everything `collectRegisterData` needs (world-state sync, L1→L2 message source,
   * archive sibling-path snapshot). Tests that want to override `getBlockNumber` /
   * `getBlockData` to drive `isEpochFullyProven` should call this and then set the
   * proven-tip mocks themselves.
   */
  function setupRegistrationSuccess() {
    worldState.syncImmediate.mockImplementation(blockNumber => Promise.resolve(blockNumber ?? BlockNumber.ZERO));
    l2BlockSource.getBlockData.mockResolvedValue(makeBlockData());
    const snapshot = mock<MerkleTreeReadOperations>();
    snapshot.getTreeInfo.mockImplementation(treeId =>
      Promise.resolve({ treeId, root: Fr.ZERO.toBuffer(), size: 1n, depth: ARCHIVE_HEIGHT }),
    );
    snapshot.getSiblingPath.mockResolvedValue(SiblingPath.random<TreeHeights[MerkleTreeId]>(ARCHIVE_HEIGHT));
    worldState.getSnapshot.mockReturnValue(snapshot);
  }

  function makeCheckpoint(
    checkpointNumber: number,
    slot: number,
    blockNumber: number,
    archiveRoot: Fr = Fr.random(),
    inboxRollingHash: Fr = Fr.ZERO,
    l1ToL2LeafCount: number = 0,
  ): Checkpoint {
    return new Checkpoint(
      new AppendOnlyTreeSnapshot(archiveRoot, TreeLeafIndex(blockNumber + 1)),
      CheckpointHeader.empty({ slotNumber: SlotNumber(slot), inboxRollingHash }),
      [makeBlock(blockNumber, archiveRoot, l1ToL2LeafCount)],
      CheckpointNumber(checkpointNumber),
    );
  }

  function makeBlock(blockNumber: number, archiveRoot: Fr = Fr.random(), l1ToL2LeafCount: number = 0): L2Block {
    return new L2Block(
      new AppendOnlyTreeSnapshot(archiveRoot, TreeLeafIndex(blockNumber + 1)),
      BlockHeader.empty({
        globalVariables: GlobalVariables.empty({ blockNumber: BlockNumber(blockNumber) }),
        state: new StateReference(
          new AppendOnlyTreeSnapshot(Fr.ZERO, TreeLeafIndex(l1ToL2LeafCount)),
          PartialStateReference.empty(),
        ),
      }),
      Body.empty(),
      CheckpointNumber(1),
      IndexWithinCheckpoint(0),
    );
  }

  /** A message range starting at position zero, holding `messages` and ending at `endRollingHash`. */
  function makeMessageRange(messages: Fr[], endRollingHash: Fr): InboxMessageRange {
    return {
      messages,
      start: { totalMessageCount: 0n, rollingHash: Fr.ZERO },
      end: { totalMessageCount: BigInt(messages.length), rollingHash: endRollingHash },
    };
  }

  /**
   * Serves `messages` from the message source only for the range `[0, messages.length)`, the one a checkpoint
   * consuming them after a parent at leaf count zero must request; any other range throws.
   */
  function serveMessageRange(messages: Fr[], endRollingHash: Fr) {
    l1ToL2MessageSource.getL1ToL2MessageRange.mockImplementation((startLeafCount, endLeafCount) => {
      if (startLeafCount !== 0n || endLeafCount !== BigInt(messages.length)) {
        return Promise.reject(new Error(`Unexpected message range [${startLeafCount}, ${endLeafCount})`));
      }
      return Promise.resolve(makeMessageRange(messages, endRollingHash));
    });
  }

  function makePublishedCheckpoint(checkpoint: Checkpoint): PublishedCheckpoint {
    const verbatimAttestations = CommitteeAttestationsAndSigners.packAttestations([]);
    return new PublishedCheckpoint(checkpoint, L1PublishedData.random(), [], verbatimAttestations);
  }

  /** Registry of mined checkpoints. */
  const mined = new Map<number, Checkpoint>();

  /**
   * Registers `checkpoint` with the block source mocks: its light metadata is returned by `getCheckpointsData`
   * range queries, and its full payload by `getCheckpoint({ number })`. Returns the thin `chain-checkpointed`
   * tip event that points at it — the block stream now delivers only the tip, and the prover-node fetches
   * everything between its cursor and the tip itself.
   */
  function mineCheckpoint(checkpoint: Checkpoint): L2BlockStreamEvent {
    mined.set(Number(checkpoint.number), checkpoint);
    l2BlockSource.getCheckpoint.mockImplementation(query => {
      if (!('number' in query)) {
        return Promise.resolve(undefined);
      }
      const number = Number(query.number);
      const found = mined.get(number);
      // Ancestors below the mined window exist on chain but are irrelevant to the scenario; serve a synthetic
      // parent so inbox rolling-hash sourcing for the earliest mined checkpoint resolves.
      const belowWindow = number > 0 && number < Math.min(...mined.keys());
      return Promise.resolve(
        makeMaybePublished(found ?? (belowWindow ? makeCheckpoint(number, number, number) : undefined)),
      );
    });
    l2BlockSource.getCheckpointsData.mockImplementation(async query => {
      if ('epoch' in query) {
        // Follow the constants the test has mocked, so the epoch split matches the rest of the node.
        const constants = await l2BlockSource.getL1Constants();
        return Promise.resolve(
          [...mined.values()]
            .filter(cp => getEpochAtSlot(cp.header.slotNumber, constants) === query.epoch)
            .map(cp => makeCheckpointData(cp)),
        );
      }
      if (!('from' in query)) {
        return Promise.resolve([]);
      }
      const data: CheckpointData[] = [];
      for (let n = Number(query.from); n < Number(query.from) + query.limit; n++) {
        const cp = mined.get(n);
        if (cp) {
          data.push(makeCheckpointData(cp));
        }
      }
      return Promise.resolve(data);
    });
    return {
      type: 'chain-checkpointed',
      block: { number: BlockNumber(checkpoint.blocks[0].number), hash: '0x01' },
      checkpoint: { number: checkpoint.number, hash: checkpoint.hash().toString() },
    };
  }

  function makeMaybePublished(checkpoint: Checkpoint | undefined): PublishedCheckpoint | undefined {
    return checkpoint ? makePublishedCheckpoint(checkpoint) : undefined;
  }
});

/** ProverNode subclass that exposes hooks for injecting a mocked SessionManager + reads. */
class TestProverNode extends ProverNode {
  public setSessionManager(sm: SessionManager): void {
    this.sessionManager = sm;
  }

  public clearSessionManager(): void {
    this.sessionManager = undefined;
  }

  public setPublishingService(svc: ProofPublishingService): void {
    this.publishingService = svc;
  }

  public getSpendLimit(): ProofSpendLimit | undefined {
    return this.proofSpendLimit;
  }

  public getEpochProofStatus(): EpochProofStatus {
    return this.epochProofStatus;
  }

  public getCheckpointFollower(): CheckpointFollower {
    return this.checkpointFollower;
  }

  public getExpirySweep(): EpochExpirySweep {
    return this.expirySweep;
  }

  public getEarlyBlockProver(): EarlyBlockProver | undefined {
    return this.earlyBlockProver;
  }

  public getFailureUploader(): FailureUploader {
    return this.failureUploader;
  }

  /** The follower's private tips store, which shows whether a chain event was acknowledged. */
  public getTipsStore(): L2TipsMemoryStore {
    return this.checkpointFollower['tipsStore'];
  }
}
