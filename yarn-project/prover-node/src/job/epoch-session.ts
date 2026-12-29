import {
  BlockNumber,
  type CheckpointNumber,
  type EpochNumber,
  type SlotNumber,
} from '@aztec-labs/foundation/branded-types';
import { pick } from '@aztec-labs/foundation/collection';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type Logger, type LoggerBindings, createLogger } from '@aztec-labs/foundation/log';
import { promiseWithResolvers } from '@aztec-labs/foundation/promise';
import { sleep } from '@aztec-labs/foundation/sleep';
import { type DateProvider, Timer } from '@aztec-labs/foundation/timer';
import type { EpochProverFactory } from '@aztec-labs/prover-client';
import { TopTreeCancelledError } from '@aztec-labs/prover-client/orchestrator';
import type { L2BlockSource } from '@aztec-labs/stdlib/block';
import type { Checkpoint } from '@aztec-labs/stdlib/checkpoint';
import {
  type DiscretionaryProofRequest,
  type EpochProvingJobState,
  EpochProvingJobTerminalState,
} from '@aztec-labs/stdlib/interfaces/server';
import { Attributes, type Traceable, type Tracer, trackSpan } from '@aztec-labs/telemetry-client';
import * as crypto from 'node:crypto';

import type { ProverNodeJobMetrics } from '../metrics.js';
import type { PendingProposal, PendingProposalWatcher } from '../pending-proposals/index.js';
import type { ProofPublishingService, PublishCandidate, PublishOutcome } from '../proof-publishing-service.js';
import { CheckpointProver } from './checkpoint-prover.js';
import { TopTreeJob, type TopTreeJobHooks, type TopTreeProof } from './top-tree-job.js';

export type { EpochProvingJobState };

/** Full vs partial — the only behavioural difference is at the L1 submission step. */
export type SessionKind = 'full' | 'partial';

/**
 * Identifies what a session proves: a contiguous slot range within an epoch. The
 * concrete prover set the session holds is the *implementation* of the spec — frozen
 * at construction time, derived from the canonical content for `[fromSlot, toSlot]`.
 *
 * Reconciliation in `SessionManager` is uniform across kinds: whenever the canonical
 * content for the slot range changes, the session is cancelled and replaced with a
 * fresh session that **preserves the slot range** but adopts the new checkpoints.
 *
 * Kind affects only the publishing decision (see `EpochSession`).
 */
export interface SessionSpec {
  kind: SessionKind;
  epochNumber: EpochNumber;
  fromSlot: SlotNumber;
  toSlot: SlotNumber;
}

/** Stable string key for use in maps. */
export function specKey(spec: SessionSpec): string {
  return `${spec.kind}:${spec.epochNumber}:${spec.fromSlot}-${spec.toSlot}`;
}

/** Hooks tests use to interpose around the top-tree prove without monkey-patching. */
export type EpochSessionHooks = {
  beforeTopTreeProve?: () => Promise<void> | void;
  afterTopTreeProve?: () => Promise<void> | void;
  topTreeProveOverride?: (defaultProve: () => Promise<TopTreeProof>) => Promise<TopTreeProof>;
};

export type EpochSessionOptions = {
  /**
   * If set, the session sleeps this many ms after `start()` (before the TopTreeJob is
   * constructed). Lets late-arriving events (e.g. a prune) be processed before
   * top-tree proving begins.
   */
  finalizationDelayMs?: number;
};

/** Dependencies an `EpochSession` needs at construction. */
export type EpochSessionDeps = {
  proverFactory: EpochProverFactory;
  proverId: EthAddress;
  publishingService: Pick<ProofPublishingService, 'submit' | 'withdraw'>;
  l2BlockSource: Pick<L2BlockSource, 'getCheckpoint'>;
  metrics: ProverNodeJobMetrics;
  dateProvider: DateProvider;
  /** Optional proving deadline. The session enters `timed-out` if exceeded. */
  deadline: Date | undefined;
  config: EpochSessionOptions;
  bindings?: LoggerBindings;
  hooks?: EpochSessionHooks;
  /** Set only for a session that is not mandatory. Its proof is sent only at a cost that this approves. */
  discretionary?: Pick<DiscretionaryProofRequest, 'approveCost' | 'onNotSent'>;
  /**
   * Looks for the pending proposal of a checkpoint. If set, a discretionary proof whose last checkpoint is not on L1 is
   * offered in the same block as it.
   */
  watchProposal?: WatchProposal;
};

/** Creates a watcher that has not started yet, and calls `onChange` each time that the proposal changes. */
export type WatchProposal = (
  checkpoint: Checkpoint,
  onChange: (proposal: PendingProposal | undefined) => void,
) => Pick<PendingProposalWatcher, 'start' | 'stop' | 'refresh'>;

/**
 * One attempt at proving and publishing a contiguous slot range. The `SessionSpec` and
 * the prover set are both frozen at construction time; the session does not adapt to
 * reorgs or extensions of canonical content. Instead, `SessionManager` owns the
 * reconciliation loop and replaces invalidated sessions wholesale (cancel + construct
 * a fresh session with the new prover set).
 *
 * Each session does three things in sequence:
 *
 *   1. Run a `TopTreeJob` over its frozen prover subset to produce the epoch proof.
 *   2. Hand the proof to the shared `ProofPublishingService` as a `PublishCandidate`.
 *   3. Translate the service's outcome into a terminal session state.
 *
 * Everything to do with submission — predecessor gating, same-epoch dedup, deadline
 * enforcement, and the L1 transaction itself — is the publishing service's concern.
 * The session is just the producer of one candidate and the observer of its outcome.
 *
 * Lifecycle (happy path):
 *
 *   initialized → awaiting-checkpoints → awaiting-root → publishing-proof → completed
 *
 * Terminal states map the publishing outcome: `published` → `completed`, `superseded` →
 * `superseded`, `expired` → `timed-out`, `withdrawn` → `cancelled`. A fault ends the attempt in one
 * of two terminal states depending on its cause: `stopped` if a checkpoint prover under it failed
 * (possibly a prune — the reconciler will rebuild over a fresh prover on re-add), or `failed` if the
 * session's own top-tree/submit work failed while every prover was healthy (a genuine, non-prune
 * failure the reconciler retains and uploads — see `hasFailed()`).
 * Additionally, the session-level deadline fires `cancel('deadline')` and transitions
 * to `timed-out` for the pre-submit window (top-tree proving) — the publishing service
 * handles the post-submit window via the candidate's `deadline`.
 *
 * `cancel()` is idempotent. It marks the session terminal, calls
 * `publishingService.withdraw(uuid)` to drop any queued candidate (an in-flight publish
 * runs to natural completion; the session has already settled), and tears down the
 * top-tree job if proving is still in progress.
 */
export class EpochSession implements Traceable {
  public readonly tracer: Tracer;
  private readonly uuid: string;
  private readonly log: Logger;
  private currentState: EpochProvingJobState = 'initialized';
  private stateListener: (() => void) | undefined;
  private isProofHeld = false;
  private deadlineTimeoutHandler: NodeJS.Timeout | undefined;

  private topTreeJob: TopTreeJob | undefined;
  /** Cancelled top-tree jobs whose teardown is still in flight. Awaited at session stop. */
  private readonly pendingTopTreeCleanups: TopTreeJob[] = [];

  private readonly completion = promiseWithResolvers<EpochProvingJobState>();
  private readonly cancelledSignal = promiseWithResolvers<void>();

  /** Stable reference; never mutated after construction. */
  private readonly checkpoints: readonly CheckpointProver[];

  constructor(
    private readonly spec: SessionSpec,
    checkpoints: readonly CheckpointProver[],
    private readonly deps: EpochSessionDeps,
  ) {
    if (checkpoints.length === 0) {
      throw new Error(`Cannot construct EpochSession for ${specKey(spec)}: empty checkpoint set`);
    }
    this.checkpoints = [...checkpoints];
    this.uuid = crypto.randomUUID();
    this.log = createLogger('prover-node:epoch-session', {
      ...deps.bindings,
      instanceId: `session-${spec.kind}-${spec.epochNumber}-${spec.fromSlot}-${spec.toSlot}`,
    });
    this.tracer = deps.metrics.tracer;
    this.scheduleDeadlineStop();
    this.log.info(`Created EpochSession ${this.uuid}`, {
      uuid: this.uuid,
      ...spec,
      checkpointCount: this.checkpoints.length,
      fromCheckpoint: this.checkpoints[0].checkpoint.number,
      toCheckpoint: this.checkpoints.at(-1)!.checkpoint.number,
      checkpointIds: this.checkpoints.map(c => c.id),
    });
  }

  protected get state(): EpochProvingJobState {
    return this.currentState;
  }

  /** Every change of the state goes through here, so that the listener does not miss any. */
  protected set state(state: EpochProvingJobState) {
    const hasChanged = state !== this.currentState;
    this.currentState = state;
    if (hasChanged) {
      this.stateListener?.();
    }
  }

  /** Sets what to call right after each change of the state, or of whether the proof is held, which must not throw. */
  public setStateListener(listener: () => void): void {
    this.stateListener = listener;
  }

  public getId(): string {
    return this.uuid;
  }

  public getSpec(): SessionSpec {
    return this.spec;
  }

  public getState(): EpochProvingJobState {
    return this.state;
  }

  public getEpochNumber(): EpochNumber {
    return this.spec.epochNumber;
  }

  public getKind(): SessionKind {
    return this.spec.kind;
  }

  /** Whether the session only goes on while it pays. See {@link DiscretionaryProofRequest}. */
  public isDiscretionary(): boolean {
    return this.deps.discretionary !== undefined;
  }

  /** Whether its proof is ready and will not be sent, unless an L1 reorg changes that. */
  public isHeld(): boolean {
    return this.isProofHeld && !this.isTerminal();
  }

  public getCheckpoints(): readonly CheckpointProver[] {
    return this.checkpoints;
  }

  /** Resolves when the session reaches a terminal state. */
  public whenDone(): Promise<EpochProvingJobState> {
    return this.completion.promise;
  }

  /** True if the session is in a terminal state. */
  public isTerminal(): boolean {
    return EpochProvingJobTerminalState.includes(this.state);
  }

  /**
   * True if the session ended in its own genuine failure — top-tree proving or L1 submission failed
   * while every checkpoint prover succeeded. Because healthy provers rule out a prune-induced fault,
   * this is a race-free "the epoch could not be proven" signal: the reconciler retains such a (full)
   * session rather than re-proving it, and uploads a post-mortem. A `stopped` session (a checkpoint
   * prover failed under it) is NOT a session failure in this sense.
   */
  public hasFailed(): boolean {
    return this.state === 'failed';
  }

  /** First block this session proves. */
  public getStartBlockNumber(): BlockNumber {
    return BlockNumber(this.checkpoints[0].checkpoint.blocks[0].number);
  }

  /** Last block this session proves. */
  public getEndBlockNumber(): BlockNumber {
    const lastCheckpoint = this.checkpoints[this.checkpoints.length - 1];
    return BlockNumber(lastCheckpoint.checkpoint.blocks[lastCheckpoint.checkpoint.blocks.length - 1].number);
  }

  /**
   * Kicks off proving + submission. Fires and forgets — callers should await `whenDone()`.
   * Returns a promise that resolves to the final state for callers that want to wait inline.
   */
  @trackSpan('EpochSession.start', function () {
    return { [Attributes.EPOCH_NUMBER]: this.spec.epochNumber };
  })
  public async start(): Promise<EpochProvingJobState> {
    try {
      await this.run();
    } catch (err) {
      this.log.error(`Error in EpochSession ${this.uuid}`, err, {
        uuid: this.uuid,
        ...this.spec,
      });
      // Distinguish the two ways an attempt can fault:
      //  - a checkpoint prover in the set has failed OR was cancelled (a sub-tree fault, a prune-induced
      //    fork fault, or a control-plane cancel that reached this catch before the reconcile marked the
      //    session 'cancelled'): end in the non-declaring terminal 'stopped'. This is not the session's own
      //    failure and may be a prune, so the reconciler does not upload it; a re-add installs a fresh prover.
      //  - no prover failed or was cancelled, yet top-tree proving or L1 submission failed: this is the
      //    session's own, genuine failure — and, because every prover is healthy and un-cancelled, it is
      //    definitively NOT a prune. End in terminal 'failed' so the reconciler retains it (no pointless
      //    re-prove) and uploads a race-free post-mortem.
      if (!this.isTerminal()) {
        this.state = this.checkpoints.some(c => c.isFailed() || c.isCancelled()) ? 'stopped' : 'failed';
      }
    } finally {
      clearTimeout(this.deadlineTimeoutHandler);
      await this.teardownTopTreeIfNeeded();
      this.completion.resolve(this.state);
    }
    return this.state;
  }

  /**
   * Cancels the session. Idempotent. Withdraws a candidate that is still queued in the publishing service. A
   * publish already under way finishes.
   */
  public async cancel(reason = 'cancelled', { abortJobs = true }: { abortJobs?: boolean } = {}): Promise<void> {
    if (this.isTerminal()) {
      return;
    }
    this.log.info(`Cancelling EpochSession ${this.uuid}: ${reason}`, {
      uuid: this.uuid,
      ...this.spec,
      previousState: this.state,
      reason,
    });
    this.state = 'cancelled';
    this.cancelledSignal.resolve();
    try {
      this.deps.publishingService.withdraw(this.uuid);
    } catch (err) {
      this.log.error(`Error withdrawing candidate from publishing service`, err);
    }
    if (this.topTreeJob && !this.topTreeJob.isCancelled()) {
      const job = this.topTreeJob;
      this.topTreeJob = undefined;
      // On a clean shutdown we leave the in-flight broker jobs alone so a restart can reuse them;
      // other cancellations (reorg, supersede, deadline) abort them since nobody else may need them. The jobs that
      // another session waits for go on.
      job.cancel(abortJobs);
      this.pendingTopTreeCleanups.push(job);
    }
    await this.teardownTopTreeIfNeeded();
    this.completion.resolve(this.state);
  }

  private async run(): Promise<void> {
    const timer = new Timer();

    if (this.deps.config.finalizationDelayMs && this.deps.config.finalizationDelayMs > 0) {
      this.log.warn(`Waiting ${this.deps.config.finalizationDelayMs}ms before starting top-tree proving`, {
        uuid: this.uuid,
        ...this.spec,
      });
      await sleep(this.deps.config.finalizationDelayMs);
      if (this.isTerminal()) {
        return;
      }
    }

    // Stage 1 — top-tree proving.
    const topTreeJob = new TopTreeJob(this.spec.epochNumber, this.checkpoints, {
      proverFactory: this.deps.proverFactory,
      metrics: this.deps.metrics,
      log: this.log,
      hooks: this.toTopTreeHooks(),
      useSpareCapacity: this.isDiscretionary(),
    });
    this.topTreeJob = topTreeJob;
    const { fromCheckpoint, toCheckpoint, count } = topTreeJob.getRange();

    this.state = 'awaiting-checkpoints';
    let proof: TopTreeProof;
    try {
      proof = await topTreeJob.start();
    } catch (err) {
      if (err instanceof TopTreeCancelledError) {
        // Session cancel kicked off the underlying teardown; nothing more to do here.
        this.log.info(`Top-tree cancelled for EpochSession ${this.uuid}`, { uuid: this.uuid, ...this.spec });
        return;
      }
      throw err;
    }
    this.topTreeJob = undefined;
    this.log.info(`Top-tree proof ready for EpochSession ${this.uuid}`, {
      uuid: this.uuid,
      ...this.spec,
      fromCheckpoint,
      toCheckpoint,
      durationMs: timer.ms(),
    });

    // Stage 2 — hand the proof to the publishing service and wait for its verdict.
    await this.submitProof(proof, fromCheckpoint, toCheckpoint, count, timer);
  }

  private async submitProof(
    proof: TopTreeProof,
    fromCheckpoint: CheckpointNumber,
    toCheckpoint: CheckpointNumber,
    checkpointCount: number,
    timer: Timer,
  ): Promise<void> {
    // Attestations come from the highest-numbered registered checkpoint — that's the one whose attestations
    // the L1 contract checks for the proven range. They go out as the tuple that was posted to L1, byte for
    // byte: the rollup checks the submission against the `attestationsHash` it stored at propose time, and
    // repacking the decoded attestations does not reproduce those bytes. They are re-read from the archiver, since an
    // L1 reorg may have republished the same checkpoint with different attestations after it was registered here.
    const lastCheckpoint = this.checkpoints[this.checkpoints.length - 1];
    const candidate = {
      epoch: this.spec.epochNumber,
      kind: this.spec.kind,
      startBlock: this.getStartBlockNumber(),
      endBlock: this.getEndBlockNumber(),
      deadline: this.deps.deadline,
      fromCheckpoint,
      toCheckpoint,
      publicInputs: proof.publicInputs,
      proof: proof.proof,
      batchedBlobInputs: proof.batchedBlobInputs,
      headers: this.checkpoints.map(c => c.checkpoint.header),
    };
    const finish = (outcome: PublishOutcome) =>
      this.finishWith(outcome, { fromCheckpoint, toCheckpoint, checkpointCount, timer });
    if (!lastCheckpoint.isConfirmed()) {
      this.log.info(
        `Top-tree proof ready for EpochSession ${this.uuid}; waiting for checkpoint ${toCheckpoint} to land on L1`,
        { uuid: this.uuid, ...this.spec, toCheckpoint },
      );
      const isOnL1 = Promise.race([lastCheckpoint.whenConfirmed(), this.cancelledSignal.promise]);
      const outcome = await this.offerWithProposal(candidate, lastCheckpoint.checkpoint, isOnL1);
      if (this.isTerminal()) {
        return;
      }
      if (outcome) {
        return finish(outcome);
      }
    }
    const published = await this.deps.l2BlockSource.getCheckpoint({ number: toCheckpoint });
    const attestations = published?.checkpoint.archive.root.equals(lastCheckpoint.checkpoint.archive.root)
      ? published.verbatimAttestations
      : lastCheckpoint.getVerbatimAttestations();
    if (!attestations) {
      throw new Error(`Checkpoint ${toCheckpoint} has no L1 attestations after confirmation`);
    }

    // cancel() may have run during the read above. It found no candidate to withdraw, so submitting now would
    // queue a proof that nothing withdraws afterwards.
    if (this.isTerminal()) {
      return;
    }
    this.state = 'publishing-proof';

    const outcome = await this.deps.publishingService.submit({
      ...candidate,
      id: this.uuid,
      attestations,
      ...(this.deps.discretionary && {
        discretionary: { ...this.deps.discretionary, onHeldChange: isHeld => this.setHeld(isHeld) },
      }),
    });

    if (this.isTerminal()) {
      // cancel() already set the terminal state — don't clobber it.
      return;
    }
    finish(outcome);
  }

  /**
   * Waits until L1 has the last checkpoint, and until then offers the proof in the block of its pending proposal, if there
   * is a watcher for it. Returns an outcome only if that worked. Otherwise the proof goes on as if nothing was offered.
   */
  private async offerWithProposal(
    candidate: Omit<PublishCandidate, 'id' | 'attestations'>,
    lastCheckpoint: Checkpoint,
    isOnL1: Promise<unknown>,
  ): Promise<PublishOutcome | undefined> {
    const { watchProposal, discretionary, publishingService } = this.deps;
    if (!watchProposal || !discretionary) {
      await isOnL1;
      return undefined;
    }
    const hasLanded = promiseWithResolvers<void>();
    let result: PublishOutcome | undefined;
    let offered: { id: string; done: Promise<void> } | undefined;
    const withdraw = () => offered && publishingService.withdraw(offered.id);
    const offer = async (id: string, proposal: PendingProposal) => {
      const outcome = await publishingService.submit({
        ...candidate,
        id,
        attestations: proposal.attestations,
        discretionary: pick(discretionary, 'approveCost', 'onNotSent'),
        pendingProposal: {
          proposal,
          isPending: async () => (await watcher.refresh())?.hash === proposal.hash,
        },
      });
      if (outcome === 'published' || outcome === 'already-submitted') {
        result = outcome;
        hasLanded.resolve();
      }
    };
    const watcher = watchProposal(lastCheckpoint, proposal => {
      const id = proposal && `${this.uuid}:${proposal.hash}`;
      // One that is not pending any more can have landed, with the proof behind it, so its offer is not withdrawn.
      if (id && id !== offered?.id) {
        withdraw();
        offered = { id, done: offer(id, proposal) };
      }
    });
    watcher.start();
    try {
      await Promise.race([isOnL1, hasLanded.promise]);
    } finally {
      await watcher.stop();
      withdraw();
    }
    await offered?.done;
    return result;
  }

  private finishWith(
    outcome: PublishOutcome,
    {
      fromCheckpoint,
      toCheckpoint,
      checkpointCount,
      timer,
    }: { fromCheckpoint: CheckpointNumber; toCheckpoint: CheckpointNumber; checkpointCount: number; timer: Timer },
  ): void {
    const epochSizeBlocks = this.checkpoints.reduce((acc, c) => acc + c.checkpoint.blocks.length, 0);
    const epochSizeTxs = this.checkpoints.reduce(
      (acc, c) => acc + c.checkpoint.blocks.reduce((bAcc, block) => bAcc + block.body.txEffects.length, 0),
      0,
    );
    switch (outcome) {
      case 'published':
        this.log.info(
          `Submitted proof for epoch ${this.spec.epochNumber} (checkpoints ${fromCheckpoint}..${toCheckpoint})`,
          { uuid: this.uuid, ...this.spec },
        );
        this.state = 'completed';
        this.deps.metrics.recordProvingJob(timer.ms(), checkpointCount, epochSizeBlocks, epochSizeTxs);
        return;
      case 'already-submitted':
        // L1 already holds our proof for this epoch (e.g. a re-prove after restart), so there is nothing to
        // retry or report as failed. Not recorded as a proving job since no new proof landed.
        this.log.info(
          `Proof for epoch ${this.spec.epochNumber} (checkpoints ${fromCheckpoint}..${toCheckpoint}) was already submitted`,
          { uuid: this.uuid, ...this.spec },
        );
        this.state = 'completed';
        return;
      case 'superseded':
        this.log.info(`EpochSession ${this.uuid} superseded by a longer candidate`, {
          uuid: this.uuid,
          ...this.spec,
        });
        this.state = 'superseded';
        return;
      case 'withdrawn':
        // cancel() ran but the terminal-state check above missed it. Defensive: treat as cancelled.
        this.state = 'cancelled';
        return;
      case 'expired':
        this.log.warn(`EpochSession ${this.uuid} expired before publishing`, { uuid: this.uuid, ...this.spec });
        this.state = 'timed-out';
        return;
      case 'failed':
        throw new Error('Failed to submit epoch proof to L1');
    }
  }

  private setHeld(isHeld: boolean): void {
    if (isHeld !== this.isProofHeld && !this.isTerminal()) {
      this.isProofHeld = isHeld;
      this.stateListener?.();
    }
  }

  private async teardownTopTreeIfNeeded(): Promise<void> {
    if (this.topTreeJob) {
      const job = this.topTreeJob;
      this.topTreeJob = undefined;
      job.cancel();
      this.pendingTopTreeCleanups.push(job);
    }
    if (this.pendingTopTreeCleanups.length > 0) {
      await Promise.allSettled(this.pendingTopTreeCleanups.map(j => j.whenDone()));
      this.pendingTopTreeCleanups.length = 0;
    }
  }

  private scheduleDeadlineStop(): void {
    const deadline = this.deps.deadline;
    if (!deadline) {
      return;
    }
    const timeout = Math.max(deadline.getTime() - this.deps.dateProvider.now(), 0);
    this.deadlineTimeoutHandler = setTimeout(() => {
      void this.handleDeadline();
    }, timeout);
  }

  /**
   * Returns a promise that resolves once cancellation has propagated and the state has
   * been flipped from 'cancelled' to 'timed-out'. Protected so unit tests can drive the
   * deadline path without waiting on the real `setTimeout` to fire.
   */
  protected async handleDeadline(): Promise<void> {
    if (this.isTerminal()) {
      return;
    }
    this.log.warn(`EpochSession ${this.uuid} hit deadline`, { uuid: this.uuid, ...this.spec });
    await this.cancel('deadline');
    // After cancel, override state if it was the canonical timeout case so observers see 'timed-out'.
    if (this.state === 'cancelled') {
      this.state = 'timed-out';
    }
  }

  private toTopTreeHooks(): TopTreeJobHooks {
    const hooks = this.deps.hooks;
    return {
      // `beforeProve` fires once the top-tree job has built its blob challenges and is about to prove. The
      // block-level proofs of some checkpoints may still be pending then: the top tree takes them as they
      // arrive. Don't clobber a terminal state set concurrently by cancel().
      beforeProve: async () => {
        if (!this.isTerminal()) {
          this.state = 'awaiting-root';
        }
        await hooks?.beforeTopTreeProve?.();
      },
      afterProve: hooks?.afterTopTreeProve,
      proveOverride: hooks?.topTreeProveOverride,
    };
  }
}
