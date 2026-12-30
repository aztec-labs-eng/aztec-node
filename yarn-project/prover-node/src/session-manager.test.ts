import {
  BlockNumber,
  CheckpointNumber,
  EpochNumber,
  IndexWithinCheckpoint,
  SlotNumber,
  TreeLeafIndex,
} from '@aztec-labs/foundation/branded-types';
import { times } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { promiseWithResolvers } from '@aztec-labs/foundation/promise';
import { ManualDateProvider } from '@aztec-labs/foundation/timer';
import { BlockHash, CommitteeAttestationsAndSigners, type L2Block, type L2BlockSource } from '@aztec-labs/stdlib/block';
import { Checkpoint, L1PublishedData, PublishedCheckpoint } from '@aztec-labs/stdlib/checkpoint';
import { EmptyL1RollupConstants } from '@aztec-labs/stdlib/epoch-helpers';
import type { EpochProvingJobEvent, EpochProvingJobState } from '@aztec-labs/stdlib/interfaces/server';
import { CheckpointHeader } from '@aztec-labs/stdlib/rollup';
import { AppendOnlyTreeSnapshot } from '@aztec-labs/stdlib/trees';
import { BlockHeader, GlobalVariables } from '@aztec-labs/stdlib/tx';
import { getTelemetryClient } from '@aztec-labs/telemetry-client';
import { mock } from 'jest-mock-extended';

import type { CheckpointStore } from './checkpoint-store.js';
import { EpochProofStatus, type EpochProofStatusDeps } from './epoch-proof-status.js';
import { CheckpointProver } from './job/checkpoint-prover.js';
import { EpochSession, type EpochSessionDeps, type SessionSpec } from './job/epoch-session.js';
import { ProverNodeJobMetrics } from './metrics.js';
import type { ProofPublishingService } from './proof-publishing-service.js';
import {
  CheckpointNotRegisteredError,
  CheckpointOutOfEpochError,
  InvalidMinCheckpointError,
  SessionManager,
  type SessionManagerDeps,
} from './session-manager.js';
import { StubCheckpointProver } from './test/stub-checkpoint-prover.js';

describe('SessionManager', () => {
  // Two-slot epochs let a single epoch hold canonical checkpoints at distinct slots.
  // Epoch N covers slots [N*2, N*2+1]: epoch 3 → [6, 7], epoch 4 → [8, 9], epoch 7 → [14, 15].
  // Genesis is the test clock's start, so the epochs used here are still inside their proof-submission window.
  const testClockStartMs = Date.UTC(2025, 0, 1);
  const l1Constants = { ...EmptyL1RollupConstants, epochDuration: 2, l1GenesisTime: BigInt(testClockStartMs / 1000) };

  let store: ReturnType<typeof mock<CheckpointStore>>;
  let l2BlockSource: ReturnType<
    typeof mock<
      Pick<
        L2BlockSource,
        'isEpochComplete' | 'getCheckpoints' | 'getCheckpoint' | 'getL1Constants' | 'getBlockNumber' | 'getBlockData'
      >
    >
  >;
  let publishingService: ReturnType<typeof mock<ProofPublishingService>>;
  let rollupContract: ReturnType<typeof mock<EpochProofStatusDeps['rollupContract']>>;
  let proofStatus: EpochProofStatus;
  let metrics: ProverNodeJobMetrics;
  let dateProvider: ManualDateProvider;

  /** Mirror of fullSessions/partialSessions whose entries are stubs we control. */
  let stubs: StubSession[];
  /** Sessions the manager passed to the failure-upload callback. */
  let sessionFailures: EpochSession[];
  /** Everything that the manager reported about its sessions. */
  let jobEvents: EpochProvingJobEvent[];
  /** Resolves whenever the manager constructs a stub session. */
  let onConstruct: ((stub: StubSession) => void) | undefined;

  let manager: TestSessionManager;

  beforeEach(() => {
    store = mock<CheckpointStore>();
    l2BlockSource =
      mock<
        Pick<
          L2BlockSource,
          'isEpochComplete' | 'getCheckpoints' | 'getCheckpoint' | 'getL1Constants' | 'getBlockNumber' | 'getBlockData'
        >
      >();
    publishingService = mock<ProofPublishingService>();
    rollupContract = mock<EpochProofStatusDeps['rollupContract']>();
    dateProvider = new ManualDateProvider(testClockStartMs);
    proofStatus = new EpochProofStatus({ l2BlockSource, rollupContract, proverId: EthAddress.ZERO, dateProvider });
    const telemetry = getTelemetryClient();
    metrics = new ProverNodeJobMetrics(telemetry.getMeter('test'), telemetry.getTracer('test'));
    l2BlockSource.getL1Constants.mockResolvedValue(l1Constants);
    l2BlockSource.isEpochComplete.mockResolvedValue(false);
    l2BlockSource.getCheckpoints.mockResolvedValue([]);
    setStore([]);
    store.listForEpoch.mockResolvedValue([]);
    rollupContract.getHasSubmittedFullEpochProof.mockResolvedValue(false);

    stubs = [];
    sessionFailures = [];
    jobEvents = [];
    onConstruct = undefined;

    manager = new TestSessionManager(
      {
        checkpointStore: store,
        l2BlockSource,
        proverFactory: mock<SessionManagerDeps['proverFactory']>(),
        proverId: EthAddress.ZERO,
        proofStatus,
        publishingService,
        metrics,
        dateProvider,
        config: { maxPendingJobs: 0, tickIntervalMs: 60_000, finalizationDelayMs: undefined },
        onSessionFailed: session => {
          sessionFailures.push(session);
          return Promise.resolve();
        },
        onJobEvent: event => jobEvents.push(event),
      },
      (spec, provers) => {
        const stub = new StubSession(spec, provers);
        stubs.push(stub);
        onConstruct?.(stub);
        return stub;
      },
    );
  });

  afterEach(async () => {
    // Resolve any stub session that's still waiting so manager.stop() can drain.
    for (const stub of stubs) {
      stub.terminate('cancelled');
    }
    await manager.stop();
  });

  // ---------------- read views ----------------

  it('getJobs returns empty when no sessions exist', () => {
    expect(manager.getJobs()).toEqual([]);
  });

  it('getJobs reports every live session', async () => {
    await openCanonicalFullSession(EpochNumber(5), [proverWithSlot(10)]);
    const jobs = manager.getJobs();
    expect(jobs.length).toBe(1);
    expect(jobs[0].epochNumber).toEqual(EpochNumber(5));
    expect(jobs[0].status).toBe('awaiting-checkpoints');
  });

  // ---------------- opening full sessions ----------------

  it('does not open a full session when the epoch is incomplete on L1', async () => {
    const epoch = EpochNumber(3);
    l2BlockSource.isEpochComplete.mockResolvedValue(false);
    await manager.onCheckpointAdded(epoch);
    expect(stubs.length).toBe(0);
    expect(manager.getFullSession(epoch)).toBeUndefined();
  });

  it('does not open a full session when archiver checkpoints are not all in the store', async () => {
    const epoch = EpochNumber(3);
    l2BlockSource.isEpochComplete.mockResolvedValue(true);
    l2BlockSource.getCheckpoints.mockResolvedValue([archiverCp(1, 6), archiverCp(2, 7)]);
    // Store only has checkpoint 1.
    store.listInSlotRange.mockReturnValue([proverForCheckpoint(1, 6)]);
    await manager.onCheckpointAdded(epoch);
    expect(stubs.length).toBe(0);
    expect(manager.getFullSession(epoch)).toBeUndefined();
  });

  it('opens a full session when epoch complete + store fully covered', async () => {
    const epoch = EpochNumber(3);
    // Two canonical checkpoints at distinct slots within epoch 3's range [6, 7].
    const provers = [proverForCheckpoint(1, 6), proverForCheckpoint(2, 7)];
    l2BlockSource.isEpochComplete.mockResolvedValue(true);
    l2BlockSource.getCheckpoints.mockResolvedValue([archiverCp(1, 6), archiverCp(2, 7)]);
    store.listInSlotRange.mockReturnValue(provers);

    await manager.onCheckpointAdded(epoch);

    expect(stubs.length).toBe(1);
    expect(stubs[0].getSpec()).toEqual({
      kind: 'full',
      epochNumber: epoch,
      fromSlot: SlotNumber(6),
      toSlot: SlotNumber(7),
    });
    expect(stubs[0].getCheckpoints()).toEqual(provers);
    expect(manager.getFullSession(epoch)).toBe(stubs[0]);
  });

  it('does not open a duplicate full session if one already exists', async () => {
    const epoch = EpochNumber(3);
    await openCanonicalFullSession(epoch, [proverForCheckpoint(1, 6)]);
    expect(stubs.length).toBe(1);
    await manager.onCheckpointAdded(epoch);
    expect(stubs.length).toBe(1);
  });

  it('respects maxPendingJobs when opening full sessions', async () => {
    manager = new TestSessionManager(
      {
        checkpointStore: store,
        l2BlockSource,
        proverFactory: mock<SessionManagerDeps['proverFactory']>(),
        proverId: EthAddress.ZERO,
        proofStatus,
        publishingService,
        metrics,
        dateProvider,
        config: { maxPendingJobs: 1, tickIntervalMs: 60_000, finalizationDelayMs: undefined },
      },
      (spec, provers) => {
        const stub = new StubSession(spec, provers);
        stubs.push(stub);
        return stub;
      },
    );

    // Persistent mock implementations keyed by slot so reconcile's invariant checks
    // see consistent content for each session across multiple events. Epoch 3 → slot 6,
    // epoch 4 → slot 8 (each epoch's first slot under epochDuration=2).
    const epoch3Provers = [proverForCheckpoint(1, 6)];
    const epoch4Provers = [proverForCheckpoint(2, 8)];
    l2BlockSource.isEpochComplete.mockResolvedValue(true);
    l2BlockSource.getCheckpoints.mockImplementation(({ epoch }: { epoch: EpochNumber }) =>
      Promise.resolve(
        (Number(epoch) === 3 ? epoch3Provers : Number(epoch) === 4 ? epoch4Provers : []).map(p =>
          makePublishedCheckpoint(p.checkpoint),
        ),
      ),
    );
    store.listInSlotRange.mockImplementation((fromSlot: SlotNumber) => {
      if (Number(fromSlot) === 6) {
        return epoch3Provers;
      }
      if (Number(fromSlot) === 8) {
        return epoch4Provers;
      }
      return [];
    });

    await manager.onCheckpointAdded(EpochNumber(3));
    expect(stubs.length).toBe(1);
    // At the cap — second epoch is skipped.
    await manager.onCheckpointAdded(EpochNumber(4));
    expect(stubs.length).toBe(1);
    expect(manager.getFullSession(EpochNumber(4))).toBeUndefined();
  });

  describe('with full epoch proving disabled', () => {
    beforeEach(async () => {
      await manager.stop();
      manager = new TestSessionManager(
        {
          checkpointStore: store,
          l2BlockSource,
          proverFactory: mock<SessionManagerDeps['proverFactory']>(),
          proverId: EthAddress.ZERO,
          proofStatus,
          publishingService,
          metrics,
          dateProvider,
          config: {
            maxPendingJobs: 0,
            tickIntervalMs: 60_000,
            finalizationDelayMs: undefined,
            disableFullEpochProving: true,
          },
        },
        (spec, provers) => {
          const stub = new StubSession(spec, provers);
          stubs.push(stub);
          onConstruct?.(stub);
          return stub;
        },
      );
    });

    it('does not open a full session for a complete epoch', async () => {
      const epoch = EpochNumber(3);
      l2BlockSource.isEpochComplete.mockResolvedValue(true);
      l2BlockSource.getCheckpoints.mockResolvedValue([archiverCp(1, 6), archiverCp(2, 7)]);
      store.listInSlotRange.mockReturnValue([proverForCheckpoint(1, 6), proverForCheckpoint(2, 7)]);

      await manager.onCheckpointAdded(epoch);
      await manager.onPrune([epoch]);

      expect(stubs.length).toBe(0);
      expect(manager.getFullSession(epoch)).toBeUndefined();
    });

    it('does not open a full session on tick', async () => {
      mockNextUnprovenSlot(0, 6);
      l2BlockSource.isEpochComplete.mockResolvedValue(true);
      l2BlockSource.getCheckpoints.mockResolvedValue([archiverCp(1, 6)]);
      setStore([proverForCheckpoint(1, 6)]);

      await manager.onTick();

      expect(stubs.length).toBe(0);
      expect(manager.getFullSession(EpochNumber(3))).toBeUndefined();
    });

    it('still opens a partial session on startProof', async () => {
      const epoch = EpochNumber(7);
      const canonical = [proverForCheckpoint(1, 14)];
      store.listForEpoch.mockResolvedValue(canonical);
      setStore(canonical);

      const jobId = await manager.startProof(epoch);

      expect(stubs.length).toBe(1);
      expect(stubs[0].getSpec().kind).toBe('partial');
      expect(manager.getPartialSession(stubs[0].getSpec())?.getId()).toBe(jobId);
      expect(manager.getFullSession(epoch)).toBeUndefined();
    });
  });

  // ---------------- onTick ----------------

  it('onTick opens a full session for the next unproven epoch', async () => {
    // Nothing proven yet; block 1 (first unproven) sits at slot 6, which is in epoch 3 under epochDuration=2.
    mockNextUnprovenSlot(0, 6);
    const provers = [proverForCheckpoint(1, 6)];
    l2BlockSource.isEpochComplete.mockResolvedValue(true);
    l2BlockSource.getCheckpoints.mockResolvedValue([archiverCp(1, 6)]);
    setStore(provers);

    await manager.onTick();
    expect(manager.getFullSession(EpochNumber(3))).toBeDefined();
  });

  it('onTick does nothing when the next checkpoint to prove is not yet in the store', async () => {
    mockNextUnprovenSlot(2, undefined);
    l2BlockSource.isEpochComplete.mockResolvedValue(true);
    await manager.onTick();
    expect(stubs.length).toBe(0);
  });

  it('onTick does not open a session when the next epoch is incomplete', async () => {
    mockNextUnprovenSlot(0, 6);
    l2BlockSource.isEpochComplete.mockResolvedValue(false);
    await manager.onTick();
    expect(stubs.length).toBe(0);
    expect(manager.getFullSession(EpochNumber(3))).toBeUndefined();
  });

  it('onTick does not re-open a session that already exists', async () => {
    mockNextUnprovenSlot(0, 6);
    const provers = [proverForCheckpoint(1, 6)];
    l2BlockSource.isEpochComplete.mockResolvedValue(true);
    l2BlockSource.getCheckpoints.mockResolvedValue([archiverCp(1, 6)]);
    setStore(provers);

    await manager.onTick();
    expect(stubs.length).toBe(1);
    // A second tick with the same proven height must not open a duplicate.
    await manager.onTick();
    expect(stubs.length).toBe(1);
  });

  it('skips opening a full session while a checkpoint prover in the set has failed', async () => {
    // A checkpoint prover fault (a sub-tree fault or a prune-induced fork fault) marks the checkpoint prover failed.
    // A session over it can never produce its block proofs, so openFullSessionIfReady skips it — on both
    // the tick and checkpoint triggers, cheaply and with no bookkeeping. It stays skipped until a
    // prune/re-add replaces the failed checkpoint (see the recovery tests below) or the epoch expires.
    mockNextUnprovenSlot(0, 6);
    l2BlockSource.isEpochComplete.mockResolvedValue(true);
    l2BlockSource.getCheckpoints.mockResolvedValue([archiverCp(1, 6)]);
    setStore([failedProverForCheckpoint(1, 6)]);

    await manager.onTick();
    await manager.onTick();
    await manager.onCheckpointAdded(EpochNumber(3));

    expect(stubs.length).toBe(0);
    expect(manager.getFullSession(EpochNumber(3))).toBeUndefined();
  });

  it('retains a full session that failed on its own account, uploads once, and does not re-prove it', async () => {
    // A session-level failure (top-tree prove or L1 submit) with every checkpoint prover healthy ends the
    // session in 'failed'. Because healthy checkpoint provers rule out a prune, this is a race free failure:
    // it uploads a post-mortem exactly once, and the failed session is retained so the tick does not
    // re-prove a deterministically-failing epoch.
    mockNextUnprovenSlot(0, 6);
    l2BlockSource.isEpochComplete.mockResolvedValue(true);
    l2BlockSource.getCheckpoints.mockResolvedValue([archiverCp(1, 6)]);
    setStore([proverForCheckpoint(1, 6)]);

    await manager.onTick();
    expect(stubs.length).toBe(1);
    const failed = stubs[0];
    failed.terminate('failed');
    await flushSessionCompletion();

    // Uploaded exactly once, for this session.
    expect(sessionFailures).toHaveLength(1);
    expect(sessionFailures[0]).toBe(failed);

    // Retained (not deleted) and never re-proved by the tick.
    await manager.onTick();
    await manager.onTick();
    expect(stubs.length).toBe(1);
    expect(manager.getFullSession(EpochNumber(3))).toBe(failed);
    expect(sessionFailures).toHaveLength(1); // still just the one upload
  });

  it.each(['failed', 'completed'] as const)(
    'replaces a retained %s session when its canonical content changes (re-add)',
    async state => {
      // A re-add over new content replaces the retained marker so the epoch can be proven over the new provers.
      mockNextUnprovenSlot(0, 6);
      l2BlockSource.isEpochComplete.mockResolvedValue(true);
      l2BlockSource.getCheckpoints.mockResolvedValue([archiverCp(1, 6)]);
      setStore([proverForCheckpoint(1, 6)]);

      await manager.onTick();
      stubs[0].terminate(state);
      await flushSessionCompletion();

      // Content changes (a re-add at a different slot in the epoch) → the retained session is replaced.
      setStore([proverForCheckpoint(2, 7)]);
      await manager.onTick();

      const replacement = manager.getFullSession(EpochNumber(3));
      expect(replacement).toBeDefined();
      expect(replacement).not.toBe(stubs[0]);
      expect(replacement!.isTerminal()).toBe(false);
      expect(replacement!.getCheckpoints().map(p => p.id)).toEqual([proverForCheckpoint(2, 7).id]);
      expect(stubs.length).toBe(2);
    },
  );

  it('does not upload when a session stops because a checkpoint prover failed', async () => {
    // A 'stopped' session (a prover under it failed — possibly a prune) is not the session's own failure,
    // so no post-mortem is uploaded (contrast with a 'failed' session, which uploads).
    mockNextUnprovenSlot(0, 6);
    l2BlockSource.isEpochComplete.mockResolvedValue(true);
    l2BlockSource.getCheckpoints.mockResolvedValue([archiverCp(1, 6)]);
    setStore([proverForCheckpoint(1, 6)]);

    await manager.onTick();
    expect(stubs.length).toBe(1);
    stubs[0].terminate('stopped');
    await flushSessionCompletion();

    expect(sessionFailures).toEqual([]);
  });

  it('does not churn sessions after a stopped session while the failed prover remains canonical', async () => {
    const epoch = EpochNumber(3);
    mockNextUnprovenSlot(0, 6);
    l2BlockSource.isEpochComplete.mockResolvedValue(true);
    l2BlockSource.getCheckpoints.mockResolvedValue([archiverCp(1, 6)]);
    setStore([proverForCheckpoint(1, 6)]);

    await manager.onTick();
    expect(stubs.length).toBe(1);

    stubs[0].terminate('stopped');
    await flushSessionCompletion();

    // The same canonical prover is now sticky-failed. Reconcile should delete the terminal stopped
    // session, but the failed-prover guard must prevent constructing/proving/deleting a new one on
    // repeated triggers.
    setStore([failedProverForCheckpoint(1, 6)]);

    await manager.onTick();
    expect(manager.getFullSession(epoch)).toBeUndefined();
    expect(stubs.length).toBe(1);

    await manager.onTick();
    await manager.onCheckpointAdded(epoch);
    await manager.onPrune([epoch]);

    expect(manager.getFullSession(epoch)).toBeUndefined();
    expect(stubs.length).toBe(1);
    expect(sessionFailures).toEqual([]);
  });

  it('onTick does not re-prove a completed full epoch while the archiver proven tip is stale', async () => {
    const epoch = EpochNumber(3);
    mockNextUnprovenSlot(2, 6);
    const provers = [proverForCheckpoint(3, 6), proverForCheckpoint(4, 7)];
    l2BlockSource.isEpochComplete.mockResolvedValue(true);
    l2BlockSource.getCheckpoints.mockResolvedValue([archiverCp(3, 6), archiverCp(4, 7)]);
    store.listInSlotRange.mockReturnValue(provers);

    await manager.onTick();
    const original = stubs[0];
    expect(original.getSpec()).toEqual({
      kind: 'full',
      epochNumber: epoch,
      fromSlot: SlotNumber(6),
      toSlot: SlotNumber(7),
    });
    expect(original.getCheckpoints()).toEqual(provers);
    original.terminate('completed');
    await flushSessionCompletion();

    // Successful submission can precede the archiver observing the new proven tip.
    await manager.onTick();
    await manager.onTick();

    expect(manager.getJobs().filter(job => job.status !== 'completed')).toEqual([]);
    expect(stubs.map(session => ({ spec: session.getSpec(), state: session.getState() }))).toEqual([
      { spec: original.getSpec(), state: 'completed' },
    ]);
  });

  it('onTick does not reopen a covered epoch whose completed session is retained', async () => {
    // Our full session for epoch 3 completes, then the proven tip moves past epoch 3's blocks. Its checkpoints stay
    // in the store until the proof window closes, so the tick keeps considering it as a covered epoch. The retained
    // completed session is what stops the reopen, before any L1 read.
    setStore([proverForCheckpoint(1, 6)]);
    l2BlockSource.isEpochComplete.mockResolvedValue(true);
    l2BlockSource.getCheckpoints.mockImplementation(({ epoch }: { epoch: EpochNumber }) =>
      Promise.resolve(Number(epoch) === 3 ? [archiverCp(1, 6)] : []),
    );
    mockNextUnprovenSlot(0, 6);

    await manager.onTick();
    expect(stubs.length).toBe(1);
    stubs[0].terminate('completed');
    await flushSessionCompletion();

    // The proven tip covers epoch 3's only block; the next unproven block is in epoch 4, which has no checkpoints.
    mockNextUnprovenSlot(1, 8);
    await manager.onTick();
    await manager.onTick();

    expect(stubs.length).toBe(1);
    expect(manager.getFullSession(EpochNumber(3))).toBe(stubs[0]);
    expect(rollupContract.getHasSubmittedFullEpochProof).not.toHaveBeenCalled();
  });

  it('onTick opens a full session for an epoch the proven tip covered while it was still open', async () => {
    // Epoch 3's only checkpoint (block 1) arrives while the epoch is open, so no session opens. A proof of it
    // then lands before the epoch ends and moves the proven tip over it. L1 registered that proof as non-full,
    // so it still accepts and rewards our full-epoch proof once the epoch has ended.
    const epoch = EpochNumber(3);
    const provers = [proverForCheckpoint(1, 6)];
    setStore(provers);
    l2BlockSource.getCheckpoints.mockImplementation(({ epoch: e }: { epoch: EpochNumber }) =>
      Promise.resolve(Number(e) === 3 ? [archiverCp(1, 6)] : []),
    );
    await manager.onCheckpointAdded(epoch);
    expect(stubs).toHaveLength(0);

    mockNextUnprovenSlot(1, undefined);
    await manager.onTick();
    expect(stubs).toHaveLength(0);

    // Epoch 3 ends and epoch 4 receives its first block, so the next unproven epoch is 4.
    l2BlockSource.isEpochComplete.mockImplementation(e => Promise.resolve(Number(e) === 3));
    mockNextUnprovenSlot(1, 8);
    await manager.onTick();

    expect(stubs.map(s => s.getSpec())).toEqual([
      { kind: 'full', epochNumber: epoch, fromSlot: SlotNumber(6), toSlot: SlotNumber(7) },
    ]);
  });

  it('onTick does not open a covered epoch once our own full-epoch proof of it is on L1', async () => {
    // E.g. after a restart, which drops the retained completed session for an epoch we already proved.
    const provers = [proverForCheckpoint(1, 6)];
    setStore(provers);
    l2BlockSource.isEpochComplete.mockResolvedValue(true);
    l2BlockSource.getCheckpoints.mockResolvedValue([archiverCp(1, 6)]);
    mockNextUnprovenSlot(1, undefined);
    rollupContract.getHasSubmittedFullEpochProof.mockImplementation((epoch, length, prover) =>
      Promise.resolve(Number(epoch) === 3 && length === 1 && prover.toString() === EthAddress.ZERO.toString()),
    );

    await manager.onTick();
    await manager.onTick();

    expect(stubs).toHaveLength(0);
  });

  it('onTick still opens the next unproven epoch while the L1 read for a covered epoch fails', async () => {
    // Epoch 3 (block 1) is covered by the proven tip; epoch 4 (block 2) is the next unproven epoch.
    const epoch3Provers = [proverForCheckpoint(1, 6)];
    const epoch4Provers = [proverForCheckpoint(2, 8)];
    setStore([...epoch3Provers, ...epoch4Provers]);
    l2BlockSource.getCheckpoints.mockImplementation(({ epoch }: { epoch: EpochNumber }) =>
      Promise.resolve(Number(epoch) === 3 ? [archiverCp(1, 6)] : Number(epoch) === 4 ? [archiverCp(2, 8)] : []),
    );
    l2BlockSource.isEpochComplete.mockResolvedValue(true);
    mockNextUnprovenSlot(1, 8);
    rollupContract.getHasSubmittedFullEpochProof.mockRejectedValue(new Error('L1 unavailable'));

    await manager.onTick();
    expect(stubs.map(s => s.getSpec().epochNumber)).toEqual([EpochNumber(4)]);

    // While L1 is unavailable, the covered epoch is read at most once per slot rather than on every tick.
    rollupContract.getHasSubmittedFullEpochProof.mockResolvedValue(false);
    await manager.onTick();
    expect(rollupContract.getHasSubmittedFullEpochProof).toHaveBeenCalledTimes(1);

    dateProvider.advanceTime(l1Constants.slotDuration);
    await manager.onTick();
    expect(stubs.map(s => s.getSpec().epochNumber)).toEqual([EpochNumber(4), EpochNumber(3)]);
  });

  it('onTick gives the last session slot to the next unproven epoch ahead of a covered one', async () => {
    manager = new TestSessionManager(
      {
        checkpointStore: store,
        l2BlockSource,
        proverFactory: mock<SessionManagerDeps['proverFactory']>(),
        proverId: EthAddress.ZERO,
        proofStatus,
        publishingService,
        metrics,
        dateProvider,
        config: { maxPendingJobs: 1, tickIntervalMs: 60_000, finalizationDelayMs: undefined },
      },
      (spec, provers) => {
        const stub = new StubSession(spec, provers);
        stubs.push(stub);
        return stub;
      },
    );
    // Epoch 3 (block 1) is covered by the proven tip; epoch 4 (block 2) is the next unproven epoch.
    const epoch3Provers = [proverForCheckpoint(1, 6)];
    const epoch4Provers = [proverForCheckpoint(2, 8)];
    setStore([...epoch3Provers, ...epoch4Provers]);
    l2BlockSource.getCheckpoints.mockImplementation(({ epoch }: { epoch: EpochNumber }) =>
      Promise.resolve(Number(epoch) === 3 ? [archiverCp(1, 6)] : Number(epoch) === 4 ? [archiverCp(2, 8)] : []),
    );
    l2BlockSource.isEpochComplete.mockResolvedValue(true);
    mockNextUnprovenSlot(1, 8);

    await manager.onTick();

    expect(stubs.map(s => s.getSpec().epochNumber)).toEqual([EpochNumber(4)]);
  });

  it('a checkpoint event leaves a covered epoch to the tick, so it cannot take the slot of the next one', async () => {
    // A restart catch-up registers the covered epoch 3 before the next unproven epoch 4. With one session slot, the
    // checkpoint event for epoch 3 must not open it ahead of epoch 4.
    manager = new TestSessionManager(
      {
        checkpointStore: store,
        l2BlockSource,
        proverFactory: mock<SessionManagerDeps['proverFactory']>(),
        proverId: EthAddress.ZERO,
        proofStatus,
        publishingService,
        metrics,
        dateProvider,
        config: { maxPendingJobs: 1, tickIntervalMs: 60_000, finalizationDelayMs: undefined },
      },
      (spec, provers) => {
        const stub = new StubSession(spec, provers);
        stubs.push(stub);
        return stub;
      },
    );
    setStore([proverForCheckpoint(1, 6), proverForCheckpoint(2, 8)]);
    l2BlockSource.getCheckpoints.mockImplementation(({ epoch }: { epoch: EpochNumber }) =>
      Promise.resolve(Number(epoch) === 3 ? [archiverCp(1, 6)] : Number(epoch) === 4 ? [archiverCp(2, 8)] : []),
    );
    l2BlockSource.isEpochComplete.mockResolvedValue(true);
    mockNextUnprovenSlot(1, 8);

    await manager.onCheckpointAdded(EpochNumber(3));
    await manager.onCheckpointAdded(EpochNumber(4));
    await manager.onTick();

    expect(stubs.map(s => s.getSpec().epochNumber)).toEqual([EpochNumber(4)]);
  });

  it('onTick keeps the last session slot free while the next unproven epoch is still being registered', async () => {
    // A restart catch-up has registered covered epoch 3, and a tick runs before it registers the complete next
    // unproven epoch 4. The tick must not give epoch 3 the only slot that epoch 4 is about to need.
    manager = new TestSessionManager(
      {
        checkpointStore: store,
        l2BlockSource,
        proverFactory: mock<SessionManagerDeps['proverFactory']>(),
        proverId: EthAddress.ZERO,
        proofStatus,
        publishingService,
        metrics,
        dateProvider,
        config: { maxPendingJobs: 1, tickIntervalMs: 60_000, finalizationDelayMs: undefined },
      },
      (spec, provers) => {
        const stub = new StubSession(spec, provers);
        stubs.push(stub);
        return stub;
      },
    );
    const epoch3Prover = proverForCheckpoint(1, 6);
    const epoch4Prover = proverForCheckpoint(2, 8);
    l2BlockSource.getCheckpoints.mockImplementation(({ epoch }: { epoch: EpochNumber }) =>
      Promise.resolve(Number(epoch) === 3 ? [archiverCp(1, 6)] : Number(epoch) === 4 ? [archiverCp(2, 8)] : []),
    );
    l2BlockSource.isEpochComplete.mockResolvedValue(true);
    mockNextUnprovenSlot(1, 8);

    setStore([epoch3Prover]);
    await manager.onCheckpointAdded(EpochNumber(3));
    await manager.onTick();
    expect(stubs).toHaveLength(0);

    setStore([epoch3Prover, epoch4Prover]);
    await manager.onCheckpointAdded(EpochNumber(4));
    await manager.onTick();

    expect(stubs.map(s => s.getSpec().epochNumber)).toEqual([EpochNumber(4)]);
  });

  it('onTick keeps the last session slot free while the complete next epoch has no indexed checkpoint yet', async () => {
    // Epoch 4 is complete by L1 time but the archiver has not indexed its checkpoint yet. Any complete next unproven
    // epoch without a session keeps one slot free, whatever stopped it from opening.
    manager = new TestSessionManager(
      {
        checkpointStore: store,
        l2BlockSource,
        proverFactory: mock<SessionManagerDeps['proverFactory']>(),
        proverId: EthAddress.ZERO,
        proofStatus,
        publishingService,
        metrics,
        dateProvider,
        config: { maxPendingJobs: 1, tickIntervalMs: 60_000, finalizationDelayMs: undefined },
      },
      (spec, provers) => {
        const stub = new StubSession(spec, provers);
        stubs.push(stub);
        return stub;
      },
    );
    setStore([proverForCheckpoint(1, 6)]);
    l2BlockSource.getCheckpoints.mockImplementation(({ epoch }: { epoch: EpochNumber }) =>
      Promise.resolve(Number(epoch) === 3 ? [archiverCp(1, 6)] : []),
    );
    l2BlockSource.isEpochComplete.mockResolvedValue(true);
    mockNextUnprovenSlot(1, 8);

    await manager.onTick();

    expect(stubs).toHaveLength(0);
  });

  it('a checkpoint event for a covered epoch does not load the epoch from the archiver', async () => {
    // A restart catch-up registers a covered epoch one checkpoint at a time; each event must stay cheap, since only
    // the tick opens a covered epoch.
    setStore([proverForCheckpoint(1, 6)]);
    l2BlockSource.isEpochComplete.mockResolvedValue(true);
    mockNextUnprovenSlot(1, 8);

    await manager.onCheckpointAdded(EpochNumber(3));

    expect(l2BlockSource.getCheckpoints).not.toHaveBeenCalled();
    expect(stubs).toHaveLength(0);
  });

  it('onTick does not open a covered epoch once its proof-submission deadline has passed', async () => {
    // The expiry sweep reaps the epoch's checkpoints on its own ticker, so the tick can still see them briefly.
    setStore([proverForCheckpoint(1, 6)]);
    l2BlockSource.isEpochComplete.mockResolvedValue(true);
    l2BlockSource.getCheckpoints.mockResolvedValue([archiverCp(1, 6)]);
    mockNextUnprovenSlot(1, undefined);
    // Epoch 3's deadline is the start of epoch 3 + proofSubmissionEpochs + 1 = 5, i.e. slot 10.
    dateProvider.advanceTime(10 * l1Constants.slotDuration);

    await manager.onTick();

    expect(stubs).toHaveLength(0);
  });

  it('onTick does not hold the last session slot for a next epoch blocked by a failed checkpoint prover', async () => {
    // Epoch 4 cannot open until a prune/re-add replaces its failed prover, so covered epoch 3 may use the slot.
    manager = new TestSessionManager(
      {
        checkpointStore: store,
        l2BlockSource,
        proverFactory: mock<SessionManagerDeps['proverFactory']>(),
        proverId: EthAddress.ZERO,
        proofStatus,
        publishingService,
        metrics,
        dateProvider,
        config: { maxPendingJobs: 1, tickIntervalMs: 60_000, finalizationDelayMs: undefined },
      },
      (spec, provers) => {
        const stub = new StubSession(spec, provers);
        stubs.push(stub);
        return stub;
      },
    );
    setStore([proverForCheckpoint(1, 6), failedProverForCheckpoint(2, 8)]);
    l2BlockSource.getCheckpoints.mockImplementation(({ epoch }: { epoch: EpochNumber }) =>
      Promise.resolve(Number(epoch) === 3 ? [archiverCp(1, 6)] : Number(epoch) === 4 ? [archiverCp(2, 8)] : []),
    );
    l2BlockSource.isEpochComplete.mockResolvedValue(true);
    mockNextUnprovenSlot(1, 8);

    await manager.onTick();

    expect(stubs.map(s => s.getSpec().epochNumber)).toEqual([EpochNumber(3)]);
  });

  it('onTick reads L1 again within the slot when the stored checkpoint count changes', async () => {
    // A registration confirmed for one checkpoint says nothing about the epoch with two. While the catch-up adds the
    // second checkpoint, the tick must read L1 for the new count rather than reuse the cached answer.
    const first = proverForCheckpoint(1, 6);
    const second = proverForCheckpoint(2, 7);
    l2BlockSource.isEpochComplete.mockResolvedValue(true);
    l2BlockSource.getCheckpoints.mockResolvedValue([archiverCp(1, 6), archiverCp(2, 7)]);
    mockNextUnprovenSlot(2, undefined);
    rollupContract.getHasSubmittedFullEpochProof.mockImplementation((_epoch, length) => Promise.resolve(length === 1));

    setStore([first]);
    await manager.onTick();
    expect(stubs).toHaveLength(0);

    setStore([first, second]);
    await manager.onTick();

    expect(stubs.map(s => s.getSpec().epochNumber)).toEqual([EpochNumber(3)]);
  });

  it('onTick reuses a failed registration read within the slot while the store fills up', async () => {
    // A restart catch-up registers covered epoch 3 one checkpoint at a time, so each tick sees a larger store.
    // During an L1 outage, each new count must not trigger another slow read within the same slot.
    const first = proverForCheckpoint(1, 6);
    const second = proverForCheckpoint(2, 7);
    l2BlockSource.isEpochComplete.mockResolvedValue(true);
    l2BlockSource.getCheckpoints.mockResolvedValue([archiverCp(1, 6), archiverCp(2, 7)]);
    mockNextUnprovenSlot(2, undefined);
    rollupContract.getHasSubmittedFullEpochProof.mockRejectedValue(new Error('L1 unavailable'));

    setStore([first]);
    await manager.onTick();
    setStore([first, second]);
    await manager.onTick();

    expect(rollupContract.getHasSubmittedFullEpochProof).toHaveBeenCalledTimes(1);
    expect(stubs).toHaveLength(0);
  });

  it('onTick re-reads our full-epoch proof registration once per L2 slot', async () => {
    // A covered epoch with no session whose full-epoch proof is ours, e.g. submitted by an HA peer sharing our
    // prover id. Ticks run every polling interval, so re-reading L1 on each one would be steady RPC load. Reading
    // again after a slot notices an L1 reorg that dropped the registration.
    const provers = [proverForCheckpoint(1, 6)];
    setStore(provers);
    l2BlockSource.isEpochComplete.mockResolvedValue(true);
    l2BlockSource.getCheckpoints.mockResolvedValue([archiverCp(1, 6)]);
    mockNextUnprovenSlot(1, undefined);
    rollupContract.getHasSubmittedFullEpochProof.mockResolvedValue(true);

    await manager.onTick();
    await manager.onTick();
    await manager.onTick();
    expect(stubs).toHaveLength(0);
    expect(rollupContract.getHasSubmittedFullEpochProof).toHaveBeenCalledTimes(1);
    // Nor is the epoch loaded from the archiver while the cached answer keeps it closed.
    expect(l2BlockSource.getCheckpoints).not.toHaveBeenCalled();

    rollupContract.getHasSubmittedFullEpochProof.mockResolvedValue(false);
    dateProvider.advanceTime(l1Constants.slotDuration);
    await manager.onTick();
    expect(stubs.map(s => s.getSpec().epochNumber)).toEqual([EpochNumber(3)]);
  });

  it('onTick reads each covered epoch once per L2 slot however many epochs the proof window holds', async () => {
    // A long proof-submission window keeps many covered epochs in the store, each with our full-epoch proof on L1.
    // Epochs 3 to 22 hold one checkpoint each. The clock is at slot 46, just after epoch 22 ends and before epoch 3's
    // deadline at slot 48 (the start of epoch 3 + proofSubmissionEpochs + 1 = 24).
    const epochs = 20;
    l2BlockSource.getL1Constants.mockResolvedValue({ ...l1Constants, proofSubmissionEpochs: epochs });
    dateProvider.advanceTime(46 * l1Constants.slotDuration);
    setStore(times(epochs, i => proverForCheckpoint(i + 1, 6 + 2 * i)));
    l2BlockSource.isEpochComplete.mockResolvedValue(true);
    mockNextUnprovenSlot(epochs, undefined);
    rollupContract.getHasSubmittedFullEpochProof.mockResolvedValue(true);

    await manager.onTick();
    await manager.onTick();

    expect(rollupContract.getHasSubmittedFullEpochProof).toHaveBeenCalledTimes(epochs);
    expect(stubs).toHaveLength(0);
  });

  it('onTick opens an epoch at once when an L1 reorg rolls the proven tip back below it', async () => {
    // Epoch 3's only checkpoint is block 2. Our full-epoch proof is confirmed while the tip covers it, so the
    // epoch is skipped. A reorg then drops the proof that moved the tip: epoch 3 is the next unproven epoch again
    // and must open without waiting out the confirmed answer, which applies only while the tip covers the epoch.
    const provers = [proverForCheckpoint(2, 6)];
    setStore(provers);
    l2BlockSource.isEpochComplete.mockResolvedValue(true);
    l2BlockSource.getCheckpoints.mockResolvedValue([archiverCp(2, 6)]);
    rollupContract.getHasSubmittedFullEpochProof.mockResolvedValue(true);

    mockNextUnprovenSlot(2, undefined);
    await manager.onTick();
    expect(stubs).toHaveLength(0);

    mockNextUnprovenSlot(1, 6);
    await manager.onTick();
    expect(stubs.map(s => s.getSpec().epochNumber)).toEqual([EpochNumber(3)]);
  });

  it('onTick keeps retrying the same epoch while a transient blocker prevents opening', async () => {
    // The archiver is still indexing — getCheckpoints returns a checkpoint we don't yet
    // have in the store. openFullSessionIfReady should bail without creating a session,
    // and the next tick must try again rather than skip the epoch.
    mockNextUnprovenSlot(0, 6);
    l2BlockSource.isEpochComplete.mockResolvedValue(true);
    l2BlockSource.getCheckpoints.mockResolvedValue([archiverCp(1, 6)]);
    setStore([]); // store hasn't indexed it yet

    await manager.onTick();
    expect(stubs.length).toBe(0); // no session created
    await manager.onTick();
    expect(stubs.length).toBe(0); // still no session — the tick keeps trying

    // Archiver catches up; the next tick succeeds.
    setStore([proverForCheckpoint(1, 6)]);
    await manager.onTick();
    expect(stubs.length).toBe(1);
    expect(manager.getFullSession(EpochNumber(3))).toBe(stubs[0]);
  });

  // ---------------- session invalidation on prune ----------------

  it('cancels and recreates a session whose canonical content changed', async () => {
    const epoch = EpochNumber(3);
    // Two checkpoints at distinct slots within epoch 3's range [6, 7].
    const initial = [proverForCheckpoint(1, 6), proverForCheckpoint(2, 7)];
    await openCanonicalFullSession(epoch, initial);
    const original = stubs[0];

    // Now the store reports only the first prover.
    store.listInSlotRange.mockReturnValue([initial[0]]);
    await manager.onPrune([epoch]);

    expect(original.cancelled).toBe(true);
    expect(original.getState()).toBe('cancelled');
    expect(original.isTerminal()).toBe(true);
    expect(original.cancelReasons).toEqual(['canonical content changed']);
    expect(stubs.length).toBe(2);
    const recreated = stubs[1];
    expect(recreated.getCheckpoints()).toEqual([initial[0]]);
    expect(recreated.getSpec()).toEqual(original.getSpec()); // same slot range, fresh prover set
    expect(recreated.getState()).toBe('awaiting-checkpoints');
    expect(recreated.isTerminal()).toBe(false);
    expect(recreated.getId()).not.toBe(original.getId());
    expect(manager.getFullSession(epoch)).toBe(recreated);
  });

  it('replaces a session when one of its provers is pruned and re-added with the same id', async () => {
    const epoch = EpochNumber(3);
    const pruned = proverForCheckpoint(1, 6);
    await openCanonicalFullSession(epoch, [pruned]);
    const original = stubs[0];

    // The store removed the pruned prover and now holds a new prover for the identical checkpoint.
    pruned.isCancelled = () => true;
    const readded = proverForCheckpoint(1, 6);
    expect(readded.id).toBe(pruned.id);
    store.listInSlotRange.mockReturnValue([readded]);
    await manager.onCheckpointAdded(epoch);

    expect(original.cancelReasons).toEqual(['canonical content changed']);
    expect(stubs).toHaveLength(2);
    expect(stubs[1].getCheckpoints()[0]).toBe(readded);
    expect(manager.getFullSession(epoch)).toBe(stubs[1]);
  });

  it('drops a session and does not recreate when canonical content goes empty', async () => {
    const epoch = EpochNumber(3);
    await openCanonicalFullSession(epoch, [proverForCheckpoint(1, 6)]);
    const original = stubs[0];

    store.listInSlotRange.mockReturnValue([]);
    await manager.onPrune([epoch]);

    expect(original.cancelled).toBe(true);
    expect(original.getState()).toBe('cancelled');
    expect(original.cancelReasons).toEqual(['canonical content changed']);
    expect(manager.getFullSession(epoch)).toBeUndefined();
    expect(stubs.length).toBe(1);
  });

  it('reopens an epoch session after all its checkpoints are pruned and then re-added', async () => {
    // The race flagged in review: a reorg removes every checkpoint of an epoch, then new
    // ones arrive. Hitting the empty state first is benign — the session is dropped with
    // no error, and the re-add opens a fresh session for the same epoch.
    const epoch = EpochNumber(3);
    const prover = proverForCheckpoint(1, 6);
    await openCanonicalFullSession(epoch, [prover]);
    const original = stubs[0];

    // Reorg removes every checkpoint of the epoch → session dropped, not recreated.
    store.listInSlotRange.mockReturnValue([]);
    await manager.onPrune([epoch]);
    expect(original.cancelled).toBe(true);
    expect(original.getState()).toBe('cancelled');
    expect(manager.getFullSession(epoch)).toBeUndefined();

    // A new checkpoint for the same epoch arrives → a fresh session opens.
    await openCanonicalFullSession(epoch, [prover]);
    const recreated = manager.getFullSession(epoch);
    expect(recreated).toBeDefined();
    expect(recreated).not.toBe(original);
    expect(recreated!.getId()).not.toBe(original.getId());
    expect(recreated!.getCheckpoints()).toEqual([prover]);
    expect(recreated!.getState()).toBe('awaiting-checkpoints');
    expect(recreated!.isTerminal()).toBe(false);
    expect(stubs.length).toBe(2);
  });

  it('data-plane fault then identical-content re-add: opens over the fresh prover and completes', async () => {
    // A checkpoint prover faults mid-proof from a data-plane reorg — its blockProofs reject, so it is
    // marked failed and no session is built over it. A prune+re-add then replaces it with a FRESH prover
    // of identical content (same content-addressed id); the next open builds a session that completes.
    // Opening over the same content id is what lets the content-addressed broker reuse the already-
    // completed sub-proofs — see checkpoint-store.test.ts for the reuse itself.
    const epoch = EpochNumber(3);
    const failed = failedProverForCheckpoint(1, 6);
    l2BlockSource.isEpochComplete.mockResolvedValue(true);
    l2BlockSource.getCheckpoints.mockResolvedValue([archiverCp(1, 6)]);
    store.listInSlotRange.mockReturnValue([failed]);

    await manager.onCheckpointAdded(epoch);
    expect(stubs.length).toBe(0); // failed prover ⇒ no session

    // Re-add replaces the failed prover with a fresh, healthy prover of identical content id.
    const fresh = proverForCheckpoint(1, 6);
    expect(fresh.id).toBe(failed.id);
    store.listInSlotRange.mockReturnValue([fresh]);
    await manager.onCheckpointAdded(epoch);

    expect(stubs.length).toBe(1);
    const session = stubs[0];
    expect(manager.getFullSession(epoch)).toBe(session);
    expect(session.getCheckpoints().map(p => p.id)).toEqual([fresh.id]);
    expect(session.isTerminal()).toBe(false);

    session.terminate('completed');
    await flushSessionCompletion();
    expect(session.getState()).toBe('completed');
  });

  it('data-plane fault then different-content re-add: opens over the new prover and completes', async () => {
    // Same data-plane fault, but the reorg replaces the epoch's content: the re-added checkpoint has a
    // different content-addressed id (reflected on both the archiver and the store). The epoch opens
    // over the NEW prover (nothing to reuse) and completes.
    const epoch = EpochNumber(3);
    const failed = failedProverForCheckpoint(1, 6);
    l2BlockSource.isEpochComplete.mockResolvedValue(true);
    l2BlockSource.getCheckpoints.mockResolvedValue([archiverCp(1, 6)]);
    store.listInSlotRange.mockReturnValue([failed]);

    await manager.onCheckpointAdded(epoch);
    expect(stubs.length).toBe(0);

    const fresh = proverForCheckpoint(2, 7);
    expect(fresh.id).not.toBe(failed.id);
    l2BlockSource.getCheckpoints.mockResolvedValue([archiverCp(2, 7)]);
    store.listInSlotRange.mockReturnValue([fresh]);
    await manager.onCheckpointAdded(epoch);

    expect(stubs.length).toBe(1);
    const session = stubs[0];
    expect(manager.getFullSession(epoch)).toBe(session);
    expect(session.getCheckpoints().map(p => p.id)).toEqual([fresh.id]);
    expect(session.isTerminal()).toBe(false);

    session.terminate('completed');
    await flushSessionCompletion();
    expect(session.getState()).toBe('completed');
  });

  it('drops a retained completed session once its canonical checkpoints are removed', async () => {
    const epoch = EpochNumber(3);
    await openCanonicalFullSession(epoch, [proverForCheckpoint(1, 6)]);
    const original = stubs[0];
    original.terminate('completed');
    store.listInSlotRange.mockReturnValue([proverForCheckpoint(1, 6)]);
    await manager.onTick();
    expect(manager.getFullSession(epoch)?.getState()).toBe('completed');

    store.listInSlotRange.mockReturnValue([]);
    await manager.onTick();
    expect(manager.getFullSession(epoch)).toBeUndefined();
    expect(stubs.length).toBe(1); // no replacement constructed
    // Terminal-drop path is quiet: the manager does NOT call cancel on an already-terminal
    // session, because the cancel is redundant.
    expect(original.cancelReasons).toEqual([]);
    expect(original.cancelled).toBe(false); // cancel() was never invoked; state is 'completed'
    expect(original.getState()).toBe('completed');
  });

  // ---------------- partial-session cleanup ----------------

  it('cancels and recreates a partial session whose canonical content changed', async () => {
    const epoch = EpochNumber(7);
    const initial = [proverForCheckpoint(1, 14)];
    store.listForEpoch.mockResolvedValue(initial);
    store.listInSlotRange.mockReturnValue(initial);

    const stubPromise = awaitNextStub();
    const startPromise = manager.startProof(epoch);
    const original = await stubPromise;
    expect(original.getSpec().kind).toBe('partial');
    expect(original.getCheckpoints()).toEqual(initial);

    // The store now reports a different prover at the same slot.
    const swapped = [proverForCheckpoint(2, 14)];
    store.listInSlotRange.mockReturnValue(swapped);

    const recreatePromise = awaitNextStub();
    await manager.onTick();
    const recreated = await recreatePromise;

    expect(original.cancelled).toBe(true);
    expect(original.getState()).toBe('cancelled');
    expect(original.cancelReasons).toEqual(['canonical content changed']);
    expect(recreated.getSpec()).toEqual(original.getSpec());
    expect(recreated.getCheckpoints()).toEqual(swapped);
    expect(recreated.getState()).toBe('awaiting-checkpoints');
    expect(recreated.getId()).not.toBe(original.getId());
    expect(manager.getPartialSession(original.getSpec())).toBe(recreated);
    expect(stubs).toHaveLength(2);

    // startProof resolves with the scheduled job id as soon as the session is constructed.
    await startPromise;
  });

  it('drops a partial session and does not recreate when canonical content goes empty', async () => {
    const epoch = EpochNumber(7);
    const initial = [proverForCheckpoint(1, 14)];
    store.listForEpoch.mockResolvedValue(initial);
    store.listInSlotRange.mockReturnValue(initial);

    const stubPromise = awaitNextStub();
    const startPromise = manager.startProof(epoch);
    const original = await stubPromise;

    store.listInSlotRange.mockReturnValue([]);
    await manager.onTick();

    expect(original.cancelled).toBe(true);
    expect(original.getState()).toBe('cancelled');
    expect(original.cancelReasons).toEqual(['canonical content changed']);
    expect(manager.getPartialSession(original.getSpec())).toBeUndefined();
    expect(stubs).toHaveLength(1); // no replacement constructed
    await startPromise;
  });

  it('drops terminal partial sessions on the next reconcile', async () => {
    const epoch = EpochNumber(7);
    const canonical = [proverForCheckpoint(1, 14)];
    store.listForEpoch.mockResolvedValue(canonical);
    store.listInSlotRange.mockReturnValue(canonical);

    const stubPromise = awaitNextStub();
    const startPromise = manager.startProof(epoch);
    const partial = await stubPromise;

    partial.terminate('completed');
    await startPromise;
    expect(manager.getPartialSession(partial.getSpec())).toBe(partial); // still in map

    // Any subsequent reconcile drops the terminal entry without cancelling it.
    await manager.onTick();
    expect(manager.getPartialSession(partial.getSpec())).toBeUndefined();
    expect(partial.cancelReasons).toEqual([]);
    expect(partial.getState()).toBe('completed');
  });

  // ---------------- startProof ignores terminal sessions ----------------

  it('startProof ignores a terminal full session and constructs a fresh partial', async () => {
    // Existing full session that already terminated (e.g. it previously failed). startProof
    // must NOT dedupe against it — it should construct a fresh partial instead.
    const epoch = EpochNumber(7);
    const canonical = [proverForCheckpoint(1, 14)];
    await openCanonicalFullSession(epoch, canonical);
    const terminalFull = stubs[0];
    terminalFull.terminate('stopped');
    expect(terminalFull.isTerminal()).toBe(true);

    store.listForEpoch.mockResolvedValue(canonical);
    store.listInSlotRange.mockReturnValue(canonical);

    const stubPromise = awaitNextStub();
    const startPromise = manager.startProof(epoch);
    const partial = await stubPromise;

    expect(partial.getSpec().kind).toBe('partial');
    expect(partial.getSpec().epochNumber).toEqual(epoch);
    expect(partial).not.toBe(terminalFull);
    expect(manager.getPartialSession(partial.getSpec())).toBe(partial);

    partial.terminate('completed');
    await startPromise;
  });

  it('startProof ignores a terminal partial session and constructs a fresh one', async () => {
    const epoch = EpochNumber(7);
    const canonical = [proverForCheckpoint(1, 14)];
    store.listForEpoch.mockResolvedValue(canonical);
    store.listInSlotRange.mockReturnValue(canonical);

    // Open a partial, settle it terminally, then call startProof again.
    const firstPromise = awaitNextStub();
    const firstStart = manager.startProof(epoch);
    const firstPartial = await firstPromise;
    firstPartial.terminate('stopped');
    await firstStart;
    expect(firstPartial.isTerminal()).toBe(true);

    // Second startProof must construct a fresh partial.
    const secondPromise = awaitNextStub();
    const secondStart = manager.startProof(epoch);
    const secondPartial = await secondPromise;

    expect(secondPartial).not.toBe(firstPartial);
    expect(secondPartial.getId()).not.toBe(firstPartial.getId());
    expect(secondPartial.getSpec()).toEqual(firstPartial.getSpec());
    expect(secondPartial.getState()).toBe('awaiting-checkpoints');
    expect(stubs).toHaveLength(2);

    secondPartial.terminate('completed');
    await secondStart;
  });

  // ---------------- startProof ----------------

  it('startProof opens a partial session with fromSlot = firstSlotOfEpoch', async () => {
    const epoch = EpochNumber(7);
    // Epoch 7 covers slots [14, 15]. Single canonical prover at slot 14.
    const canonical = [proverForCheckpoint(1, 14)];
    store.listForEpoch.mockResolvedValue(canonical);
    store.listInSlotRange.mockReturnValue(canonical);

    // Arm the construction trigger before calling startProof — no need to sleep waiting
    // for reconcile to land.
    const stubPromise = awaitNextStub();
    const done = manager.startProof(epoch);
    const partial = await stubPromise;

    expect(stubs.length).toBe(1);
    expect(partial.getSpec()).toEqual({
      kind: 'partial',
      epochNumber: epoch,
      fromSlot: SlotNumber(14),
      toSlot: SlotNumber(14),
    });
    expect(partial.getCheckpoints()).toEqual(canonical);
    expect(partial.getState()).toBe('awaiting-checkpoints');
    expect(partial.isTerminal()).toBe(false);
    expect(manager.getPartialSession(partial.getSpec())).toBe(partial);

    // startProof returns the job id without awaiting completion; await the resolved id.
    await done;
    partial.terminate('completed');
  });

  it('startProof throws when the epoch has no canonical content', async () => {
    store.listForEpoch.mockResolvedValue([]);
    await expect(manager.startProof(EpochNumber(7))).rejects.toThrow(/No blocks found/);
  });

  it('startProof does not construct a partial session over a failed canonical prover', async () => {
    const epoch = EpochNumber(7);
    const failed = failedProverForCheckpoint(1, 14);
    store.listForEpoch.mockResolvedValue([failed]);
    store.listInSlotRange.mockReturnValue([failed]);

    await expect(manager.startProof(epoch)).rejects.toThrow(/Failed to schedule partial proof/);
    await expect(manager.startProof(epoch)).rejects.toThrow(/Failed to schedule partial proof/);

    expect(stubs).toHaveLength(0);
    expect(manager.getJobs()).toEqual([]);
    expect(sessionFailures).toEqual([]);
  });

  it('startProof refuses to re-prove an epoch the proven chain already encompasses', async () => {
    const epoch = EpochNumber(7);
    // proverForCheckpoint builds a checkpoint whose single block number equals the checkpoint
    // number (1 here). A proven tip at or beyond that block means the epoch is already proven.
    store.listForEpoch.mockResolvedValue([proverForCheckpoint(1, 14)]);
    l2BlockSource.getBlockNumber.mockResolvedValue(BlockNumber(1));

    await expect(manager.startProof(epoch)).rejects.toThrow(/already proven/i);
    expect(stubs).toHaveLength(0);
  });

  it('startProof returns the running partial session after a prune shortened its checkpoints', async () => {
    const epoch = EpochNumber(7);
    // Epoch 7 covers slots [14, 15], with one checkpoint in each.
    const first = proverForCheckpoint(1, 14);
    const second = proverForCheckpoint(2, 15);
    setStore([first, second]);
    store.listForEpoch.mockResolvedValue([first, second]);
    await manager.startProof(epoch);

    // A prune removes the second checkpoint. The session is replaced by one over the first checkpoint only,
    // which keeps the slot range it was requested with.
    setStore([first]);
    store.listForEpoch.mockResolvedValue([first]);
    await manager.onPrune([epoch]);
    expect(stubs).toHaveLength(2);
    const running = stubs[1];
    expect(running.getCheckpoints()).toEqual([first]);

    // The same request now computes a shorter slot range, but asks for the checkpoints already being proven.
    await expect(manager.startProof(epoch)).resolves.toBe(running.getId());
    expect(stubs).toHaveLength(2);
  });

  it('startProof throws when the session limit is reached', async () => {
    manager = new TestSessionManager(
      {
        checkpointStore: store,
        l2BlockSource,
        proverFactory: mock<SessionManagerDeps['proverFactory']>(),
        proverId: EthAddress.ZERO,
        proofStatus,
        publishingService,
        metrics,
        dateProvider,
        config: { maxPendingJobs: 1, tickIntervalMs: 60_000, finalizationDelayMs: undefined },
      },
      (spec, provers) => {
        const stub = new StubSession(spec, provers);
        stubs.push(stub);
        return stub;
      },
    );
    // Epoch 3 holds the only session slot; epoch 7 is then requested.
    const epoch3Provers = [proverForCheckpoint(1, 6)];
    const epoch7Provers = [proverForCheckpoint(2, 14)];
    setStore([...epoch3Provers, ...epoch7Provers]);
    store.listForEpoch.mockImplementation((epoch: EpochNumber) =>
      Promise.resolve(Number(epoch) === 3 ? epoch3Provers : epoch7Provers),
    );

    await manager.startProof(EpochNumber(3));
    await expect(manager.startProof(EpochNumber(7))).rejects.toThrow(/Maximum pending proving jobs/);

    expect(stubs).toHaveLength(1);
  });

  it('startProof dedupes against an existing full session with the same range', async () => {
    const epoch = EpochNumber(7);
    // Checkpoint at the epoch's last slot (15) so the partial range startProof derives ([14,15])
    // matches the full session's range — otherwise the dedup guard wouldn't fire.
    const provers = [proverForCheckpoint(1, 15)];
    await openCanonicalFullSession(epoch, provers);
    expect(stubs.length).toBe(1);
    const fullSession = stubs[0];

    store.listForEpoch.mockResolvedValue(provers);
    const doneId = await manager.startProof(epoch);
    fullSession.terminate('completed');

    // No new session opened; startProof returned the existing full session's id.
    expect(doneId).toBe(fullSession.getId());
    expect(stubs.length).toBe(1);
  });

  it('startProof dedupes against an existing partial session with the same spec', async () => {
    const epoch = EpochNumber(7);
    const canonical = [proverForCheckpoint(1, 14)];
    store.listForEpoch.mockResolvedValue(canonical);
    store.listInSlotRange.mockReturnValue(canonical);

    const firstId = await manager.startProof(epoch);
    expect(stubs).toHaveLength(1);
    const partial = stubs[0];
    expect(firstId).toBe(partial.getId());

    // A second startProof for the same spec returns the existing partial's id without
    // constructing a new session or cancelling the existing one.
    const secondId = await manager.startProof(epoch);
    expect(secondId).toBe(partial.getId());
    expect(stubs).toHaveLength(1); // no second stub ever constructed
    expect(partial.cancelReasons).toEqual([]); // dedup path never cancels the existing partial

    partial.terminate('completed');
  });

  it('startProof rejects non-integer or negative minCheckpoint values', async () => {
    const epoch = EpochNumber(7);
    await expect(manager.startProof(epoch, -1)).rejects.toThrow(InvalidMinCheckpointError);
    await expect(manager.startProof(epoch, 1.5)).rejects.toThrow(InvalidMinCheckpointError);
    await expect(manager.startProof(epoch, Number.NaN)).rejects.toThrow(InvalidMinCheckpointError);
    await expect(manager.startProof(epoch, Number.POSITIVE_INFINITY)).rejects.toThrow(InvalidMinCheckpointError);
    expect(stubs).toHaveLength(0);
  });

  it('startProof rejects with CheckpointNotRegisteredError until minCheckpoint is registered', async () => {
    const epoch = EpochNumber(7);
    // Epoch 7 covers slots [14, 15]. Only checkpoint 10 is registered so far; checkpoint 11 is still possible.
    const first = proverForCheckpoint(10, 14);
    store.listForEpoch.mockResolvedValue([first]);
    store.listInSlotRange.mockReturnValue([first]);

    await expect(manager.startProof(epoch, 11)).rejects.toThrow(CheckpointNotRegisteredError);
    expect(stubs).toHaveLength(0);

    // Once checkpoint 11 is registered, startProof succeeds.
    const second = proverForCheckpoint(11, 15);
    store.listForEpoch.mockResolvedValue([first, second]);
    store.listInSlotRange.mockReturnValue([first, second]);

    const id = await manager.startProof(epoch, 11);
    expect(stubs).toHaveLength(1);
    expect(id).toBe(stubs[0].getId());
    stubs[0].terminate('completed');
  });

  it('startProof rejects with CheckpointNotRegisteredError on an empty epoch when minCheckpoint is reachable', async () => {
    const epoch = EpochNumber(7);
    // Epoch 7 ends at slot 15, so checkpoint 14 is reachable even before any checkpoint is stored.
    store.listForEpoch.mockResolvedValue([]);

    await expect(manager.startProof(epoch, 14)).rejects.toThrow(CheckpointNotRegisteredError);
    expect(stubs).toHaveLength(0);
  });

  it('startProof rejects impossible out-of-epoch minCheckpoint values instead of asking callers to retry', async () => {
    const epoch = EpochNumber(7);
    // Epoch 7 covers slots [14, 15] (epochDuration=2).
    // 1. Beyond epoch's last slot when store is empty.
    store.listForEpoch.mockResolvedValue([]);
    await expect(manager.startProof(epoch, 16)).rejects.toThrow(CheckpointOutOfEpochError);

    // 2. Beyond the maximum checkpoints that can fit in the epoch once a checkpoint is registered.
    const first = proverForCheckpoint(10, 14);
    store.listForEpoch.mockResolvedValue([first]);
    await expect(manager.startProof(epoch, 12)).rejects.toThrow(CheckpointOutOfEpochError);

    // 3. Epoch is complete in archiver without reaching minCheckpoint.
    l2BlockSource.isEpochComplete.mockResolvedValue(true);
    l2BlockSource.getCheckpoints.mockResolvedValue([archiverCp(10, 14)]);
    await expect(manager.startProof(epoch, 11)).rejects.toThrow(CheckpointOutOfEpochError);

    // 4. Epoch is complete and archiver HAS minCheckpoint, but checkpointStore has not caught up yet -> retryable.
    l2BlockSource.getCheckpoints.mockResolvedValue([archiverCp(10, 14), archiverCp(11, 15)]);
    await expect(manager.startProof(epoch, 11)).rejects.toThrow(CheckpointNotRegisteredError);

    // 5. Checkpoint is already known to belong to a later epoch (slot 16 is in epoch 8).
    l2BlockSource.isEpochComplete.mockResolvedValue(false);
    l2BlockSource.getCheckpoint.mockResolvedValue(archiverCp(11, 16));
    await expect(manager.startProof(epoch, 11)).rejects.toThrow(CheckpointOutOfEpochError);
    expect(stubs).toHaveLength(0);
  });

  it('startProof accepts minCheckpoint <= lastRegistered', async () => {
    const epoch = EpochNumber(7);
    const canonical = [proverForCheckpoint(10, 14), proverForCheckpoint(11, 15)];
    store.listForEpoch.mockResolvedValue(canonical);
    store.listInSlotRange.mockReturnValue(canonical);

    const id = await manager.startProof(epoch, 10);
    expect(id).toBe(stubs[0].getId());
    stubs[0].terminate('completed');
  });

  it('startProof includes an unconfirmed early checkpoint while full sessions only use confirmed checkpoints', async () => {
    const epoch = EpochNumber(7);
    const confirmedCp = proverForCheckpoint(1, 14, false, true);
    const earlyCp = proverForCheckpoint(2, 15, false, false);
    store.listForEpoch.mockResolvedValue([confirmedCp, earlyCp]);
    store.listInSlotRange.mockReturnValue([confirmedCp, earlyCp]);

    // Partial proof via startProof includes the unconfirmed early checkpoint.
    await manager.startProof(epoch);
    expect(stubs).toHaveLength(1);
    expect(stubs[0].getSpec()).toEqual({
      kind: 'partial',
      epochNumber: epoch,
      fromSlot: SlotNumber(14),
      toSlot: SlotNumber(15),
    });
    expect(stubs[0].getCheckpoints()).toEqual([confirmedCp, earlyCp]);
    stubs[0].terminate('completed');

    // Full session only sees the L1-confirmed checkpoint (not the unconfirmed one).
    l2BlockSource.isEpochComplete.mockResolvedValue(true);
    l2BlockSource.getCheckpoints.mockResolvedValue([archiverCp(1, 14)]);
    await manager.onCheckpointAdded(epoch);
    expect(stubs).toHaveLength(2);
    expect(stubs[1].getSpec().kind).toBe('full');
    expect(stubs[1].getCheckpoints()).toEqual([confirmedCp]);
    stubs[1].terminate('completed');
  });

  // ---------------- stop ----------------

  it('stop cancels every live session', async () => {
    // Persistent mocks: every reconcile that runs sees consistent content for each epoch,
    // so opening epoch 4 doesn't trigger a spurious 'canonical content changed' recreate
    // of the epoch 3 session.
    const epoch3Provers = [proverForCheckpoint(1, 6)];
    const epoch4Provers = [proverForCheckpoint(2, 8)];
    l2BlockSource.isEpochComplete.mockResolvedValue(true);
    l2BlockSource.getCheckpoints.mockImplementation(({ epoch }: { epoch: EpochNumber }) =>
      Promise.resolve(
        (Number(epoch) === 3 ? epoch3Provers : Number(epoch) === 4 ? epoch4Provers : []).map(p =>
          makePublishedCheckpoint(p.checkpoint),
        ),
      ),
    );
    store.listInSlotRange.mockImplementation((fromSlot: SlotNumber) => {
      if (Number(fromSlot) === 6) {
        return epoch3Provers;
      }
      if (Number(fromSlot) === 8) {
        return epoch4Provers;
      }
      return [];
    });

    await manager.onCheckpointAdded(EpochNumber(3));
    await manager.onCheckpointAdded(EpochNumber(4));
    expect(stubs).toHaveLength(2);

    await manager.stop();

    expect(stubs.every(s => s.cancelled)).toBe(true);
    expect(stubs.every(s => s.getState() === 'cancelled')).toBe(true);
    expect(stubs.every(s => s.isTerminal())).toBe(true);
    // stop() passes 'prover-node stopping' as the cancel reason — verify every session
    // saw it, so a future caller can grep logs for that string.
    expect(stubs.map(s => s.cancelReasons)).toEqual([['prover-node stopping'], ['prover-node stopping']]);
    // A clean shutdown must preserve the in-flight broker jobs so a restart reuses them.
    expect(stubs.map(s => s.cancelAbortJobs)).toEqual([[false], [false]]);
  });

  it('stop awaits sessions whose cancel is in flight', async () => {
    await openCanonicalFullSession(EpochNumber(3), [proverForCheckpoint(1, 6)]);
    const session = stubs[0];

    // Hold cancel until the test releases the gate. stop() must wait on the in-flight
    // cancel rather than returning early.
    const cancelGate = promiseWithResolvers<void>();
    session.cancelBlocker = cancelGate.promise;

    const stopPromise = manager.stop();
    // Trigger: cancelStarted fires the moment SessionManager.stop invokes session.cancel.
    await session.cancelStarted.promise;
    // Confirm stop is still pending and the cancel hasn't reached completion.
    expect(session.cancelled).toBe(false);
    expect(session.getState()).toBe('awaiting-checkpoints');

    // Release the gate; stop now returns.
    cancelGate.resolve();
    await stopPromise;
    expect(session.cancelled).toBe(true);
    expect(session.getState()).toBe('cancelled');
    expect(session.cancelReasons).toEqual(['prover-node stopping']);
  });

  it('rejects further reconcile scheduling once stop has drained the queue', async () => {
    await manager.stop();

    // After stop, reconcileQueue.cancel() has fired — any new enqueue attempt rejects.
    // We assert via onCheckpointAdded, the most common entry point for new reconciles.
    await expect(manager.onCheckpointAdded(EpochNumber(3))).rejects.toThrow(/enqueue/i);
    expect(stubs).toHaveLength(0);
    expect(manager.getFullSession(EpochNumber(3))).toBeUndefined();
  });

  // ---------------- job events ----------------

  it('reports what a session proves, and each change until it ends', async () => {
    const provers = [proverForCheckpoint(4, 6), proverForCheckpoint(5, 7)];
    await openCanonicalFullSession(EpochNumber(3), provers);
    const job = {
      uuid: stubs[0].getId(),
      epochNumber: EpochNumber(3),
      kind: 'full',
      fromCheckpoint: CheckpointNumber(4),
      toCheckpoint: CheckpointNumber(5),
      endArchiveRoot: provers[1].checkpoint.archive.root,
    };
    expect(manager.getJobs()).toEqual([{ ...job, status: 'awaiting-checkpoints' }]);

    stubs[0].terminate('publishing-proof');
    stubs[0].terminate('completed');
    expect(jobEvents).toEqual([
      { type: 'created', job: { ...job, status: 'awaiting-checkpoints' } },
      { type: 'updated', job: { ...job, status: 'publishing-proof' } },
      { type: 'ended', job: { ...job, status: 'completed' } },
    ]);
  });

  it('reports the end of a session before the one that replaces it, and says which it was', async () => {
    const provers = [proverForCheckpoint(4, 6), proverForCheckpoint(5, 7)];
    await openCanonicalFullSession(EpochNumber(3), provers);
    setStore([provers[0]]);
    await manager.onPrune([EpochNumber(3)]);

    const [old, replacement] = stubs.map(stub => stub.getId());
    expect(jobEvents.slice(1).map(({ type, job, replaces }) => [type, job.uuid, job.toCheckpoint, replaces])).toEqual([
      ['ended', old, 5, undefined],
      ['created', replacement, 4, old],
    ]);
  });

  it('reports the end of a session once, also if its final state changes', async () => {
    await openCanonicalFullSession(EpochNumber(3), [proverForCheckpoint(4, 6)]);
    stubs[0].terminate('cancelled');
    stubs[0].terminate('timed-out');
    expect(jobEvents.map(({ type, job }) => [type, job.status])).toEqual([
      ['created', 'awaiting-checkpoints'],
      ['ended', 'cancelled'],
    ]);
  });

  it('reports the end of every session that a stop cancels', async () => {
    await openCanonicalFullSession(EpochNumber(3), [proverForCheckpoint(4, 6)]);
    await manager.stop();
    expect(jobEvents.map(({ type }) => type)).toEqual(['created', 'ended']);
  });

  it('leaves the range out of a session whose checkpoints are not consecutive', async () => {
    await openCanonicalFullSession(EpochNumber(3), [proverForCheckpoint(4, 6), proverForCheckpoint(6, 7)]);
    expect(manager.getJobs()).toEqual([
      { uuid: stubs[0].getId(), status: 'awaiting-checkpoints', epochNumber: EpochNumber(3), kind: 'full' },
    ]);
  });

  // ---------------- helpers ----------------

  async function openCanonicalFullSession(epoch: EpochNumber, provers: CheckpointProver[]): Promise<void> {
    l2BlockSource.isEpochComplete.mockResolvedValueOnce(true);
    l2BlockSource.getCheckpoints.mockResolvedValueOnce(provers.map(p => makePublishedCheckpoint(p.checkpoint)));
    store.listInSlotRange.mockReturnValueOnce(provers);
    await manager.onCheckpointAdded(epoch);
  }

  /**
   * Arms a single-shot trigger that fires the moment the manager constructs the next stub
   * session. Returns a promise that resolves with that stub. Use this instead of sleeping
   * after an action that schedules a reconcile — the manager itself signals "session ready"
   * via the factory call.
   */
  /** Lets `runSession`'s post-`start()` continuation (failure upload, logging) run after a stub terminates. */
  function flushSessionCompletion(): Promise<void> {
    return new Promise<void>(resolve => setImmediate(resolve));
  }

  function awaitNextStub(): Promise<StubSession> {
    const { promise, resolve } = promiseWithResolvers<StubSession>();
    onConstruct = stub => {
      onConstruct = undefined;
      resolve(stub);
    };
    return promise;
  }

  /** Mocks the store's contents. `listInSlotRange` filters `list` by slot, as the real store does. */
  function setStore(provers: CheckpointProver[]) {
    store.list.mockReturnValue(provers);
    store.listInSlotRange.mockImplementation((fromSlot: SlotNumber, toSlot: SlotNumber) =>
      provers.filter(p => p.slotNumber >= fromSlot && p.slotNumber <= toSlot),
    );
  }

  /**
   * Mocks the chain tip that `EpochProofStatus.getNextUnprovenEpoch` reads: proven height = `provenBlock`, with the
   * first unproven block (`provenBlock + 1`) sitting at `firstUnprovenSlot` — or not yet mined
   * when `undefined`. With epochDuration=2, slot N lives in epoch ⌊N/2⌋: e.g. slot 6 → epoch 3.
   */
  function mockNextUnprovenSlot(provenBlock: number, firstUnprovenSlot: number | undefined) {
    l2BlockSource.getBlockNumber.mockResolvedValue(BlockNumber(provenBlock));
    l2BlockSource.getBlockData.mockImplementation(query => {
      if (!('number' in query) || Number(query.number) !== provenBlock + 1 || firstUnprovenSlot === undefined) {
        return Promise.resolve(undefined);
      }
      const globalVariables = GlobalVariables.empty({ slotNumber: SlotNumber(firstUnprovenSlot) });
      return Promise.resolve({
        header: BlockHeader.empty({ globalVariables }),
        archive: AppendOnlyTreeSnapshot.empty(),
        blockHash: BlockHash.random(),
        checkpointNumber: CheckpointNumber(1),
        indexWithinCheckpoint: IndexWithinCheckpoint(0),
      });
    });
  }
});

/**
 * Subclass that swaps `doConstructSession` for an injected factory so tests can hand
 * back stub sessions whose lifecycle they control.
 */
class TestSessionManager extends SessionManager {
  constructor(
    deps: Omit<SessionManagerDeps, 'bindings'>,
    private readonly factory: (spec: SessionSpec, provers: readonly CheckpointProver[]) => EpochSession,
  ) {
    super(deps);
  }

  protected override constructSession(spec: SessionSpec, provers: readonly CheckpointProver[]): EpochSession {
    return this.factory(spec, provers);
  }
}

/** An `EpochSession` that proves nothing: it stays live until the test terminates it or it is cancelled. */
class StubSession extends EpochSession {
  public cancelled = false;
  /** Reasons captured for every cancel(reason) call. Lets assertions verify "why" the cancel fired. */
  public readonly cancelReasons: string[] = [];
  /** abortJobs captured for every cancel() call. Lets assertions verify a clean shutdown preserves jobs. */
  public readonly cancelAbortJobs: boolean[] = [];
  /** Optional gate held by tests that want to drive a cancel mid-flight. */
  public cancelBlocker?: Promise<void>;
  /** Resolves the first time cancel() is invoked — tests use it to know when stop's cancel call lands. */
  public readonly cancelStarted = promiseWithResolvers<void>();

  private readonly done = promiseWithResolvers<EpochProvingJobState>();

  constructor(spec: SessionSpec, provers: readonly CheckpointProver[]) {
    super(spec, provers, {
      proverFactory: mock<EpochSessionDeps['proverFactory']>(),
      proverId: EthAddress.ZERO,
      publishingService: mock<EpochSessionDeps['publishingService']>(),
      l2BlockSource: mock<EpochSessionDeps['l2BlockSource']>(),
      metrics: mock<EpochSessionDeps['metrics']>(),
      dateProvider: new ManualDateProvider(),
      deadline: undefined,
      config: {},
    });
    this.state = 'awaiting-checkpoints';
  }

  public terminate(state: EpochProvingJobState): void {
    this.state = state;
    this.done.resolve(state);
  }

  public override async cancel(reason = 'cancelled', { abortJobs = true }: { abortJobs?: boolean } = {}) {
    this.cancelReasons.push(reason);
    this.cancelAbortJobs.push(abortJobs);
    this.cancelStarted.resolve();
    if (this.cancelBlocker) {
      await this.cancelBlocker;
    }
    this.cancelled = true;
    this.terminate('cancelled');
  }

  public override start(): Promise<EpochProvingJobState> {
    return this.done.promise;
  }

  public override whenDone(): Promise<EpochProvingJobState> {
    return this.done.promise;
  }
}

/**
 * Minimal checkpoint content carrying just enough for `CheckpointProver.idFor` (number, slot,
 * archive root). The archive root is derived from (number, slot) so identical (number, slot) pairs
 * produce identical content-addressed ids — letting archiver-side and store-side stubs match.
 */
function makeCheckpointContent(number: number, slot: number): Checkpoint {
  return new Checkpoint(
    new AppendOnlyTreeSnapshot(new Fr(number * 1_000_000 + slot), TreeLeafIndex(number)),
    CheckpointHeader.empty({ slotNumber: SlotNumber(slot) }),
    [mock<L2Block>({ number: BlockNumber(number) })],
    CheckpointNumber(number),
  );
}

/** Wraps `checkpoint` as the archiver serves it once published on L1. */
function makePublishedCheckpoint(checkpoint: Checkpoint): PublishedCheckpoint {
  const verbatimAttestations = CommitteeAttestationsAndSigners.packAttestations([]);
  return new PublishedCheckpoint(checkpoint, L1PublishedData.random(), [], verbatimAttestations);
}

function proverForCheckpoint(number: number, slot: number, failed = false, confirmed = true): CheckpointProver {
  const checkpoint = makeCheckpointContent(number, slot);
  return new StubCheckpointProver(
    {
      checkpoint,
      // The suite runs with epochDuration=2.
      epochNumber: EpochNumber(Math.floor(slot / 2)),
      confirmedOnL1: confirmed,
    },
    { isFailed: failed },
  );
}

/** A checkpoint prover whose block proofs have failed (a sub-tree/fork fault). Same content id as the healthy one. */
function failedProverForCheckpoint(number: number, slot: number): CheckpointProver {
  return proverForCheckpoint(number, slot, true);
}

/** Archiver-side PublishedCheckpoint stub whose content matches `proverForCheckpoint(number, slot)`. */
function archiverCp(number: number, slot: number): PublishedCheckpoint {
  return makePublishedCheckpoint(makeCheckpointContent(number, slot));
}

function proverWithSlot(slot: number): CheckpointProver {
  return proverForCheckpoint(1, slot);
}
