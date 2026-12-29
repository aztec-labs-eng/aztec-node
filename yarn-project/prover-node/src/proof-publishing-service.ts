import type { BatchedBlob } from '@aztec-labs/blob-lib';
import type { ViemCommitteeAttestations } from '@aztec-labs/ethereum/contracts';
import { L1TxNotApprovedError } from '@aztec-labs/ethereum/l1-tx-utils';
import { NoAffordablePublisherError } from '@aztec-labs/ethereum/publisher-manager';
import { describeErrorWithoutUrls } from '@aztec-labs/ethereum/utils';
import { BlockNumber, type CheckpointNumber, type EpochNumber } from '@aztec-labs/foundation/branded-types';
import { compactArray, maxBy } from '@aztec-labs/foundation/collection';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type Logger, type LoggerBindings, createLogger } from '@aztec-labs/foundation/log';
import { promiseWithResolvers } from '@aztec-labs/foundation/promise';
import { SerialQueue } from '@aztec-labs/foundation/queue';
import { type DateProvider, executeTimeout } from '@aztec-labs/foundation/timer';
import type { L2BlockSource } from '@aztec-labs/stdlib/block';
import type {
  DiscretionaryProofRequest,
  ProofCostApproval,
  ProofSubmissionCost,
} from '@aztec-labs/stdlib/interfaces/server';
import type { Proof } from '@aztec-labs/stdlib/proofs';
import type { CheckpointHeader, RootRollupPublicInputs } from '@aztec-labs/stdlib/rollup';

import type { DiscretionaryFallback } from './config.js';
import type { ProverNodeJobMetrics } from './metrics.js';
import type { PendingProposalSource } from './pending-proposals/index.js';
import type { PrivateProofAttempt } from './private-attempts/attempt.js';
import { MIN_ORDINARY_TIME_MS, type PrivateProofAttempts } from './private-attempts/private-proof-attempts.js';
import type { EpochProofSubmission, ProverNodePublisher, SubmitEpochProofResult } from './prover-node-publisher.js';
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
  discretionary?: Pick<DiscretionaryProofRequest, 'approveCost' | 'onNotSent'> & {
    /** Called when the candidate is not going to be sent any more, and when an L1 reorg changes that. */
    onHeldChange?: (isHeld: boolean) => void;
  };
  /**
   * Set for a discretionary candidate whose last checkpoint is not on L1. It is only offered once, privately, in the
   * block of this proposal. Once L1 has the checkpoint, it has to be replaced with a candidate without this.
   */
  pendingProposal?: PendingProposalSource;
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
  tryCreateSpare(
    ...args: Parameters<ProverPublisherFactory['tryCreateSpare']>
  ): Promise<SparePublisherLike | undefined>;
  tryCreateForPrivateAttempt(): Promise<SparePublisherLike | undefined>;
};

type SparePublisherLike = Pick<SparePublisher, 'release'> & { publisher: PublisherLike };

/** Subset of `ProverNodePublisher` the service drives — one publish per fresh publisher. */
export type PublisherLike = Pick<
  ProverNodePublisher,
  'submitEpochProof' | 'analyzeEpochProofSubmission' | 'prepareEpochProof' | 'finishPreparedEpochProof' | 'l1TxUtils'
>;

/** Subset of `PrivateProofAttempts` the service uses. */
export type PrivateAttemptsLike = Pick<
  PrivateProofAttempts,
  | 'canAttempt'
  | 'attempt'
  | 'getPending'
  | 'getFallback'
  | 'findReplaceable'
  | 'offersAlone'
  | 'wasProofLost'
  | 'findOffered'
  | 'onChange'
>;

/** Config for the publishing service. */
export type ProofPublishingServiceConfig = {
  /** When true, submitting a candidate runs `analyzeEpochProofSubmission` instead of publishing. */
  skipSubmitProof: boolean;
  /**
   * What to do with a discretionary proof after a private miss. Defaults to `hold`, which never sends it again. Each
   * attempt keeps the one that it was made with.
   */
  discretionaryFallback?: DiscretionaryFallback;
};

export type ProofPublishingServiceDeps = {
  publisherFactory: PublisherFactoryLike;
  l2BlockSource: Pick<L2BlockSource, 'getBlockNumber'>;
  dateProvider: DateProvider;
  config: ProofPublishingServiceConfig;
  metrics?: Pick<ProverNodeJobMetrics, 'recordProofSubmissionUnaffordable'>;
  /** Offers a proof with an exit to a private endpoint before it is sent. Unset if that is off. */
  privateAttempts?: PrivateAttemptsLike;
  /** Returns the last checkpoint that L1 has proven. Only used after a private attempt. */
  getProvenCheckpoint?: () => Promise<CheckpointNumber>;
  /** Returns whether L1 has a proof of the prover that makes this one useless. Only used after a private attempt. */
  isAlreadySubmitted?: (submission: EpochProofSubmission) => Promise<boolean>;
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

type InFlightCandidate = {
  id: string;
  /** Whether its session gave it up meanwhile. Only matters if it ends up not being on L1. */
  isWithdrawn?: boolean;
};

/** A mandatory candidate that waits for its private attempt. */
type MandatoryAttempt = {
  candidate: PublishCandidate;
  /** Last block that L1 had proven, as far as the service was told. */
  proven: BlockNumber;
  /** Ends the wait. */
  controller: AbortController;
};

/** A mandatory candidate that L1 has a proof for, after a private attempt that could have changed how it went. */
type LandedCandidate = {
  candidate: PublishCandidate;
  attemptId: string;
  /** Whether a reorg took the proof back, and it cannot be sent again yet. */
  isLost: boolean;
};

/** A discretionary candidate that is being sent. */
type DiscretionaryRun = {
  candidate: PublishCandidate;
  /** What to resolve the candidate with once its transaction is given up, if nobody wants it any more. */
  abandonedAs?: 'withdrawn' | 'superseded';
  /** Whether it had no account to be sent from, so that no other candidate has one either. */
  lacksAccount?: boolean;
  /** Aborted together with that, or when the service stops. */
  controller: AbortController;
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
 * - A mandatory candidate only waits for a private attempt while no other one can go.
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
  private inFlight: InFlightCandidate | undefined;
  /** The private attempt that the drain waits for. */
  private mandatoryAttempt: MandatoryAttempt | undefined;
  /** How many times L1 proved more, to notice it during a read of the proven block. */
  private provenChanges = 0;
  /** Mandatory candidates that are on L1 after a private attempt, by their ID, in case L1 reorgs take them back. */
  private readonly landed = new Map<string, LandedCandidate>();
  /**
   * Mandatory candidates that could fail only because of another transaction with the same proof or the same nonce, so
   * that they can be tried again. Has the ID of the private attempt that it can be of, if any. What becomes of that
   * transaction does not matter, since each new one of the candidate can fail too.
   */
  private readonly retriable = new Map<string, string | undefined>();
  /**
   * Publishers of mandatory candidates whose transactions timed out and can still be mined, by the ID of each one. They
   * stay after the candidate is resolved, since the account may not be used until its transaction is settled.
   */
  private readonly unsettled = new Map<string, PublisherLike>();
  /** Whether the drain is publishing, or getting an account for it. */
  private isPublishingMandatory = false;
  /** Whether a mandatory candidate that is ready did not get an account in the last drain. */
  private isMandatoryHeldBack = false;
  /** The discretionary candidate being sent, and the promise of its end. */
  private discretionaryRun: DiscretionaryRun | undefined;
  private discretionaryDone: Promise<void> = Promise.resolve();
  /** Pending retry of all the discretionary candidates, after one that had no account. */
  private discretionaryRetryTimer: NodeJS.Timeout | undefined;
  /** Pending retries of the discretionary candidates that were not sent for another reason, by their ID. */
  private readonly refusedDiscretionary = new Map<string, NodeJS.Timeout>();
  private stopped = false;
  /** Candidates for which the lack of an affordable publisher has already been logged. */
  private readonly unaffordableCandidates = new Set<string>();
  /** Pending drain retry after a failed publisher acquisition, so repeated failures never stack up retry timers. */
  private retryTimer: NodeJS.Timeout | undefined;

  constructor(private readonly deps: ProofPublishingServiceDeps) {
    this.log = createLogger('prover-node:proof-publishing-service', deps.bindings);
    this.drainQueue.start();
    deps.privateAttempts?.onChange(() => this.scheduleDrain());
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
    this.endAttemptIfAnotherCanGo();
    this.scheduleDrain();
    return promise;
  }

  /**
   * Pulls a queued candidate from the bucket and resolves its promise as `'withdrawn'`.
   * If the candidate is already being published, the publish runs to completion and the
   * outcome reports whatever L1 returned — callers that cancelled mid-publish must rely
   * on their own terminal-state check to ignore the late outcome. A discretionary candidate
   * that is being published has its transaction cancelled instead, and one whose private attempt has not
   * offered it yet is not sent. No-op if the candidate is unknown.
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
      this.inFlight.isWithdrawn = true;
      this.endAttemptIfAnotherCanGo();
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
   * The value is only used to end the wait of a private attempt, after which the drain reads it again.
   */
  public onChainProven(provenBlock: BlockNumber): void {
    this.provenChanges++;
    if (this.mandatoryAttempt) {
      this.mandatoryAttempt.proven = provenBlock;
      this.endAttemptIfAnotherCanGo();
    }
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
    this.refusedDiscretionary.forEach(timer => clearTimeout(timer));
    this.mandatoryAttempt?.controller.abort();
    this.discretionaryRun?.controller.abort();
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
    await this.requeueTakenBack(await this.readProvenBlockNumber());
    const proven = await this.publishMandatory();
    this.reportHeld();
    this.startDiscretionary(proven);

    // Drop empty buckets
    for (const [key, bucket] of Array.from(this.epochs.entries())) {
      if (bucket.candidates.size === 0) {
        this.epochs.delete(key);
      }
    }
  }

  /**
   * Publishes the mandatory candidates that can go, one after the other. Each time it chooses again among all of them,
   * since others can arrive, and L1 can prove what they need, in the time that one takes. Returns the proven block
   * number.
   */
  private async publishMandatory(): Promise<BlockNumber> {
    const heldBack = new Set<string>();
    const offered = new Set<string>();
    this.isMandatoryHeldBack = false;
    await this.settleTimedOut();
    for (;;) {
      // Read again for each choice, so that it is consistent with the publish that follows it.
      const proven = await this.readLatestProvenBlockNumber();
      const ready = this.stopped ? [] : this.getReadyWinners(proven).filter(({ id }) => !heldBack.has(id));
      if (ready.length === 0) {
        return proven;
      }
      const winner = ready[0];
      if (this.unsettled.has(winner.id) && !this.isLastChance(winner)) {
        heldBack.add(winner.id);
        this.scheduleRetry(PUBLISHER_ACQUIRE_RETRY_DELAY_MS);
        continue;
      }
      const bucket = this.epochs.get(winner.epoch)!;
      this.supersedeRivals(bucket, winner, proven);
      const abandoned = this.getAbandonedAttempts(proven);
      // An ordinary transaction is what frees the account of an abandoned attempt.
      const canWait = ready.length === 1 && heldBack.size === 0 && abandoned.length === 0 && !offered.has(winner.id);
      this.isPublishingMandatory = true;
      try {
        if (canWait && this.deps.privateAttempts && !this.deps.config.skipSubmitProof) {
          offered.add(winner.id);
          await this.tryPrivately(this.deps.privateAttempts, winner, bucket, proven);
        } else {
          const abandonedAccounts = abandoned.map(({ sender }) => sender);
          await this.publishWinner(winner.epoch, winner, bucket, abandonedAccounts);
          if (bucket.candidates.has(winner.id)) {
            heldBack.add(winner.id);
          }
        }
      } finally {
        this.isPublishingMandatory = false;
      }
    }
  }

  /**
   * Returns the candidate that would go now for each epoch that has one, the most urgent one first. One that needs the
   * proof of an earlier epoch is not among them until L1 has it. Also resolves the candidates that cannot go any more.
   */
  private getReadyWinners(proven: BlockNumber): PublishCandidate[] {
    const winners = Array.from(this.epochs.values()).map(bucket => {
      this.dropUseless(bucket, proven);
      const ready = Array.from(bucket.candidates.values()).filter(candidate => this.canGo(candidate, proven));
      return maxBy(ready, ({ endBlock }) => endBlock);
    });
    const getDeadlineMs = ({ deadline }: PublishCandidate) => deadline?.getTime() ?? Number.MAX_SAFE_INTEGER;
    return compactArray(winners).sort((a, b) => getDeadlineMs(a) - getDeadlineMs(b) || a.epoch - b.epoch);
  }

  /** Returns whether a candidate is mandatory, L1 has what it needs, and there is still a use and time for it. */
  private canGo(candidate: PublishCandidate, proven: BlockNumber): boolean {
    return (
      !candidate.discretionary &&
      candidate.startBlock - 1 <= proven &&
      !this.isExpired(candidate) &&
      !isOvertaken(candidate, proven)
    );
  }

  private isExpired({ deadline }: PublishCandidate): boolean {
    return deadline !== undefined && deadline.getTime() <= this.deps.dateProvider.now();
  }

  /**
   * Resolves the candidates of an epoch whose deadline has passed, and the partial ones that L1 has already proven.
   * Full candidates are never auto-superseded by the proven tip — multiple prover-nodes
   * legitimately submit redundant full epoch proofs (one per prover-id) and L1 records each.
   */
  private dropUseless(bucket: EpochBucket, proven: BlockNumber): void {
    for (const candidate of Array.from(bucket.candidates.values())) {
      if (this.isExpired(candidate) && !this.isBeingSentAsDiscretionary(candidate)) {
        this.resolveCandidate(bucket, candidate.id, 'expired');
      } else if (isOvertaken(candidate, proven)) {
        this.supersede(bucket, candidate);
      }
    }
  }

  /** Resolves the other mandatory candidates that could go for the epoch of the one that is about to. */
  private supersedeRivals(bucket: EpochBucket, winner: PublishCandidate, proven: BlockNumber): void {
    for (const candidate of Array.from(bucket.candidates.values())) {
      if (candidate.id !== winner.id && this.canGo(candidate, proven)) {
        this.resolveCandidate(bucket, candidate.id, 'superseded');
      }
    }
  }

  // ---------------- private attempts ----------------

  /**
   * Offers a mandatory candidate to the private endpoint, if it can have an attempt, and waits for the result, or until
   * another one can go. Resolves the candidate if L1 has it. What goes next has to be chosen again anyway. Never
   * throws.
   */
  private async tryPrivately(
    privateAttempts: PrivateAttemptsLike,
    winner: PublishCandidate,
    bucket: EpochBucket,
    proven: BlockNumber,
  ): Promise<void> {
    const submission = this.toSubmission(winner);
    // Set before the first wait, so that whatever happens to the candidate from now on is seen at the end.
    const inFlight: InFlightCandidate = { id: winner.id };
    this.inFlight = inFlight;
    const controller = new AbortController();
    this.mandatoryAttempt = { candidate: winner, proven, controller };
    let lease: SparePublisherLike | undefined;
    try {
      if (!(await privateAttempts.canAttempt(submission))) {
        return;
      }
      lease = await this.deps.publisherFactory.tryCreateForPrivateAttempt();
      if (!lease) {
        this.log.verbose(`No account is free for a private attempt of candidate ${winner.id}`, {
          candidateId: winner.id,
        });
        return;
      }
      if (controller.signal.aborted) {
        return;
      }
      const result = await privateAttempts.attempt({
        submission,
        endBlock: winner.endBlock,
        publisher: lease.publisher,
        signal: controller.signal,
        isWanted: () => !inFlight.isWithdrawn,
      });
      if (result.type === 'published' || result.type === 'already-submitted') {
        this.settleWinner(bucket, winner, result.type);
      }
      if (result.type !== 'not-sent') {
        await this.supersedeProven(bucket, Array.from(bucket.candidates.values()));
      }
    } catch (err) {
      this.log.error(`Error in the private attempt of candidate ${winner.id}`, err, { candidateId: winner.id });
    } finally {
      lease?.release();
      this.inFlight = undefined;
      this.mandatoryAttempt = undefined;
      if (inFlight.isWithdrawn && bucket.candidates.has(winner.id)) {
        this.resolveCandidate(bucket, winner.id, 'withdrawn');
      }
    }
  }

  /**
   * Ends the wait of the drain for a private attempt if there is a candidate that would go before it, or right after.
   */
  private endAttemptIfAnotherCanGo(): void {
    if (!this.mandatoryAttempt) {
      return;
    }
    const { candidate: waiting, proven, controller } = this.mandatoryAttempt;
    const candidates = Array.from(this.epochs.values()).flatMap(bucket => Array.from(bucket.candidates.values()));
    const other = candidates.find(
      candidate =>
        candidate.id !== waiting.id &&
        this.canGo(candidate, proven) &&
        (candidate.epoch !== waiting.epoch || candidate.endBlock > waiting.endBlock || this.inFlight?.isWithdrawn),
    );
    if (other && !controller.signal.aborted) {
      this.log.info(`Not waiting for the private attempt of candidate ${waiting.id}, since another one can go`, {
        candidateId: waiting.id,
        epoch: waiting.epoch,
        otherCandidateId: other.id,
        otherEpoch: other.epoch,
      });
      controller.abort();
    }
  }

  /** Drops the partial candidates that L1 has already proven, which the node can take a moment to see. */
  private async supersedeProven(bucket: EpochBucket, candidates: PublishCandidate[]): Promise<void> {
    try {
      const proven = (await this.deps.getProvenCheckpoint?.()) ?? 0;
      for (const candidate of candidates) {
        if (candidate.kind === 'partial' && candidate.toCheckpoint <= proven) {
          this.supersede(bucket, candidate);
        }
      }
    } catch (err) {
      // The publisher makes the checks that matter.
      this.log.warn(`Cannot read the proven checkpoint after a private attempt`, { err });
    }
  }

  /**
   * Remembers a mandatory candidate that L1 has, whoever sent it, if there was a private attempt that it can depend on.
   * After a reorg, its account replaces the private transaction again, and so drops an ordinary one with that nonce. Not
   * with publishing disabled, since the candidate is only analyzed then, and L1 never has it.
   */
  private rememberLanded(candidate: PublishCandidate): void {
    const attemptId = this.deps.config.skipSubmitProof ? undefined : this.findAttemptId(candidate);
    if (attemptId) {
      this.landed.set(candidate.id, { candidate, attemptId, isLost: false });
    }
  }

  /** Returns the ID of the private attempt of a mandatory candidate, or of one whose nonce it could have used. */
  private findAttemptId(candidate: PublishCandidate): string | undefined {
    return this.retriable.get(candidate.id) ?? this.deps.privateAttempts?.findOffered(this.toSubmission(candidate));
  }

  private async wasProofLost(attemptId: string, candidate: PublishCandidate): Promise<boolean | undefined> {
    const submission = this.toSubmission(candidate);
    try {
      return await this.deps.privateAttempts?.wasProofLost(attemptId, submission, () => this.isOnL1(submission));
    } catch (err) {
      this.log.warn(
        `Cannot tell if L1 still has the proof of candidate ${candidate.id}. Will look on the next L1 block`,
        {
          candidateId: candidate.id,
          reason: describeErrorWithoutUrls(err),
        },
      );
      return false;
    }
  }

  /** Returns whether L1 has what a mandatory candidate would give it. */
  private async isOnL1(submission: EpochProofSubmission): Promise<boolean> {
    const { isAlreadySubmitted, getProvenCheckpoint } = this.deps;
    if (await isAlreadySubmitted?.(submission)) {
      return true;
    }
    return (
      submission.kind === 'partial' &&
      getProvenCheckpoint !== undefined &&
      (await getProvenCheckpoint()) >= submission.toCheckpoint
    );
  }

  /** Puts back in the queue the mandatory candidates that an L1 reorg took back, since no L1 node may have them. */
  private async requeueTakenBack(proven: BlockNumber): Promise<void> {
    for (const landed of Array.from(this.landed.values())) {
      const { candidate, attemptId } = landed;
      const wasTakenBack = this.isExpired(candidate) ? undefined : await this.wasProofLost(attemptId, candidate);
      landed.isLost = wasTakenBack === true;
      if (wasTakenBack === false) {
        continue;
      }
      if (wasTakenBack && !(await this.canQueueAgain(candidate, proven))) {
        continue;
      }
      this.landed.delete(candidate.id);
      if (wasTakenBack) {
        this.log.warn(`An L1 reorg took back the proof of candidate ${candidate.id}, which will be sent again`, {
          candidateId: candidate.id,
          epoch: candidate.epoch,
        });
        void this.submit(candidate);
        this.retriable.set(candidate.id, attemptId);
      }
    }
  }

  /**
   * Returns whether a candidate that a reorg took back can go in the queue. The node can take longer than the attempts to
   * see the reorg, and until then the candidate would be dropped as proven, or sent before the proof that it needs.
   */
  private async canQueueAgain(candidate: PublishCandidate, proven: BlockNumber): Promise<boolean> {
    const { getProvenCheckpoint } = this.deps;
    if (!getProvenCheckpoint) {
      return true;
    }
    try {
      const provenCheckpoint = await getProvenCheckpoint();
      const needsProof = candidate.toCheckpoint > provenCheckpoint;
      return !needsProof || (candidate.fromCheckpoint - 1 <= provenCheckpoint && candidate.endBlock > proven);
    } catch (err) {
      this.log.warn(`Cannot read the proven checkpoint after an L1 reorg. Will try again on the next L1 block`, {
        err,
      });
      return false;
    }
  }

  /** Returns the attempts of an epoch whose transactions can still be mined. */
  private getPendingAttempts(epoch: EpochNumber): PrivateProofAttempt[] {
    return this.deps.privateAttempts?.getPending().filter(attempt => attempt.epoch === epoch) ?? [];
  }

  /**
   * Returns the attempts that no candidate is going to need, the oldest epochs first. They stay as they are, since a
   * transaction only to use their nonces costs ETH and proves nothing. The next proof that has to be sent uses them.
   */
  private getAbandonedAttempts(proven: BlockNumber): PrivateProofAttempt[] {
    const { privateAttempts, dateProvider } = this.deps;
    const landed = Array.from(this.landed.values());
    const isWanted = (attempt: PrivateProofAttempt) => {
      const candidates = Array.from(this.epochs.get(attempt.epoch)?.candidates.values() ?? []);
      return attempt.isDiscretionary
        ? this.discretionaryRun?.candidate.epoch === attempt.epoch
        : candidates.some(candidate => !candidate.discretionary) ||
            landed.some(({ attemptId, isLost }) => attemptId === attempt.id && isLost) ||
            (attempt.endBlock > proven && attempt.deadlineMs > dateProvider.now());
    };
    const abandoned = privateAttempts?.getPending().filter(attempt => !isWanted(attempt)) ?? [];
    return abandoned.sort((a, b) => a.epoch - b.epoch);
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
      .filter(c => c.discretionary && c.startBlock - 1 <= proven && !this.isHeld(c) && this.canUseSpare(c))
      .filter(c => !this.refusedDiscretionary.has(c.id))
      // Those that need a proposal go last, since they can easily lose their chance.
      .sort((a, b) => +!!a.pendingProposal - +!!b.pendingProposal || a.epoch - b.epoch || b.endBlock - a.endBlock);
    if (ready.length > 0) {
      const run: DiscretionaryRun = { candidate: ready[0], controller: new AbortController() };
      this.discretionaryRun = run;
      this.discretionaryDone = this.sendDiscretionary(run);
    }
  }

  /** Tells the discretionary candidates whether their only attempt is over, so that nothing is going to send them. */
  private reportHeld(): void {
    for (const candidate of Array.from(this.epochs.values()).flatMap(({ candidates }) => [...candidates.values()])) {
      const isHeld = !this.isBeingSentAsDiscretionary(candidate) && this.isHeld(candidate);
      candidate.discretionary?.onHeldChange?.(isHeld);
    }
  }

  /**
   * Returns whether a discretionary candidate had its private attempt, and is not sent again. It waits until L1 has the
   * proof, from that attempt or from somebody else, or until its deadline.
   */
  private isHeld(candidate: PublishCandidate): boolean {
    const fallback = this.deps.privateAttempts?.getFallback(this.toSubmission(candidate));
    return candidate.pendingProposal ? fallback !== undefined : fallback === 'hold';
  }

  /**
   * Returns whether a discretionary candidate can use an account. While a transaction of another attempt of its epoch can
   * still be mined, it can only replace that one, which has to be discretionary. If that one is held, the candidate also
   * has to be longer, unless that one needed a pending proposal.
   */
  private canUseSpare(candidate: PublishCandidate): boolean {
    const pending = this.getPendingAttempts(candidate.epoch);
    return (
      pending.every(({ isDiscretionary, fallback }) => isDiscretionary && fallback === 'ordinary') ||
      this.deps.privateAttempts?.findReplaceable(this.toSubmission(candidate)) !== undefined
    );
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
    if (!this.isHeld(candidate)) {
      candidate.discretionary?.onNotSent?.();
    }
    if (run.lacksAccount) {
      this.discretionaryRetryTimer = setTimeout(() => {
        this.discretionaryRetryTimer = undefined;
        this.scheduleDrain();
      }, DISCRETIONARY_RETRY_DELAY_MS);
      return;
    }
    const retryTimer = setTimeout(() => {
      this.refusedDiscretionary.delete(candidate.id);
      this.scheduleDrain();
    }, DISCRETIONARY_RETRY_DELAY_MS);
    this.refusedDiscretionary.set(candidate.id, retryTimer);
    // The others do not wait for it.
    this.scheduleDrain();
  }

  /** Returns undefined if the candidate was not sent, or its transaction was given up. */
  private async trySendDiscretionary(run: DiscretionaryRun): Promise<PublishOutcome | undefined> {
    const { candidate } = run;
    const { approveCost } = candidate.discretionary!;
    const context = { candidateId: candidate.id, epoch: candidate.epoch, toCheckpoint: candidate.toCheckpoint };
    const { privateAttempts, config, publisherFactory } = this.deps;
    const pending = this.getPendingAttempts(candidate.epoch);
    // The checkpoints of a held proof stay out of the public pool, whatever the setting is now.
    const replacesHeld = pending.some(attempt => attempt.isDiscretionary && attempt.fallback !== 'ordinary');
    const newFallback = replacesHeld ? 'hold' : (config.discretionaryFallback ?? 'hold');
    let spare: Awaited<ReturnType<PublisherFactoryLike['tryCreateSpare']>>;
    try {
      spare = await publisherFactory.tryCreateSpare(pending.at(0)?.sender);
      if (!spare) {
        this.log.verbose(`No account is free for the discretionary proof ${candidate.id}`, context);
        run.lacksAccount = true;
        return undefined;
      }
      // A mandatory candidate that started meanwhile may have been given the same account.
      if (this.isPublishingMandatory || run.abandonedAs) {
        run.lacksAccount = true;
        return undefined;
      }
      this.log.info(`Publishing discretionary candidate ${candidate.id}`, context);
      const submission: EpochProofSubmission = {
        ...this.toSubmission(candidate),
        discretionary: {
          approveCost: cost => this.approve(run, approveCost, cost),
          isAbandoned: () => run.abandonedAs !== undefined,
        },
      };
      const result = await this.tryDiscretionaryPrivately(run, submission, spare.publisher, newFallback);
      if (result) {
        return toOutcome(result);
      }
      if (candidate.pendingProposal) {
        return undefined;
      }
      const isOnlyPrivate = replacesHeld || (!!privateAttempts?.offersAlone && newFallback === 'hold');
      const fallback = privateAttempts?.getFallback(submission) ?? (isOnlyPrivate ? 'hold' : 'ordinary');
      if (fallback === 'hold') {
        this.log.info(`Not sending the discretionary proof ${candidate.id} to the public pool`, context);
        return undefined;
      }
      return toOutcome(await spare.publisher.submitEpochProof(submission));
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

  /**
   * Offers a discretionary candidate to the private endpoint, if it can have an attempt. Returns undefined if L1 does not
   * have it. If it can go the ordinary way then, it keeps the same account.
   * @throws L1TxNotApprovedError if nobody wants the proof any more.
   */
  private async tryDiscretionaryPrivately(
    run: DiscretionaryRun,
    submission: EpochProofSubmission,
    publisher: PublisherLike,
    fallback: DiscretionaryFallback,
  ): Promise<SubmitEpochProofResult | undefined> {
    const { privateAttempts } = this.deps;
    if (!(await privateAttempts?.canAttempt(submission))) {
      return undefined;
    }
    const { signal } = run.controller;
    const result = await privateAttempts!.attempt({
      submission,
      endBlock: run.candidate.endBlock,
      fallback,
      publisher,
      signal,
    });
    if (result.type === 'published' || result.type === 'already-submitted') {
      return result.type;
    }
    const bucket = this.epochs.get(run.candidate.epoch);
    if (result.type === 'missed' && bucket) {
      // Not the others, since a mandatory one can be on its way.
      await this.supersedeProven(bucket, [run.candidate]);
    }
    if (signal.aborted) {
      throw new L1TxNotApprovedError(result.type === 'missed');
    }
    if (result.type === 'missed' && result.reason === 'without-proof') {
      return 'failed';
    }
    return undefined;
  }

  private async approve(
    run: DiscretionaryRun,
    approveCost: DiscretionaryProofRequest['approveCost'],
    cost: ProofSubmissionCost,
  ): Promise<ProofCostApproval | undefined> {
    const isWanted = () => !this.stopped && run.abandonedAs === undefined;
    if (!isWanted()) {
      return undefined;
    }
    try {
      const approval = await executeTimeout(() => approveCost(cost), APPROVAL_TIMEOUT_MS, 'approval of a proof cost');
      return isWanted() ? approval : undefined;
    } catch (err) {
      this.log.warn(`Not signing a discretionary proof, since the check of its cost failed`, {
        candidateId: run.candidate.id,
        err,
      });
      return undefined;
    }
  }

  private abandonDiscretionary(as: 'withdrawn' | 'superseded'): void {
    if (this.discretionaryRun) {
      this.discretionaryRun.abandonedAs ??= as;
      this.discretionaryRun.controller.abort();
    }
  }

  private isBeingSentAsDiscretionary(candidate: PublishCandidate): boolean {
    return this.discretionaryRun?.candidate.id === candidate.id;
  }

  private supersede(bucket: EpochBucket, candidate: PublishCandidate): void {
    if (this.isBeingSentAsDiscretionary(candidate)) {
      this.abandonDiscretionary('superseded');
    } else {
      if (!candidate.discretionary) {
        this.rememberLanded(candidate);
      }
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

  /** @param abandonedAccounts - Accounts of the attempts that nobody wants. This proof can use the nonce of one. */
  private async publishWinner(
    epoch: EpochNumber,
    winner: PublishCandidate,
    bucket: EpochBucket,
    abandonedAccounts: EthAddress[],
  ): Promise<void> {
    const publisher = await this.acquirePublisher(winner, bucket, { preferredAccounts: abandonedAccounts });
    // The candidate may have been withdrawn or have expired while the publisher was being acquired.
    if (!publisher || !bucket.candidates.has(winner.id)) {
      return;
    }

    const inFlight: InFlightCandidate = { id: winner.id };
    this.inFlight = inFlight;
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
    // Of any epoch, since the account may be the one of another attempt if there is no other.
    const attemptId = this.findAttemptId(winner) ?? this.deps.privateAttempts?.getPending().at(0)?.id;
    if (hasTwin || attemptId) {
      this.retriable.set(winner.id, attemptId);
    }
    const canTryAgain = this.retriable.has(winner.id);
    const isUnsettled = (result: SubmitEpochProofResult) =>
      canTryAgain && result === 'unknown' && !inFlight.isWithdrawn && !this.isLastChance(winner);
    let lastPublisher = publisher;
    let result = await this.runPublish(winner, publisher);
    if (canTryAgain && toOutcome(result) === 'failed' && !isUnsettled(result)) {
      // The rollup rejects the second proof of the same checkpoints, so this one reverts if the other one landed right
      // before, or cannot be mined if the other one used its nonce. The publisher looks for that before it sends
      // anything.
      this.log.warn(`Trying candidate ${winner.id} again, since another transaction could have the same proof`, {
        candidateId: winner.id,
        epoch: winner.epoch,
      });
      // The same account may not have enough ETH any more, or not for the fees that replace the other transaction.
      const another = await this.acquirePublisher(winner, bucket, { previous: publisher });
      if (!another) {
        this.inFlight = undefined;
        if (inFlight.isWithdrawn) {
          this.resolveCandidate(bucket, winner.id, 'withdrawn');
        }
        return;
      }
      lastPublisher = another;
      result = await this.runPublish(winner, another);
    }
    if (isUnsettled(result)) {
      // Another transaction would revert if this one lands, so the candidate waits for the end of this one.
      this.log.warn(`The transaction of candidate ${winner.id} timed out. Will try again once it cannot be mined`, {
        candidateId: winner.id,
        epoch: winner.epoch,
      });
      this.unsettled.set(winner.id, lastPublisher);
      this.inFlight = undefined;
      this.scheduleRetry(PUBLISHER_ACQUIRE_RETRY_DELAY_MS);
      return;
    }
    this.inFlight = undefined;
    this.settleWinner(bucket, winner, toOutcome(result));

    if (bucket.candidates.size === 0) {
      this.epochs.delete(epoch);
    }
  }

  /**
   * Chooses the account for a mandatory proof. If there is none now, holds the candidate back to try again later, and
   * returns undefined.
   * @param opts.preferredAccounts - Accounts to try first, in order, for a proof that can go from any.
   * @param opts.previous - Publisher that failed to send it, to use again if none is free. Not if none can pay.
   */
  private async acquirePublisher(
    winner: PublishCandidate,
    bucket: EpochBucket,
    { preferredAccounts, previous }: { preferredAccounts?: EthAddress[]; previous?: PublisherLike },
  ): Promise<PublisherLike | undefined> {
    // Only one transaction of an account can be mined with the same nonce. A mandatory proof does not wait for the account
    // of a discretionary one, though.
    const attempt = this.getPendingAttempts(winner.epoch).find(({ isDiscretionary }) => !isDiscretionary);
    try {
      return await this.createPublisher(attempt?.sender, this.isLastChance(winner), preferredAccounts);
    } catch (err) {
      if (err instanceof NoAffordablePublisherError) {
        // The candidate may have expired or been withdrawn while the publisher was being acquired.
        if (!bucket.candidates.has(winner.id)) {
          return undefined;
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
        return undefined;
      }
      if (previous) {
        return previous;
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
      return undefined;
    }
  }

  /** Frees the accounts of the timed out transactions that cannot be mined any more. */
  private async settleTimedOut(): Promise<void> {
    for (const [candidateId, { l1TxUtils }] of Array.from(this.unsettled)) {
      try {
        if (!(await l1TxUtils.canLastTransactionBeMined())) {
          await l1TxUtils.settleTimedOutTransaction();
          this.unsettled.delete(candidateId);
        }
      } catch (err) {
        this.log.warn(`Cannot tell if the transaction of candidate ${candidateId} can still be mined`, {
          candidateId,
          reason: describeErrorWithoutUrls(err),
        });
      }
    }
  }

  /**
   * Returns whether the window of a mandatory proof is about to close. Then, a second transaction that reverts because the
   * first one landed is better than no proof.
   */
  private isLastChance({ deadline }: PublishCandidate): boolean {
    return (deadline?.getTime() ?? Infinity) - this.deps.dateProvider.now() < MIN_ORDINARY_TIME_MS;
  }

  /**
   * Creates a publisher for a mandatory proof, over the given account if there is one, unless another one is better
   * than none. For a proof that can go from any account, it tries the preferred ones first.
   */
  private async createPublisher(
    account: EthAddress | undefined,
    canUseAnother: boolean,
    preferredAccounts: EthAddress[] | undefined,
  ): Promise<PublisherLike> {
    const requireAffordableSubmission = !this.deps.config.skipSubmitProof;
    if (account) {
      try {
        return await this.deps.publisherFactory.create({ requireAffordableSubmission, account });
      } catch (err) {
        if (!canUseAnother) {
          throw err;
        }
        this.log.warn(`Using another account while the one of a private proof is not available`, { account, err });
      }
    }
    return await this.deps.publisherFactory.create({ requireAffordableSubmission, preferredAccounts });
  }

  private settleWinner(bucket: EpochBucket, winner: PublishCandidate, outcome: PublishOutcome): void {
    const isOnL1 = outcome === 'published' || outcome === 'already-submitted';
    if (isOnL1) {
      this.rememberLanded(winner);
    }
    this.resolveCandidate(bucket, winner.id, outcome);
    if (isOnL1) {
      // The archiver takes a moment to see the new proven tip.
      for (const candidate of Array.from(bucket.candidates.values())) {
        if (candidate.discretionary && candidate.endBlock <= winner.endBlock) {
          this.supersede(bucket, candidate);
        }
      }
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
      pendingProposal: candidate.pendingProposal,
    };
  }

  private async runPublish(candidate: PublishCandidate, publisher: PublisherLike): Promise<SubmitEpochProofResult> {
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
    this.retriable.delete(id);
    clearTimeout(this.refusedDiscretionary.get(id));
    this.refusedDiscretionary.delete(id);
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

  /**
   * Reads it again if L1 proves more in the meantime. Otherwise the drain could start to wait for a private attempt
   * without knowing that another candidate can go, since {@link onChainProven} has nothing to stop yet.
   */
  private async readLatestProvenBlockNumber(): Promise<BlockNumber> {
    for (;;) {
      const changes = this.provenChanges;
      const proven = await this.readProvenBlockNumber();
      if (changes === this.provenChanges) {
        return proven;
      }
    }
  }

  private async readProvenBlockNumber(): Promise<BlockNumber> {
    const proven = await this.deps.l2BlockSource.getBlockNumber({ tag: 'proven' });
    return BlockNumber(proven ?? 0);
  }
}

/** Returns whether a proof is of no use any more, since L1 has already proven all of its blocks. */
function isOvertaken({ kind, endBlock }: PublishCandidate, proven: BlockNumber): boolean {
  return kind === 'partial' && endBlock <= proven;
}

/** A session does not follow a transaction whose monitoring ended, so its proof counts as failed. */
function toOutcome(result: SubmitEpochProofResult): PublishOutcome {
  return result === 'unknown' ? 'failed' : result;
}
