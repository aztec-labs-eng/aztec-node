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
  ProofCostApprovalContext,
  ProofSpendLimit,
  ProofSubmissionCost,
} from '@aztec-labs/stdlib/interfaces/server';
import type { Proof } from '@aztec-labs/stdlib/proofs';
import type { CheckpointHeader, RootRollupPublicInputs } from '@aztec-labs/stdlib/rollup';

import type { ProverNodeJobMetrics } from './metrics.js';
import type { PendingProposalSource } from './pending-proposals/index.js';
import type { PrivateProofAttempt } from './private-attempts/attempt.js';
import {
  PUBLIC_RESERVE_MS,
  type PrivateProofAttempts,
  type PrivateProofStep,
} from './private-attempts/private-proof-attempts.js';
import type {
  EpochProofSubmission,
  ProverNodePublisher,
  RevertLimit,
  SubmitEpochProofResult,
} from './prover-node-publisher.js';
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
  discretionary?: Pick<DiscretionaryProofRequest, 'approveCost' | 'onNotSent'>;
  /**
   * Set for a discretionary candidate whose last checkpoint is not on L1. It is only offered privately, in the block of
   * this proposal. Once L1 has the checkpoint, it has to be replaced with a candidate without this.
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
  tryCreateForPrivateOffer(
    ...args: Parameters<ProverPublisherFactory['tryCreateForPrivateOffer']>
  ): Promise<SparePublisherLike | undefined>;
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
  | 'getNextStep'
  | 'offer'
  | 'refresh'
  | 'getPending'
  | 'isOpen'
  | 'getReplaceableAccounts'
  | 'getStrandedAccounts'
  | 'wasOffered'
  | 'wasPublished'
  | 'markPublic'
  | 'getRevertLimit'
  | 'isInReserve'
  | 'wasProofLost'
  | 'findOffered'
  | 'onChange'
>;

/** Config for the publishing service. */
export type ProofPublishingServiceConfig = {
  /** When true, submitting a candidate runs `analyzeEpochProofSubmission` instead of publishing. */
  skipSubmitProof: boolean;
};

export type ProofPublishingServiceDeps = {
  publisherFactory: PublisherFactoryLike;
  l2BlockSource: Pick<L2BlockSource, 'getBlockNumber' | 'isEpochComplete' | 'getCheckpointsData'>;
  dateProvider: DateProvider;
  config: ProofPublishingServiceConfig;
  metrics?: Pick<ProverNodeJobMetrics, 'recordProofSubmissionUnaffordable'>;
  /** Offers proofs to private endpoints, and says when to do it. Unset if that is off and always was. */
  privateAttempts?: PrivateAttemptsLike;
  /** Returns the last checkpoint that L1 has proven. Only used after a private offer. */
  getProvenCheckpoint?: () => Promise<CheckpointNumber>;
  /** Returns whether L1 has a proof of the prover that makes this one useless. Only used after a private offer. */
  isAlreadySubmitted?: (submission: EpochProofSubmission) => Promise<boolean>;
  /** Returns what limits the cost of the proofs of part of an epoch, if anything does now. */
  getSpendLimit?: () => ProofSpendLimit | undefined;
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

/** Wait before trying a refused candidate again, since costs, accounts and room only change with new L1 blocks. */
const REFUSED_RETRY_DELAY_MS = 12_000;

/** Most time to wait for the approval of a cost. A signature waits for it, and the cost is of this moment. */
const APPROVAL_TIMEOUT_MS = 5_000;

/** Most time to wait for the record of what proofs can cost. The proofs of full epochs, which do not need it, wait too. */
const SPEND_LIMIT_TIMEOUT_MS = 5_000;

type InFlightCandidate = {
  id: string;
  /** Whether its session gave it up meanwhile. Only matters if it ends up not being on L1. */
  isWithdrawn?: boolean;
};

/** A mandatory candidate that is being offered in private. */
type MandatoryOffer = {
  candidate: PublishCandidate;
  /** Aborted once another one is better. */
  controller: AbortController;
  /** Aborted once one of another epoch can go too, which only waits for this one. */
  hurry: AbortController;
  /** The proven block number when it was chosen. */
  proven: BlockNumber;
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
  /** Whether it is only being offered in private, which ends soon after it is aborted. */
  isOffering?: boolean;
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
 * - A private offer only takes the drain until the endpoints can have it. What to do next with its candidate, which
 *   stays in the queue, is decided again after each new L1 block, from what L1 has then.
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
  /** The private offer that the drain is making. */
  private mandatoryOffer: MandatoryOffer | undefined;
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
  /**
   * Pending retries, by their ID, of the discretionary candidates that were not sent for another reason, and of the
   * mandatory ones that do not fit in the limit.
   */
  private readonly refused = new Map<string, NodeJS.Timeout>();
  private stopped = false;
  /** Candidates for which the lack of an affordable publisher has already been logged. */
  private readonly unaffordableCandidates = new Set<string>();
  /** Candidates that did not fit in the limit, for which that has already been logged. */
  private readonly candidatesWithoutRoom = new Set<string>();
  /** Pending drain retry after a failed publisher acquisition, so repeated failures never stack up retry timers. */
  private retryTimer: NodeJS.Timeout | undefined;

  constructor(private readonly deps: ProofPublishingServiceDeps) {
    this.log = createLogger('prover-node:proof-publishing-service', deps.bindings);
    this.drainQueue.start();
    deps.privateAttempts?.onChange(() => {
      this.clearRetries();
      this.scheduleDrain();
    });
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
    this.interruptMandatoryOffer(candidate);
    this.scheduleDrain();
    return promise;
  }

  /** Ends the private offer of a mandatory candidate that a new one makes useless, or its wait if the new one can go too. */
  private interruptMandatoryOffer(candidate: PublishCandidate): void {
    if (!this.mandatoryOffer || candidate.discretionary) {
      return;
    }
    const { candidate: offered, controller, hurry, proven } = this.mandatoryOffer;
    if (offered.epoch !== candidate.epoch) {
      if (this.canGo(candidate, proven)) {
        hurry.abort();
      }
    } else if (candidate.endBlock > offered.endBlock) {
      controller.abort();
    }
  }

  /**
   * Pulls a queued candidate from the bucket and resolves its promise as `'withdrawn'`.
   * If the candidate is already being published, the publish runs to completion and the
   * outcome reports whatever L1 returned — callers that cancelled mid-publish must rely
   * on their own terminal-state check to ignore the late outcome. A discretionary candidate
   * that is being published has its transaction cancelled instead, and one that is about to be offered in private
   * is not. A private offer that was made can still land. No-op if the candidate is unknown.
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
      return;
    }
    for (const bucket of this.epochs.values()) {
      if (bucket.candidates.has(candidateId)) {
        this.log.info(`Candidate ${candidateId} withdrawn`, { candidateId });
        void this.resolveWithdrawn(bucket, bucket.candidates.get(candidateId)!);
        this.scheduleDrain();
        return;
      }
    }
  }

  /** Resolves a candidate that nobody wants any more, which L1 can already have thanks to a private offer. */
  private async resolveWithdrawn(bucket: EpochBucket, candidate: PublishCandidate): Promise<void> {
    const { privateAttempts } = this.deps;
    // Now, so that nothing starts with it meanwhile.
    bucket.candidates.delete(candidate.id);
    const submission = this.toSubmission(candidate);
    if (privateAttempts?.wasOffered(submission)) {
      await privateAttempts.refresh();
    }
    this.resolveCandidate(bucket, candidate.id, privateAttempts?.wasPublished(submission) ? 'published' : 'withdrawn');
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
    this.clearRetries();
    this.mandatoryOffer?.controller.abort();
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
    const seen = await this.readProvenBlockNumber();
    await this.settleOffered();
    await this.requeueTakenBack(seen);
    const proven = await this.publishMandatory(seen);
    await this.startDiscretionary(proven);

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
   * @param seen - The proven block number as of which the private offers are settled.
   */
  private async publishMandatory(seen: BlockNumber): Promise<BlockNumber> {
    const heldBack = new Set<string>();
    this.isMandatoryHeldBack = false;
    await this.settleTimedOut();
    for (;;) {
      // Read again for each choice, so that it is consistent with the publish that follows it.
      const proven = await this.readProvenBlockNumber();
      if (proven !== seen) {
        seen = proven;
        await this.settleOffered();
      }
      const ready = this.stopped
        ? []
        : this.getReadyWinners(proven).filter(({ id }) => !heldBack.has(id) && !this.refused.has(id));
      if (ready.length === 0) {
        return proven;
      }
      const winner = ready[0];
      if (this.unsettled.has(winner.id) && !(await this.isLastChance(winner))) {
        heldBack.add(winner.id);
        this.scheduleRetry(PUBLISHER_ACQUIRE_RETRY_DELAY_MS);
        continue;
      }
      const bucket = this.epochs.get(winner.epoch)!;
      this.supersedeRivals(bucket, winner, proven);
      this.isPublishingMandatory = true;
      try {
        await this.advance(winner, bucket, proven, ready.length > 1);
        // One that is still there waits for another L1 block, or for an account.
        heldBack.add(winner.id);
      } finally {
        this.isPublishingMandatory = false;
      }
    }
  }

  /**
   * Does what can be done now with a mandatory candidate, and resolves it if that is the end of it.
   * @param areOthersReady - Whether there are others that wait for this one, of other epochs.
   */
  private async advance(
    winner: PublishCandidate,
    bucket: EpochBucket,
    proven: BlockNumber,
    areOthersReady: boolean,
  ): Promise<void> {
    const submission = await this.toLimitedSubmission(winner);
    const step = await this.getNextStep(submission);
    if (step === 'wait') {
      return;
    }
    if (step === 'give-up') {
      const isOnL1 = await this.isOnL1(submission);
      if (!isOnL1) {
        this.log.error(
          `Giving up candidate ${winner.id}, since L1 charged for too many transactions of it`,
          undefined,
          {
            candidateId: winner.id,
            epoch: winner.epoch,
          },
        );
      }
      this.settleWinner(bucket, winner, isOnL1 ? 'already-submitted' : 'failed');
      return;
    }
    // Only one proof is prepared at once, and what it would use can be what this one needs.
    await this.stopDiscretionaryOffer();
    const pending = this.getPendingAttempts(winner.epoch).filter(({ isDiscretionary }) => isDiscretionary);
    const replaceable = [...pending, ...this.getAbandonedAttempts(proven)];
    if (step === 'offer') {
      const hurry = new AbortController();
      if (areOthersReady) {
        hurry.abort();
      }
      const offer: MandatoryOffer = { candidate: winner, controller: new AbortController(), hurry, proven };
      if (!(await this.offerMandatory(offer, submission, bucket, replaceable))) {
        return;
      }
    }
    if (bucket.candidates.has(winner.id)) {
      const stranded = this.deps.privateAttempts?.getStrandedAccounts() ?? [];
      const preferredAccounts = [...replaceable.map(({ sender }) => sender), ...stranded];
      await this.publishWinner(winner.epoch, winner, submission, bucket, preferredAccounts);
    }
  }

  private async getNextStep(submission: EpochProofSubmission): Promise<PrivateProofStep> {
    const { privateAttempts, config } = this.deps;
    return (config.skipSubmitProof ? undefined : await privateAttempts?.getNextStep(submission)) ?? 'send';
  }

  /**
   * Returns the candidate that would go now for each epoch that has one, the most urgent one first. One that needs the
   * proof of an earlier epoch is not among them until L1 has it. Also resolves the candidates that cannot go any more.
   */
  private getReadyWinners(proven: BlockNumber): PublishCandidate[] {
    const winners = Array.from(this.epochs.values()).map(bucket => {
      this.dropUseless(bucket, proven);
      const ready = Array.from(bucket.candidates.values()).filter(candidate => this.canGo(candidate, proven));
      // Of two with the same blocks, the one of the full epoch goes if the other one waits for room in the limit.
      return maxBy(ready, ({ id, endBlock }) => endBlock * 2 + (this.refused.has(id) ? 0 : 1));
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
      const canLand = this.isBeingSentAsDiscretionary(candidate) || this.hasOpenOffer(candidate);
      if (this.isExpired(candidate) && !canLand) {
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

  // ---------------- private offers ----------------

  /**
   * Resolves the candidates that L1 has thanks to a private offer. Has to be called after each read of the proven
   * block, or else those would seem to be overtaken by another proof.
   */
  private async settleOffered(): Promise<void> {
    const { privateAttempts } = this.deps;
    const candidates = this.getCandidates();
    if (!privateAttempts || candidates.length === 0) {
      return;
    }
    await privateAttempts.refresh();
    for (const candidate of candidates.filter(c => privateAttempts.wasPublished(this.toSubmission(c)))) {
      const bucket = this.epochs.get(candidate.epoch);
      if (bucket?.candidates.has(candidate.id)) {
        this.settleWinner(bucket, candidate, 'published');
      }
    }
  }

  private getCandidates(): PublishCandidate[] {
    return Array.from(this.epochs.values()).flatMap(bucket => Array.from(bucket.candidates.values()));
  }

  /** Returns whether a block that L1 does not have yet can bring a proof of the epoch of a candidate. */
  private hasOpenOffer({ epoch, discretionary }: PublishCandidate): boolean {
    return this.getPendingAttempts(epoch).some(
      attempt => attempt.isDiscretionary === !!discretionary && this.deps.privateAttempts!.isOpen(attempt),
    );
  }

  /** Ends the preparation of a private offer of a discretionary candidate. It can already be on its way, though. */
  private async stopDiscretionaryOffer(): Promise<void> {
    if (this.discretionaryRun?.isOffering) {
      this.discretionaryRun.controller.abort();
      await this.discretionaryDone;
    }
  }

  /**
   * Offers a mandatory candidate to the private endpoints. Resolves it if L1 has it, or if nobody wants it any more.
   * Returns whether it has to go the ordinary way instead, at once. Never throws.
   * @param replaceable - The attempts that this one can replace.
   */
  private async offerMandatory(
    offer: MandatoryOffer,
    submission: EpochProofSubmission,
    bucket: EpochBucket,
    replaceable: PrivateProofAttempt[],
  ): Promise<boolean> {
    const privateAttempts = this.deps.privateAttempts!;
    const { candidate: winner, controller, hurry } = offer;
    // Set before the first wait, so that whatever happens to the candidate from now on is seen at the end.
    const inFlight: InFlightCandidate = { id: winner.id };
    this.inFlight = inFlight;
    this.mandatoryOffer = offer;
    if (this.hasDiscretionaryTwin(winner)) {
      this.abandonDiscretionary('superseded');
    }
    try {
      for (const account of this.getAccountsForOffer(winner, replaceable)) {
        const lease = await this.deps.publisherFactory.tryCreateForPrivateOffer(account, {
          canBeReplaced: winner.kind === 'full',
        });
        if (!lease) {
          continue;
        }
        const result = await privateAttempts
          .offer({
            submission,
            endBlock: winner.endBlock,
            publisher: lease.publisher,
            signal: controller.signal,
            hurry: hurry.signal,
            isWanted: () => !inFlight.isWithdrawn,
          })
          .finally(() => lease.release());
        if (result.type === 'not-sent' && result.lacksFunds) {
          continue;
        }
        if (result.type === 'already-submitted') {
          this.settleWinner(bucket, winner, result.type);
        }
        if (result.type === 'not-sent' && result.lacksRoom) {
          this.retryLater(winner);
        }
        return result.type === 'ordinary';
      }
      this.isMandatoryHeldBack = true;
      this.log.warn(`No account can offer candidate ${winner.id} in private for the next L1 block`, {
        candidateId: winner.id,
        epoch: winner.epoch,
      });
      return false;
    } catch (err) {
      this.log.error(`Error in the private offer of candidate ${winner.id}`, err, { candidateId: winner.id });
      return false;
    } finally {
      this.inFlight = undefined;
      this.mandatoryOffer = undefined;
      if (inFlight.isWithdrawn && bucket.candidates.has(winner.id)) {
        this.resolveCandidate(bucket, winner.id, 'withdrawn');
      }
    }
  }

  /**
   * Returns the accounts that a mandatory candidate can be offered from, in order. After its first offer there is only
   * one, since two accounts could both have the proof mined. Before it, those whose nonces are better used are first,
   * and those that a discretionary candidate would use again are last.
   */
  private getAccountsForOffer({ epoch }: PublishCandidate, replaceable: PrivateProofAttempt[]): (EthAddress | 'any')[] {
    const privateAttempts = this.deps.privateAttempts!;
    const own = this.getPendingAttempts(epoch).find(({ isDiscretionary }) => !isDiscretionary);
    if (own) {
      return [own.sender];
    }
    const free = replaceable.filter(attempt => !privateAttempts.isOpen(attempt));
    const first = [...free.map(({ sender }) => sender), ...privateAttempts.getStrandedAccounts()];
    return [...first, 'any', ...privateAttempts.getReplaceableAccounts()];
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
        ? candidates.some(({ discretionary }) => discretionary)
        : candidates.some(candidate => !candidate.discretionary) ||
            landed.some(({ attemptId, isLost }) => attemptId === attempt.id && isLost) ||
            (attempt.endBlock > proven && attempt.deadlineMs > dateProvider.now());
    };
    const abandoned = privateAttempts?.getPending().filter(attempt => !isWanted(attempt)) ?? [];
    return abandoned.sort((a, b) => a.epoch - b.epoch);
  }

  // ---------------- discretionary candidates ----------------

  /** Starts sending a discretionary candidate, without waiting for it, unless there is something else to send. */
  private async startDiscretionary(proven: BlockNumber): Promise<void> {
    const isBusy = this.discretionaryRun || this.discretionaryRetryTimer || this.isMandatoryHeldBack;
    if (isBusy || this.stopped || this.deps.config.skipSubmitProof) {
      return;
    }
    const candidates = this.getCandidates();
    // A mandatory proof waits for the discretionary offer of its epoch that is on its way, but not for another one.
    const mandatoryEpochs = new Set(candidates.filter(c => this.canGo(c, proven)).map(({ epoch }) => epoch));
    const ready = candidates
      .filter(c => c.discretionary && c.startBlock - 1 <= proven && !mandatoryEpochs.has(c.epoch))
      .filter(c => !this.refused.has(c.id))
      // Those that need a proposal go last, since they can easily lose their chance.
      .sort((a, b) => +!!a.pendingProposal - +!!b.pendingProposal || a.epoch - b.epoch || b.endBlock - a.endBlock);
    for (const candidate of ready) {
      const step = await this.getNextStep(this.toSubmission(candidate));
      if (this.stopped || step === 'wait' || !this.epochs.get(candidate.epoch)?.candidates.has(candidate.id)) {
        continue;
      }
      const run: DiscretionaryRun = { candidate, controller: new AbortController() };
      this.discretionaryRun = run;
      this.discretionaryDone = this.sendDiscretionary(run, step);
      return;
    }
  }

  /** Lets the candidates that were not sent be tried again, since L1 changed. */
  private clearRetries(): void {
    clearTimeout(this.discretionaryRetryTimer);
    this.discretionaryRetryTimer = undefined;
    this.refused.forEach(timer => clearTimeout(timer));
    this.refused.clear();
  }

  /** Leaves a candidate that was not sent for the next L1 block, or for some time later. The others do not wait for it. */
  private retryLater({ id }: PublishCandidate): void {
    clearTimeout(this.refused.get(id));
    if (this.stopped) {
      return;
    }
    const timer = setTimeout(() => {
      this.refused.delete(id);
      this.scheduleDrain();
    }, REFUSED_RETRY_DELAY_MS);
    this.refused.set(id, timer);
  }

  /** Sends a discretionary candidate, and resolves it unless it has to be tried again. Never throws. */
  private async sendDiscretionary(run: DiscretionaryRun, step: PrivateProofStep): Promise<void> {
    const { candidate } = run;
    const result = await this.trySendDiscretionary(run, step);
    this.discretionaryRun = undefined;
    const outcome = result === 'offered' ? undefined : result;
    const final = outcome ?? run.abandonedAs;
    const bucket = this.epochs.get(candidate.epoch);
    if (bucket && final) {
      this.resolveCandidate(bucket, candidate.id, final);
    }
    if (result === 'offered' || final || this.stopped || !bucket?.candidates.has(candidate.id)) {
      this.scheduleDrain();
      return;
    }
    if (run.lacksAccount) {
      this.discretionaryRetryTimer = setTimeout(() => {
        this.discretionaryRetryTimer = undefined;
        this.scheduleDrain();
      }, REFUSED_RETRY_DELAY_MS);
      return;
    }
    this.retryLater(candidate);
    this.scheduleDrain();
  }

  /**
   * Returns undefined if the candidate was not sent, or its transaction was given up, and `offered` if a private
   * endpoint can have it, so that only L1 can say what becomes of it.
   */
  private async trySendDiscretionary(
    run: DiscretionaryRun,
    step: PrivateProofStep,
  ): Promise<PublishOutcome | 'offered' | undefined> {
    const { candidate } = run;
    const { approveCost, onNotSent } = candidate.discretionary!;
    const context = { candidateId: candidate.id, epoch: candidate.epoch, toCheckpoint: candidate.toCheckpoint };
    const { privateAttempts, publisherFactory } = this.deps;
    const pending = this.getPendingAttempts(candidate.epoch);
    let spare: Awaited<ReturnType<PublisherFactoryLike['tryCreateSpare']>>;
    try {
      const stranded = pending.length > 0 ? undefined : privateAttempts?.getStrandedAccounts().at(0);
      spare =
        (stranded && (await publisherFactory.tryCreateSpare(stranded))) ??
        (await publisherFactory.tryCreateSpare(pending.at(0)?.sender));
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
        ...(await this.toLimitedSubmission(candidate)),
        discretionary: {
          approveCost: (cost, approvalContext) => this.approve(run, approveCost, cost, approvalContext),
          onNotSent,
          isAbandoned: () => run.controller.signal.aborted,
        },
      };
      if (step === 'offer') {
        run.isOffering = true;
        const { signal } = run.controller;
        const { publisher } = spare;
        const { endBlock } = candidate;
        const result = await privateAttempts!.offer({ submission, endBlock, publisher, signal });
        run.isOffering = false;
        if (result.type !== 'ordinary') {
          return result.type === 'not-sent' ? undefined : result.type;
        }
        if (signal.aborted) {
          return undefined;
        }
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

  private async approve(
    run: DiscretionaryRun,
    approveCost: DiscretionaryProofRequest['approveCost'],
    cost: ProofSubmissionCost,
    context: ProofCostApprovalContext,
  ): Promise<ProofCostApproval | undefined> {
    const signal = context.signal ? AbortSignal.any([run.controller.signal, context.signal]) : run.controller.signal;
    if (signal.aborted) {
      return undefined;
    }
    try {
      const approval = await executeTimeout(
        timeout => approveCost(cost, { ...context, signal: AbortSignal.any([signal, timeout]) }),
        APPROVAL_TIMEOUT_MS,
        'approval of a proof cost',
      );
      if (signal.aborted) {
        if (approval && context.phase === 'commit') {
          run.candidate.discretionary?.onNotSent?.(context.attemptId);
        }
        return undefined;
      }
      return approval;
    } catch (err) {
      this.log.warn(`Not signing a discretionary proof, since the check of its cost failed`, {
        candidateId: run.candidate.id,
        err,
      });
      return undefined;
    }
  }

  /**
   * Returns whether a discretionary candidate with the same blocks is being sent, so that one of the two would revert.
   */
  private hasDiscretionaryTwin({ epoch, endBlock }: PublishCandidate): boolean {
    const rival = this.discretionaryRun?.candidate;
    return rival?.epoch === epoch && rival.endBlock === endBlock;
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

  /** @param preferredAccounts - Accounts of attempts that this proof can replace, if it has none of its own. */
  private async publishWinner(
    epoch: EpochNumber,
    winner: PublishCandidate,
    submission: EpochProofSubmission,
    bucket: EpochBucket,
    preferredAccounts: EthAddress[],
  ): Promise<void> {
    const { privateAttempts, config } = this.deps;
    const publisher = await this.acquirePublisher(winner, bucket, { preferredAccounts });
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

    const hasTwin = this.hasDiscretionaryTwin(winner);
    if (hasTwin) {
      this.abandonDiscretionary('superseded');
    }
    const revertLimit = config.skipSubmitProof ? undefined : privateAttempts?.getRevertLimit(submission);
    if (revertLimit) {
      await privateAttempts!.markPublic(submission);
    }
    // Of any epoch, since the account may be the one of another attempt if there is no other.
    const attemptId = this.findAttemptId(winner) ?? privateAttempts?.getPending().at(0)?.id;
    if (hasTwin || attemptId) {
      this.retriable.set(winner.id, attemptId);
    }
    const canTryAgain = this.retriable.has(winner.id);
    const waitForRoom = () => {
      this.inFlight = undefined;
      if (inFlight.isWithdrawn) {
        this.resolveCandidate(bucket, winner.id, 'withdrawn');
      } else {
        this.retryLater(winner);
      }
    };
    const isUnsettled = async (result: SubmitEpochProofResult) =>
      canTryAgain && result === 'unknown' && !inFlight.isWithdrawn && !(await this.isLastChance(winner));
    let lastPublisher = publisher;
    let result = await this.runPublish(winner, submission, publisher, revertLimit);
    if (result === 'no-room') {
      return waitForRoom();
    }
    const canSendAnother = canTryAgain && toOutcome(result) === 'failed' && !revertLimit?.isReached();
    if (canSendAnother && !(await isUnsettled(result))) {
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
      result = await this.runPublish(winner, submission, another, revertLimit);
      if (result === 'no-room') {
        return waitForRoom();
      }
    }
    if (await isUnsettled(result)) {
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
      return await this.createPublisher(attempt?.sender, await this.isLastChance(winner), preferredAccounts);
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
  private async isLastChance({ deadline }: PublishCandidate): Promise<boolean> {
    const { privateAttempts, dateProvider } = this.deps;
    if (privateAttempts) {
      return await privateAttempts.isInReserve(deadline);
    }
    return deadline !== undefined && deadline.getTime() - dateProvider.now() <= PUBLIC_RESERVE_MS;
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
    if (isOnL1 && !winner.discretionary) {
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

  private toSubmission(candidate: PublishCandidate): EpochProofSubmission {
    const { discretionary } = candidate;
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
      discretionary: discretionary && {
        approveCost: discretionary.approveCost,
        onNotSent: discretionary.onNotSent,
        isAbandoned: () => false,
      },
    };
  }

  /** Returns a submission whose cost is limited, unless the operator has no limit. The limit is not for whole epochs. */
  private async toLimitedSubmission(candidate: PublishCandidate): Promise<EpochProofSubmission> {
    const submission = this.toSubmission(candidate);
    const limit = this.deps.getSpendLimit?.();
    if (!limit) {
      return submission;
    }
    const holdProofs: ProofSpendLimit['holdProofs'] = async spends => {
      const holding = limit.holdProofs(spends);
      try {
        const held = await executeTimeout(() => holding, SPEND_LIMIT_TIMEOUT_MS, 'room for a proof in the limit');
        if ('problem' in held) {
          this.reportLackOfRoom(candidate, held.problem);
          return held;
        }
        return {
          commit: () => executeTimeout(() => held.commit(), SPEND_LIMIT_TIMEOUT_MS, 'record of what a proof can cost'),
          [Symbol.dispose]: () => held[Symbol.dispose](),
        };
      } catch (err) {
        void holding.then(
          late => 'problem' in late || late[Symbol.dispose](),
          () => {},
        );
        const problem = `it is not known what else is in flight: ${describeErrorWithoutUrls(err)}`;
        this.reportLackOfRoom(candidate, problem);
        return { problem };
      }
    };
    return { ...submission, spendLimit: { holdProofs }, isWholeEpoch: await this.isWholeEpoch(candidate) };
  }

  /** Returns whether a proof has all of an epoch that is over, whatever it was made for. False if that is not certain. */
  private async isWholeEpoch({ kind, epoch, fromCheckpoint, toCheckpoint }: PublishCandidate): Promise<boolean> {
    if (kind === 'full') {
      return true;
    }
    const { l2BlockSource } = this.deps;
    try {
      const checkpoints = (await l2BlockSource.isEpochComplete(epoch))
        ? await l2BlockSource.getCheckpointsData({ epoch })
        : [];
      const [first, last] = [checkpoints.at(0), checkpoints.at(-1)];
      return first?.checkpointNumber === fromCheckpoint && last?.checkpointNumber === toCheckpoint;
    } catch {
      return false;
    }
  }

  /** Logged once for each candidate, since it is tried again with each L1 block. */
  private reportLackOfRoom({ id, epoch, toCheckpoint }: PublishCandidate, problem: string): void {
    const context = { candidateId: id, epoch, toCheckpoint };
    const level = this.candidatesWithoutRoom.has(id) ? 'verbose' : 'warn';
    this.candidatesWithoutRoom.add(id);
    this.log[level](`Not signing a transaction with partial proof ${id} for now: ${problem}`, context);
  }

  private async runPublish(
    candidate: PublishCandidate,
    submitArgs: EpochProofSubmission,
    publisher: PublisherLike,
    revertLimit: RevertLimit | undefined,
  ): Promise<SubmitEpochProofResult | 'no-room'> {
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
      return await publisher.submitEpochProof(submitArgs, revertLimit);
    } catch (err) {
      if (err instanceof L1TxNotApprovedError) {
        return 'no-room';
      }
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
    this.candidatesWithoutRoom.delete(id);
    this.retriable.delete(id);
    clearTimeout(this.refused.get(id));
    this.refused.delete(id);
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
      const candidate = bucket.candidates.get(candidateId);
      if (candidate && this.hasOpenOffer(candidate)) {
        // The next L1 block says if it landed, and it expires then if not.
        return;
      }
      if (candidate) {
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

/** Returns whether a proof is of no use any more, since L1 has already proven all of its blocks. */
function isOvertaken({ kind, endBlock }: PublishCandidate, proven: BlockNumber): boolean {
  return kind === 'partial' && endBlock <= proven;
}

/** A session does not follow a transaction whose monitoring ended, so its proof counts as failed. */
function toOutcome(result: SubmitEpochProofResult): PublishOutcome {
  return result === 'unknown' ? 'failed' : result;
}
