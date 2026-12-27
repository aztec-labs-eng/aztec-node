import type { BatchedBlob } from '@aztec-labs/blob-lib';
import type { ViemCommitteeAttestations } from '@aztec-labs/ethereum/contracts';
import { L1TxNotApprovedError } from '@aztec-labs/ethereum/l1-tx-utils';
import { NoAffordablePublisherError } from '@aztec-labs/ethereum/publisher-manager';
import { BlockNumber, type CheckpointNumber, type EpochNumber } from '@aztec-labs/foundation/branded-types';
import { type Logger, type LoggerBindings, createLogger } from '@aztec-labs/foundation/log';
import { promiseWithResolvers } from '@aztec-labs/foundation/promise';
import { SerialQueue } from '@aztec-labs/foundation/queue';
import { type DateProvider, executeTimeout } from '@aztec-labs/foundation/timer';
import type { L2BlockSource } from '@aztec-labs/stdlib/block';
import type { DiscretionaryProofRequest, ProofSubmissionCost } from '@aztec-labs/stdlib/interfaces/server';
import type { Proof } from '@aztec-labs/stdlib/proofs';
import type { CheckpointHeader, RootRollupPublicInputs } from '@aztec-labs/stdlib/rollup';

import type { ProverNodeJobMetrics } from './metrics.js';
import type { ProverNodePublisher, SubmitEpochProofResult } from './prover-node-publisher.js';
import type { ProverPublisherFactory, SparePublisher } from './prover-publisher-factory.js';

/** A single proof candidate offered to the publishing service by an `EpochSession`. */
export type PublishCandidate = {
  /** Stable id; matches the originating session so `withdraw` can target this entry. */
  id: string;
  epoch: EpochNumber;
  /**
   * Full vs partial. A `partial` candidate is an early-finish optimisation: if the chain's
   * proven tip catches up to or past its `endBlock` before it publishes, it's superseded —
   * publishing would be wasted L1 gas. A `full` candidate covers the entire epoch and is
   * useful to publish even after some other prover-node has already submitted (the rollup
   * contract records the submission per prover-id), so it is never auto-superseded by the
   * proven tip alone.
   */
  kind: 'full' | 'partial';
  /** First L2 block in the candidate's range. */
  startBlock: BlockNumber;
  /** Last L2 block in the candidate's range. */
  endBlock: BlockNumber;
  /**
   * Wall-clock time after which the candidate is no longer worth publishing — typically
   * the L1 proof-submission window deadline. If the candidate is still queued at this
   * time it resolves as `'expired'`. If it's already in flight, the publish runs to
   * completion (the L1 tx may still mine; the deadline only governs whether the service
   * will start a publish). `undefined` disables the per-candidate timer.
   */
  deadline: Date | undefined;
  /** Everything `ProverNodePublisher.submitEpochProof` needs. */
  fromCheckpoint: CheckpointNumber;
  toCheckpoint: CheckpointNumber;
  publicInputs: RootRollupPublicInputs;
  proof: Proof;
  batchedBlobInputs: BatchedBlob;
  attestations: ViemCommitteeAttestations;
  /** Committee-attested checkpoint headers for the range, supplying the L1-verified fee recipient/value. */
  headers: CheckpointHeader[];
  /**
   * Set only for a candidate that is not mandatory. It is sent only at a cost that this approves, from an account that
   * mandatory candidates can do without. A mandatory candidate never waits for it, nor is superseded by it.
   */
  discretionary?: Pick<DiscretionaryProofRequest, 'approveCost'>;
};

/**
 * Terminal outcome for a candidate. The promise from `submit()` resolves with one of these. `'already-submitted'`
 * means L1 already holds a proof of this length from this prover for the epoch, so nothing was sent. For a full
 * candidate, only a full-epoch registration counts: a proof registered while the epoch was still open is non-full,
 * so a full candidate is resent to replace it.
 */
export type PublishOutcome = 'published' | 'already-submitted' | 'superseded' | 'failed' | 'withdrawn' | 'expired';

/** Subset of `ProverPublisherFactory` the service uses — single async `create()` call. */
export type PublisherFactoryLike = {
  create(...args: Parameters<ProverPublisherFactory['create']>): Promise<PublisherLike>;
  tryCreateSpare(): Promise<(Pick<SparePublisher, 'release'> & { publisher: PublisherLike }) | undefined>;
};

/** Subset of `ProverNodePublisher` the service drives — one publish per fresh publisher. */
export type PublisherLike = Pick<ProverNodePublisher, 'submitEpochProof' | 'analyzeEpochProofSubmission'>;

/** Config for the publishing service. */
export type ProofPublishingServiceConfig = {
  /** When true, submitting a candidate runs `analyzeEpochProofSubmission` instead of publishing. */
  skipSubmitProof: boolean;
};

export type ProofPublishingServiceDeps = {
  publisherFactory: PublisherFactoryLike;
  l2BlockSource: Pick<L2BlockSource, 'getBlockNumber'>;
  dateProvider: DateProvider;
  config: ProofPublishingServiceConfig;
  metrics?: Pick<ProverNodeJobMetrics, 'recordProofSubmissionUnaffordable'>;
  bindings?: LoggerBindings;
};

/** Per-epoch bucket: live candidates, their pending-outcome resolvers, and expiry timers. */
type EpochBucket = {
  candidates: Map<string, PublishCandidate>;
  resolvers: Map<string, (outcome: PublishOutcome) => void>;
  expiryTimers: Map<string, NodeJS.Timeout>;
};

/**
 * Backoff after a transient `publisherFactory.create()` failure. The candidate stays
 * in the queue and the drain is re-scheduled after this delay; if the failure persists
 * the candidate's own `deadline` timer caps the total wait.
 */
const PUBLISHER_ACQUIRE_RETRY_DELAY_MS = 1_000;

/** Backoff when no publisher can afford the submission: a balance only changes with a new L1 block or a top-up. */
const PUBLISHER_UNAFFORDABLE_RETRY_DELAY_MS = 12_000;

/** Wait before trying a discretionary candidate again, since costs and accounts only change with new L1 blocks. */
const DISCRETIONARY_RETRY_DELAY_MS = 12_000;

/** Most time to wait for the approval of a cost. A signature waits for it, and the cost is of this moment. */
const APPROVAL_TIMEOUT_MS = 5_000;

/** A discretionary candidate that is being sent. */
type DiscretionaryRun = {
  candidate: PublishCandidate;
  /** What to resolve the candidate with once its transaction is given up, if nobody wants it any more. */
  abandonedAs?: 'withdrawn' | 'superseded';
};

/**
 * Central owner of L1 proof submission. Sessions offer their proofs here as
 * `PublishCandidate`s; the service serialises one publish at a time, picks the
 * longest candidate per epoch as the winner, and resolves the rest as
 * `'superseded'` without spending L1 gas.
 *
 * Construction-time invariants:
 * - Every publish runs against a freshly-created `ProverNodePublisher` from the factory.
 * - Only one mandatory publish is ever in flight (`SerialQueue` drain) — no defensive locks.
 * - Discretionary candidates are sent one at a time next to the drain, never within it, so that mandatory ones do not
 *   wait for their approval nor for their transactions. They start only while no mandatory candidate is ready, and
 *   give up their account if a mandatory one does not get any other.
 * - Once an L1 publish starts, it runs to completion. `withdraw` is a queue-only
 *   operation: it removes a candidate that has not yet started publishing. An in-flight
 *   candidate is left alone and its outcome (`'published'` / `'failed'`) is reported as
 *   usual — the originating session has already moved to a terminal state via `cancel()`
 *   and ignores the late outcome.
 *
 * Eligibility for publication is decided against the proven block number read inside
 * the drain (so the value is consistent with the publish that runs on the same drain
 * pass): a candidate is eligible when its predecessor block is proven and (for partial
 * candidates) the candidate's range extends past the proven tip. `onChainProven` is a
 * wake-up signal; it does not pass state into the drain.
 */
export class ProofPublishingService {
  private readonly log: Logger;
  private readonly epochs: Map<EpochNumber, EpochBucket> = new Map();
  /**
   * One drain task at a time. Submits, withdrawals, chain-proven advances, and prunes
   * all schedule a `drain` here, so the eligibility re-check and the L1 publish never
   * interleave.
   *
   * Protected so unit tests can `await drainQueue.syncPoint()` to wait for pending
   * drain work to settle deterministically (no sleeps).
   */
  protected readonly drainQueue = new SerialQueue();
  /** Tracks the candidate currently being published. Set while drain is awaiting the L1 publish. */
  private inFlight: { id: string } | undefined;
  /** Whether the drain is publishing, or getting an account for it. */
  private isPublishingMandatory = false;
  /** Whether a mandatory candidate that is ready did not get an account in the last drain. */
  private isMandatoryHeldBack = false;
  /** The discretionary candidate being sent, and the promise of its end. */
  private discretionaryRun: DiscretionaryRun | undefined;
  private discretionaryDone: Promise<void> = Promise.resolve();
  private discretionaryRetryTimer: NodeJS.Timeout | undefined;
  private stopped = false;
  /** Candidates for which the lack of an affordable publisher has already been logged. */
  private readonly unaffordableCandidates = new Set<string>();
  /** Pending drain retry after a failed publisher acquisition, so repeated failures never stack up retry timers. */
  private retryTimer: NodeJS.Timeout | undefined;

  constructor(private readonly deps: ProofPublishingServiceDeps) {
    this.log = createLogger('prover-node:proof-publishing-service', deps.bindings);
    this.drainQueue.start();
  }

  /**
   * Offers a proof candidate to the service. The returned promise resolves once the
   * service settles the candidate's fate: `'published'` if it wins and L1 accepts it,
   * `'already-submitted'` if this prover had already registered a proof of the same length
   * for the epoch, `'superseded'` if a longer candidate for the same epoch wins, `'failed'` if the
   * L1 submission errored, `'withdrawn'` if the originating session cancelled,
   * `'expired'` if the candidate's `deadline` elapsed before publishing started.
   */
  public submit(candidate: PublishCandidate): Promise<PublishOutcome> {
    if (this.stopped) {
      return Promise.resolve<PublishOutcome>('withdrawn');
    }
    const { promise, resolve } = promiseWithResolvers<PublishOutcome>();
    let bucket = this.epochs.get(candidate.epoch);
    if (!bucket) {
      bucket = { candidates: new Map(), resolvers: new Map(), expiryTimers: new Map() };
      this.epochs.set(candidate.epoch, bucket);
    }
    bucket.candidates.set(candidate.id, candidate);
    bucket.resolvers.set(candidate.id, resolve);
    this.scheduleExpiry(bucket, candidate);
    this.log.info(`Candidate proof ${candidate.id} submitted for publishing`, {
      candidateId: candidate.id,
      epoch: candidate.epoch,
      startBlock: candidate.startBlock,
      endBlock: candidate.endBlock,
      deadline: candidate.deadline?.toISOString(),
      isDiscretionary: !!candidate.discretionary,
    });
    this.scheduleDrain();
    return promise;
  }

  /**
   * Pulls a queued candidate from the bucket and resolves its promise as `'withdrawn'`.
   * If the candidate is already being published, the publish runs to completion and the
   * outcome reports whatever L1 returned — callers that cancelled mid-publish must rely
   * on their own terminal-state check to ignore the late outcome. A discretionary candidate
   * that is being published has its transaction cancelled instead. No-op if the candidate is unknown.
   */
  public withdraw(candidateId: string): void {
    if (this.discretionaryRun?.candidate.id === candidateId) {
      this.abandonDiscretionary('withdrawn');
      return;
    }
    if (this.inFlight?.id === candidateId) {
      this.log.debug(`Withdraw for in-flight candidate ${candidateId} ignored; publish will run to completion`, {
        candidateId,
      });
      return;
    }
    for (const bucket of this.epochs.values()) {
      if (bucket.candidates.has(candidateId)) {
        this.log.info(`Candidate ${candidateId} withdrawn`, { candidateId });
        this.resolveCandidate(bucket, candidateId, 'withdrawn');
        this.scheduleDrain();
        return;
      }
    }
  }

  /**
   * Signals that the L1 proven tip has advanced and the queue should be re-evaluated.
   * The drain reads the proven block number from `l2BlockSource` itself rather than
   * relying on the value passed here — that way the eligibility check uses a value read
   * inside the serial drain, not one captured by a concurrent caller of `onChainProven`.
   */
  public onChainProven(_provenBlock: BlockNumber): void {
    this.scheduleDrain();
  }

  /**
   * Stops accepting new submissions, waits for any in-flight publish to settle, and
   * resolves remaining queued candidates as `'withdrawn'`.
   */
  public async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    clearTimeout(this.discretionaryRetryTimer);
    await this.drainQueue.end();
    await this.discretionaryDone;
    // Anything still parked in a bucket never ran through drain — resolve it as withdrawn so
    // callers awaiting `submit()` aren't left hanging.
    for (const bucket of Array.from(this.epochs.values())) {
      for (const id of Array.from(bucket.candidates.keys())) {
        this.resolveCandidate(bucket, id, 'withdrawn');
      }
    }
    this.epochs.clear();
  }

  // ---------------- drain ----------------

  private scheduleDrain(): void {
    if (this.stopped) {
      return;
    }
    void this.drainQueue
      .put(() => this.drain())
      .catch(err => {
        this.log.error(`Drain task threw`, err);
      });
  }

  /** Schedules a drain after the delay, unless a retry is already pending. */
  private scheduleRetry(delayMs: number): void {
    if (this.stopped || this.retryTimer) {
      return;
    }
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      this.scheduleDrain();
    }, delayMs);
  }

  private async drain(): Promise<void> {
    if (this.stopped) {
      return;
    }
    // Read the proven block number afresh inside the serial drain so the eligibility
    // check is consistent with the publish that follows it on the same drain pass.
    const proven = await this.readProvenBlockNumber();

    // Process epochs in ascending order: the proven tip advances monotonically, so the lower
    // epoch is the natural next eligible candidate.
    const orderedEpochs = Array.from(this.epochs.keys()).sort((a, b) => Number(a) - Number(b));
    this.isMandatoryHeldBack = false;
    for (const epoch of orderedEpochs) {
      const bucket = this.epochs.get(epoch)!;
      const eligible = this.pickEpochWinner(bucket, proven);
      if (!eligible) {
        continue;
      }
      this.isPublishingMandatory = true;
      try {
        await this.publishWinner(epoch, eligible.winner, bucket);
      } finally {
        this.isPublishingMandatory = false;
      }
    }

    this.startDiscretionary(proven);

    // Drop empty buckets
    for (const [key, bucket] of Array.from(this.epochs.entries())) {
      if (bucket.candidates.size === 0) {
        this.epochs.delete(key);
      }
    }
  }

  /**
   * Picks the winning candidate for a given epoch. Partial candidates whose `endBlock` is
   * already proven on-chain resolve `'superseded'`.
   * Full candidates are never auto-superseded by the proven tip — multiple prover-nodes
   * legitimately submit redundant full epoch proofs (one per prover-id) and L1 records each.
   * Among the remaining candidates with their predecessor proven, the one with the highest
   * `endBlock` wins; the others resolve `'superseded'`. Discretionary candidates do not take part.
   */
  private pickEpochWinner(bucket: EpochBucket, proven: BlockNumber): { winner: PublishCandidate } | undefined {
    const now = this.deps.dateProvider.now();
    // Resolve any candidate whose deadline has already passed.
    for (const candidate of Array.from(bucket.candidates.values())) {
      if (candidate.deadline && candidate.deadline.getTime() <= now && !this.isBeingSentAsDiscretionary(candidate)) {
        this.resolveCandidate(bucket, candidate.id, 'expired');
      }
    }
    // Drop partial candidates the proven chain has already caught up to.
    for (const candidate of Array.from(bucket.candidates.values())) {
      if (candidate.kind === 'partial' && candidate.endBlock <= proven) {
        this.supersede(bucket, candidate);
      }
    }

    const remaining = Array.from(bucket.candidates.values()).filter(
      c => !c.discretionary && c.startBlock - 1 <= proven,
    );
    if (remaining.length === 0) {
      return undefined;
    }
    const winner = remaining.reduce((best, c) => (c.endBlock > best.endBlock ? c : best));
    // Every other same-epoch candidate is superseded by the winner.
    for (const candidate of remaining) {
      if (candidate.id !== winner.id) {
        this.resolveCandidate(bucket, candidate.id, 'superseded');
      }
    }
    return { winner };
  }

  // ---------------- discretionary candidates ----------------

  /** Starts sending a discretionary candidate, without waiting for it, unless there is something else to send. */
  private startDiscretionary(proven: BlockNumber): void {
    const isBusy = this.discretionaryRun || this.discretionaryRetryTimer || this.isMandatoryHeldBack;
    if (isBusy || this.stopped || this.deps.config.skipSubmitProof) {
      return;
    }
    const ready = Array.from(this.epochs.values())
      .flatMap(bucket => Array.from(bucket.candidates.values()))
      .filter(c => c.discretionary && c.startBlock - 1 <= proven)
      .sort((a, b) => a.epoch - b.epoch || b.endBlock - a.endBlock);
    if (ready.length > 0) {
      const run: DiscretionaryRun = { candidate: ready[0] };
      this.discretionaryRun = run;
      this.discretionaryDone = this.sendDiscretionary(run);
    }
  }

  /** Sends a discretionary candidate, and resolves it unless it has to be tried again. Never throws. */
  private async sendDiscretionary(run: DiscretionaryRun): Promise<void> {
    const { candidate } = run;
    const outcome = await this.trySendDiscretionary(run);
    this.discretionaryRun = undefined;
    const final = outcome ?? run.abandonedAs;
    const bucket = this.epochs.get(candidate.epoch);
    if (bucket && final) {
      this.resolveCandidate(bucket, candidate.id, final);
    }
    if (final || this.stopped) {
      this.scheduleDrain();
      return;
    }
    this.discretionaryRetryTimer = setTimeout(() => {
      this.discretionaryRetryTimer = undefined;
      this.scheduleDrain();
    }, DISCRETIONARY_RETRY_DELAY_MS);
  }

  /** Returns undefined if the candidate was not sent, or its transaction was given up. */
  private async trySendDiscretionary(run: DiscretionaryRun): Promise<SubmitEpochProofResult | undefined> {
    const { candidate } = run;
    const { approveCost } = candidate.discretionary!;
    const context = { candidateId: candidate.id, epoch: candidate.epoch, toCheckpoint: candidate.toCheckpoint };
    let spare: Awaited<ReturnType<PublisherFactoryLike['tryCreateSpare']>>;
    try {
      spare = await this.deps.publisherFactory.tryCreateSpare();
      if (!spare) {
        this.log.verbose(`No account is free for the discretionary proof ${candidate.id}`, context);
        return undefined;
      }
      // A mandatory candidate that started meanwhile may have been given the same account.
      if (this.isPublishingMandatory || run.abandonedAs) {
        return undefined;
      }
      this.log.info(`Publishing discretionary candidate ${candidate.id}`, context);
      return await spare.publisher.submitEpochProof({
        ...this.toSubmission(candidate),
        discretionary: {
          approveCost: cost => this.isCostApproved(run, approveCost, cost),
          isAbandoned: () => run.abandonedAs !== undefined,
        },
      });
    } catch (err) {
      if (err instanceof L1TxNotApprovedError) {
        this.log.info(`Not paying for the discretionary proof ${candidate.id}`, { ...context, wasSent: err.wasSent });
        return undefined;
      }
      this.log.error(`Error publishing discretionary candidate ${candidate.id}`, err, context);
      return 'failed';
    } finally {
      spare?.release();
    }
  }

  private async isCostApproved(
    run: DiscretionaryRun,
    approveCost: DiscretionaryProofRequest['approveCost'],
    cost: ProofSubmissionCost,
  ): Promise<boolean> {
    const isWanted = () => !this.stopped && run.abandonedAs === undefined;
    if (!isWanted()) {
      return false;
    }
    try {
      const isApproved = await executeTimeout(() => approveCost(cost), APPROVAL_TIMEOUT_MS, 'approval of a proof cost');
      return isApproved === true && isWanted();
    } catch (err) {
      this.log.warn(`Not signing a discretionary proof, since the check of its cost failed`, {
        candidateId: run.candidate.id,
        err,
      });
      return false;
    }
  }

  private abandonDiscretionary(as: 'withdrawn' | 'superseded'): void {
    if (this.discretionaryRun) {
      this.discretionaryRun.abandonedAs ??= as;
    }
  }

  private isBeingSentAsDiscretionary(candidate: PublishCandidate): boolean {
    return this.discretionaryRun?.candidate.id === candidate.id;
  }

  private supersede(bucket: EpochBucket, candidate: PublishCandidate): void {
    if (this.isBeingSentAsDiscretionary(candidate)) {
      this.abandonDiscretionary('superseded');
    } else {
      this.resolveCandidate(bucket, candidate.id, 'superseded');
    }
  }

  /** Makes a mandatory candidate wait for an account, and frees the one of a discretionary candidate. */
  private holdBackMandatory(retryDelayMs: number): void {
    this.isMandatoryHeldBack = true;
    if (this.discretionaryRun && !this.discretionaryRun.abandonedAs) {
      this.log.warn(`Giving up a discretionary proof, since a mandatory one has no account to send it from`, {
        candidateId: this.discretionaryRun.candidate.id,
      });
      this.abandonDiscretionary('withdrawn');
    }
    this.scheduleRetry(retryDelayMs);
  }

  private async publishWinner(epoch: EpochNumber, winner: PublishCandidate, bucket: EpochBucket): Promise<void> {
    let publisher: PublisherLike;
    try {
      publisher = await this.deps.publisherFactory.create({
        requireAffordableSubmission: !this.deps.config.skipSubmitProof,
      });
    } catch (err) {
      if (err instanceof NoAffordablePublisherError) {
        // The candidate may have expired or been withdrawn while the publisher was being acquired.
        if (!bucket.candidates.has(winner.id)) {
          return;
        }
        // Logged once per candidate: retrying every few seconds until a top-up or the deadline would spam errors.
        if (!this.unaffordableCandidates.has(winner.id)) {
          this.unaffordableCandidates.add(winner.id);
          this.deps.metrics?.recordProofSubmissionUnaffordable();
          this.log.error(
            `Holding back the proof for candidate ${winner.id}: no publisher can afford submitting it, ` +
              `${err.describeFunding()}; retrying`,
            err,
            {
              candidateId: winner.id,
              epoch: winner.epoch,
              retryDelayMs: PUBLISHER_UNAFFORDABLE_RETRY_DELAY_MS,
              ...err.toLogContext(),
            },
          );
        }
        this.holdBackMandatory(PUBLISHER_UNAFFORDABLE_RETRY_DELAY_MS);
        return;
      }
      // Treat this as transient: the publisher pool may be temporarily exhausted
      // (every signer busy, funding tx in flight, etc.). Leave the candidate queued and
      // schedule another drain after a short backoff. If the failure persists past the
      // candidate's deadline the expiry timer will resolve it as `'expired'`.
      this.log.warn(`Failed to acquire publisher for candidate ${winner.id}; retrying`, {
        candidateId: winner.id,
        epoch: winner.epoch,
        retryDelayMs: PUBLISHER_ACQUIRE_RETRY_DELAY_MS,
        err,
      });
      this.holdBackMandatory(PUBLISHER_ACQUIRE_RETRY_DELAY_MS);
      return;
    }

    // The candidate may have been withdrawn or have expired while the publisher was being acquired.
    if (!bucket.candidates.has(winner.id)) {
      return;
    }

    this.inFlight = { id: winner.id };
    this.log.info(`Publishing candidate ${winner.id}`, {
      candidateId: winner.id,
      epoch: winner.epoch,
      startBlock: winner.startBlock,
      endBlock: winner.endBlock,
      fromCheckpoint: winner.fromCheckpoint,
      toCheckpoint: winner.toCheckpoint,
    });

    const rival = this.discretionaryRun?.candidate;
    const hasTwin = rival?.epoch === winner.epoch && rival.endBlock === winner.endBlock;
    if (hasTwin) {
      this.abandonDiscretionary('superseded');
    }
    let outcome = await this.runPublish(winner, publisher);
    if (outcome === 'failed' && hasTwin) {
      // The rollup rejects the second proof of the same checkpoints, so this one reverts if the other one landed right
      // before. The publisher looks for that before it sends anything.
      this.log.warn(`Trying candidate ${winner.id} again, since a discretionary proof of the same was pending`, {
        candidateId: winner.id,
        epoch: winner.epoch,
      });
      outcome = await this.runPublish(winner, publisher);
    }
    this.inFlight = undefined;
    this.resolveCandidate(bucket, winner.id, outcome);
    if (outcome === 'published' || outcome === 'already-submitted') {
      // The archiver takes a moment to see the new proven tip.
      for (const candidate of Array.from(bucket.candidates.values())) {
        if (candidate.discretionary && candidate.endBlock <= winner.endBlock) {
          this.supersede(bucket, candidate);
        }
      }
    }

    if (bucket.candidates.size === 0) {
      this.epochs.delete(epoch);
    }
  }

  private toSubmission(candidate: PublishCandidate) {
    return {
      epochNumber: candidate.epoch,
      kind: candidate.kind,
      fromCheckpoint: candidate.fromCheckpoint,
      toCheckpoint: candidate.toCheckpoint,
      publicInputs: candidate.publicInputs,
      proof: candidate.proof,
      batchedBlobInputs: candidate.batchedBlobInputs,
      attestations: candidate.attestations,
      headers: candidate.headers,
      // Stop the L1 tx retrying past the candidate's submission-window deadline.
      deadline: candidate.deadline,
    };
  }

  private async runPublish(candidate: PublishCandidate, publisher: PublisherLike): Promise<PublishOutcome> {
    const submitArgs = this.toSubmission(candidate);

    if (this.deps.config.skipSubmitProof) {
      try {
        await publisher.analyzeEpochProofSubmission(submitArgs);
        return 'published';
      } catch (err) {
        this.log.warn(`Failed to analyze estimated L1 fees for candidate ${candidate.id}`, {
          err,
          candidateId: candidate.id,
          epoch: candidate.epoch,
        });
        // Analyze-mode failures are recorded but the session shouldn't enter `failed` —
        // the operator opted out of submission. Match the previous EpochSession behaviour.
        return 'published';
      }
    }

    try {
      return await publisher.submitEpochProof(submitArgs);
    } catch (err) {
      this.log.error(`Error publishing candidate ${candidate.id}`, err, {
        candidateId: candidate.id,
        epoch: candidate.epoch,
      });
      return 'failed';
    }
  }

  private resolveCandidate(bucket: EpochBucket, id: string, outcome: PublishOutcome): void {
    const resolve = bucket.resolvers.get(id);
    const timer = bucket.expiryTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      bucket.expiryTimers.delete(id);
    }
    bucket.candidates.delete(id);
    bucket.resolvers.delete(id);
    this.unaffordableCandidates.delete(id);
    if (resolve) {
      this.log.info(`Candidate ${id} resolved as ${outcome}`, { candidateId: id, outcome });
      resolve(outcome);
    }
  }

  /**
   * Arms a per-candidate expiry timer if the candidate carries a deadline. When the timer
   * fires, the candidate resolves as `'expired'` — unless it is already in flight, in
   * which case the publish runs to completion (the timer becomes a no-op). The timer is
   * cleared by `resolveCandidate` whenever the candidate settles for any other reason.
   */
  private scheduleExpiry(bucket: EpochBucket, candidate: PublishCandidate): void {
    if (!candidate.deadline) {
      return;
    }
    const delay = Math.max(candidate.deadline.getTime() - this.deps.dateProvider.now(), 0);
    const timer = setTimeout(() => this.handleExpiry(candidate.id), delay);
    bucket.expiryTimers.set(candidate.id, timer);
  }

  /**
   * Protected so unit tests can drive the deadline path without waiting on the real
   * `setTimeout` to fire. Production code calls this only via the per-candidate timer
   * armed in `scheduleExpiry`.
   */
  protected handleExpiry(candidateId: string): void {
    if (this.inFlight?.id === candidateId || this.discretionaryRun?.candidate.id === candidateId) {
      this.log.debug(`Expiry for in-flight candidate ${candidateId} ignored; publish will run to completion`, {
        candidateId,
      });
      return;
    }
    for (const bucket of this.epochs.values()) {
      if (bucket.candidates.has(candidateId)) {
        this.log.info(`Candidate ${candidateId} expired before publishing`, { candidateId });
        this.resolveCandidate(bucket, candidateId, 'expired');
        this.scheduleDrain();
        return;
      }
    }
  }

  private async readProvenBlockNumber(): Promise<BlockNumber> {
    const proven = await this.deps.l2BlockSource.getBlockNumber({ tag: 'proven' });
    return BlockNumber(proven ?? 0);
  }
}
