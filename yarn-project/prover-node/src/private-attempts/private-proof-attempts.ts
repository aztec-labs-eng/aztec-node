import type { L1TxUtils } from '@aztec-labs/ethereum/l1-tx-utils';
import {
  type BundleTarget,
  type BundledTransactionState,
  type ExitPlanner,
  type IL1BundleStore,
  L1BundleJournal,
  type OfferShape,
  type PlannedBundle,
  type PlannedProof,
  type PlannedProposal,
  type PrivateTransport,
  type RecordedOffer,
  type SignedBundleTransaction,
  isSettledBundle,
} from '@aztec-labs/ethereum/private-bundles';
import type { ViemPublicClient } from '@aztec-labs/ethereum/types';
import { describeErrorWithoutUrls } from '@aztec-labs/ethereum/utils';
import { maxBigint } from '@aztec-labs/foundation/bigint';
import type { BlockNumber } from '@aztec-labs/foundation/branded-types';
import { compactArray, maxBy, unique } from '@aztec-labs/foundation/collection';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type Logger, createLogger } from '@aztec-labs/foundation/log';
import { SerialQueue } from '@aztec-labs/foundation/queue';
import { RunningPromise } from '@aztec-labs/foundation/running-promise';
import { type DateProvider, Timer, execWithSignal, executeTimeout } from '@aztec-labs/foundation/timer';
import { type TelemetryClient, getTelemetryClient } from '@aztec-labs/telemetry-client';
import { type Block, type Hex, size } from 'viem';

import { PrivateProofAttemptMetrics } from '../metrics.js';
import type { PendingProposalSource } from '../pending-proposals/pending-proposal.js';
import {
  type EpochProofSubmission,
  type PreparedEpochProof,
  type ProverNodePublisher,
  type RevertLimit,
  getProofPurpose,
  hasProofEvent,
  isApprovedWithMinimum,
} from '../prover-node-publisher.js';
import {
  type IPrivateProofAttemptStore,
  type PrivateProofAttempt,
  type PrivateProofProgress,
  getObligation,
  getProofId,
} from './attempt.js';

/**
 * How long the block of a slot can take to be seen. Until then, the last known block may not be the parent of the next.
 */
const MAX_BLOCK_DELAY_MS = 4_000;

/**
 * Time before its deadline at which the proof of a full epoch goes to the public pool, whatever is left to try in
 * private. It is enough for an ordinary transaction and its three speed-ups, one for each L1 slot, for one more slot to
 * mine the last one, and for all of it again if the first one runs out of gas.
 */
export const PUBLIC_RESERVE_MS = 2 * 60_000;

/** Most of the submission window that the reserve can take, since the one of some networks only lasts a few minutes. */
const MAX_RESERVE_SHARE = 1 / 4;

/** How many transactions of one proof L1 can charge for without having the proof. */
const MAX_SPENT_NONCES = { mandatory: 3, discretionary: 1 };

/** How often to look for a new L1 block, and while a proof waits for one that can come at any moment. */
const POLL_INTERVAL_MS = 4_000;
const DUE_BLOCK_POLL_INTERVAL_MS = 500;
/** How long a planner that was told to stop has to give the exits that it signed. */
const EXIT_HANDOVER_MS = 100;

/** Fee margin over the replacement of a private transaction, in hundredths, for the balance of its account. */
const REPLACEMENT_FEE_MARGIN = 125n;

/** Any proof that goes after a pending proposal, whatever its length. */
export const PROOF_WITH_PROPOSAL: OfferShape = { type: 'proof', dataBytes: 0, hasProposal: true };

/**
 * What can be done now with a proof:
 * - `offer`: offer it to private endpoints for the next L1 block.
 * - `send`: send it the ordinary way.
 * - `wait`: look again once {@link PrivateProofAttempts.onChange} says so.
 * - `give-up`: nothing more, since L1 already charged for too many transactions of it.
 */
export type PrivateProofStep = 'offer' | 'send' | 'wait' | 'give-up';

/** What an offer did. */
export type PrivateProofOfferResult =
  /** L1 has the proof from before. */
  | { type: 'already-submitted' }
  /** An endpoint may have it, whatever it answered. What became of it is known once its block is over. */
  | { type: 'offered' }
  /** It has no exits, and those without them go the ordinary way. */
  | { type: 'ordinary' }
  /** Nobody can have it. Another account may do better if this one lacks funds. */
  | { type: 'not-sent'; reason: string; lacksFunds?: boolean };

/** What became of an offer once L1 had its block. */
export type PrivateProofOutcome = 'published' | 'refused' | 'not-included' | 'reverted' | 'without-proof';

/** The proof to offer. */
export type PrivateProofRequest = {
  submission: EpochProofSubmission;
  /** Last L2 block of the proof. */
  endBlock: BlockNumber;
  /** Over an account that nothing else uses until the offer ends. */
  publisher: Pick<ProverNodePublisher, 'prepareEpochProof' | 'finishPreparedEpochProof' | 'l1TxUtils'>;
  /** Aborted when something else goes first. What was sent stays sent. */
  signal: AbortSignal;
  /** Aborted when something else waits for the end of this offer. The proof then goes with the exits that are signed. */
  hurry?: AbortSignal;
  /** Returns false once the proof must not be offered. Defaults to true. */
  isWanted?: () => boolean;
};

/** Where to offer proofs, and when. */
export type ProofOffers = {
  /** Takes proofs with exits. Unset if the node has no exits for them. */
  joint?: PrivateTransport;
  /** Take the proofs without exits of each class. Unset for a class that goes the ordinary way. */
  alone: { mandatory?: PrivateTransport; discretionary?: PrivateTransport };
  /** How many L1 blocks can go by without the proof of a full epoch before it goes to the public pool. At least one. */
  fullProofPublicAfterBlocks: number;
  /** Time before the slot of the target block at which a proof stops waiting for exits. */
  dispatchLeadMs: number;
  /** Most time that a proof waits for exits. */
  maxExitPlanningMs: number;
};

export type PrivateProofAttemptsDeps = {
  client: ViemPublicClient;
  l1ChainId: number;
  rollup: EthAddress;
  openAttemptStore: () => Promise<IPrivateProofAttemptStore>;
  openBundleStore: () => Promise<IL1BundleStore>;
  /** How to make new attempts. Without it, it only follows the earlier ones. */
  offers?: ProofOffers;
  /** Returns an account of the prover, or undefined if the node does not have it any more. */
  findAccount: (address: EthAddress) => L1TxUtils | undefined;
  /** Returns the time that L1 takes proofs of an epoch after it ends. */
  getSubmissionWindowMs: () => Promise<number>;
  config: { ethereumSlotDuration: number };
  dateProvider: DateProvider;
  telemetry?: TelemetryClient;
  log?: Logger;
  pollIntervalMs?: number;
};

/** An exit that is being prepared next to its proof. */
type ExitPlanning = {
  /** Waits until the planner is done, or for some time. Never throws. */
  wait(timeoutMs: number): Promise<void>;
  /** Stops the planner if it is not done, and returns the exits that are signed and can still be offered. Never throws. */
  finish(): Promise<SignedBundleTransaction[]>;
  /** Stops the planner. */
  stop(): void;
};

type L1Head = Pick<Block<bigint, false, 'latest'>, 'number' | 'hash' | 'timestamp'>;

/** Why a bundle that is ready cannot be sent. */
type OfferProblem = 'unwanted' | 'not-approved' | 'proposal-changed' | 'l1-moved' | 'l1-unknown' | 'too-late';

const PROPOSAL_CHANGED = 'the proposal that it needs is not pending any more';

const PROBLEM_REASONS: Record<OfferProblem, string> = {
  unwanted: 'something else goes first, or nobody wants it any more',
  'not-approved': 'its cost is not approved any more',
  'proposal-changed': PROPOSAL_CHANGED,
  'l1-moved': 'there is a new L1 block',
  'l1-unknown': 'L1 cannot be read',
  'too-late': 'there was no time left before the next L1 block',
};

/** An offer whose outcome was not counted yet. */
type OpenOffer = {
  attempt: PrivateProofAttempt;
  submission: EpochProofSubmission;
  publisher: PrivateProofRequest['publisher'];
  /** Without its data, since there can be many. */
  prepared: Pick<PreparedEpochProof, 'to' | 'gasLimit' | 'recordsProof'>;
  timer: Timer;
  context: object;
  /** Whether no endpoint took it. */
  isRefused: boolean;
  /** Whether it was already counted as a miss. It can still be mined. */
  isMissed: boolean;
};

/** What was read from disk when it started. */
type Journals = {
  bundles: L1BundleJournal;
  bundleStore: IL1BundleStore;
  attemptStore: IPrivateProofAttemptStore;
};

/**
 * Offers proofs to private endpoints, alone or in bundles with exits, for one L1 block at a time, and follows their
 * transactions until the nonces are used for good. The publishing service asks what to do with each proof whenever L1
 * changes, so this neither retries nor waits for a block by itself.
 *
 * All the offers of a proof have the same account and nonce while that is free, so L1 can only have one of them. The
 * account also replaces them with whatever it sends next to the public pool. This is set up again on each start, before
 * anything is published.
 */
export class PrivateProofAttempts {
  private readonly log: Logger;
  private readonly attempts = new Map<string, PrivateProofAttempt>();
  /** Whether the transaction of an attempt proved its checkpoints in the last L1 block it was seen in, by its ID. */
  private readonly seenIn = new Map<string, { blockHash: Hex; hasProof: boolean }>();
  /** What became of the transaction of each attempt that was ever offered, as of the last L1 block that was seen. */
  private states = new Map<string, BundledTransactionState>();
  private readonly progress = new Map<string, PrivateProofProgress>();
  private readonly offers = new Map<string, OpenOffer>();
  /** Requests to the endpoints that are not over, which only {@link stop} waits for. */
  private readonly deliveries = new Set<Promise<void>>();
  private readonly stopping = new AbortController();
  /** The block that each proof was last prepared for, so that a failure waits for something to change. */
  private readonly preparedFor = new Map<string, string>();
  /** Two at once could offer two proofs of the same epoch. */
  private isOffering = false;
  /** Keeps the reads of L1 from interleaving. */
  private readonly queue = new SerialQueue();
  private readonly poller: RunningPromise;
  private readonly pollIntervalMs: number;
  private journals: Journals | undefined;
  private head: L1Head | undefined;
  /** Since the last time that the head was read. */
  private readTimer = new Timer();
  /** The block that the listener was last told about. */
  private announcedTarget: string | undefined;
  private listener: () => void = () => {};
  private planner: ExitPlanner | undefined;
  private readonly metrics: PrivateProofAttemptMetrics;
  private lastSyncError: string | undefined;

  constructor(private readonly deps: PrivateProofAttemptsDeps) {
    this.log = deps.log ?? createLogger('prover-node:private-proof-attempts');
    this.metrics = new PrivateProofAttemptMetrics(deps.telemetry ?? getTelemetryClient());
    this.pollIntervalMs = deps.pollIntervalMs ?? POLL_INTERVAL_MS;
    const tickMs = Math.min(this.pollIntervalMs, DUE_BLOCK_POLL_INTERVAL_MS);
    this.poller = new RunningPromise(() => this.poll(), this.log, tickMs);
    this.queue.start();
  }

  /**
   * Reads what was pending, and ties it to its accounts. Has to end before anything is published. Throws if the journals
   * cannot be read, but not if L1 cannot.
   */
  public async start(): Promise<void> {
    this.journals = await this.openJournals();
    this.updateStates();
    this.tieAccounts();
    const lost = this.getUnusedAttempts().filter(({ sender }) => !this.deps.findAccount(sender));
    for (const { id, sender, nonce } of lost) {
      this.log.warn(`The prover does not have ${sender} any more, whose private proof can still be mined`, {
        id,
        nonce,
      });
    }
    await this.refresh();
    this.poller.start();
  }

  public async stop(): Promise<void> {
    this.stopping.abort();
    await this.poller.stop();
    await Promise.all(this.deliveries);
    await this.queue.end();
    await this.journals?.bundles.stop();
    await this.journals?.bundleStore.close();
    await this.journals?.attemptStore.close();
    this.journals = undefined;
  }

  /** Sets who prepares the exits. Until then, proofs are only offered without them. */
  public setExitPlanner(planner: ExitPlanner): void {
    this.planner = planner;
  }

  /**
   * Sets what to call after each new L1 block, and when the next one is late, since what can be done with a proof
   * changes.
   */
  public onChange(listener: () => void): void {
    this.listener = listener;
  }

  /** Returns the attempts whose transactions can still be mined, and whose accounts the node has. */
  public getPending(): PrivateProofAttempt[] {
    return this.getUnusedAttempts().filter(({ sender }) => this.deps.findAccount(sender) !== undefined);
  }

  /** Returns whether an attempt was offered for a block that L1 does not have yet, as far as it is known. */
  public isOpen({ id, targetBlockNumber }: PrivateProofAttempt): boolean {
    return this.getState(id)?.type === 'pending' && !(this.head && this.head.number >= targetBlockNumber);
  }

  /** Returns whether a proof was ever offered. */
  public wasOffered(submission: EpochProofSubmission): boolean {
    return this.getAttemptsOf(submission).length > 0;
  }

  /** Returns whether L1 has a proof thanks to an offer of this run. */
  public wasPublished(submission: EpochProofSubmission): boolean {
    return this.getAttemptsOf(submission).some(({ id, toCheckpoint }) => {
      const [state, seen] = [this.getState(id), this.seenIn.get(id)];
      const hasProof = state?.type === 'mined' && seen?.blockHash === state.blockHash && seen.hasProof;
      return hasProof && toCheckpoint === submission.toCheckpoint;
    });
  }

  /** Returns whether an L1 reorg took back the transaction of an attempt, or undefined once it cannot happen. */
  public wasTakenBack(attemptId: string): boolean | undefined {
    const state = this.getState(attemptId);
    return state && (state.type === 'mined' && state.irreversible ? undefined : state.type !== 'mined');
  }

  /**
   * Returns whether L1 lost a proof that it had after an attempt, or undefined once it cannot. A reorg can also move the
   * transaction to a block where it fails, or where it proves nothing. Throws if L1 cannot be read.
   * @param proof - The one of the attempt, or another one that could have used its nonce.
   * @param isOnL1 - Reads whether L1 has the proof, since the L1 node can lack the receipt of the transaction, and another
   *   transaction can have brought the proof.
   */
  public async wasProofLost(
    attemptId: string,
    proof: Pick<EpochProofSubmission, 'epochNumber' | 'toCheckpoint' | 'publicInputs'>,
    isOnL1: () => Promise<boolean>,
  ): Promise<boolean | undefined> {
    const state = this.getState(attemptId);
    const attempt = this.attempts.get(attemptId);
    if (!state || !attempt) {
      return undefined;
    }
    const isItsProof =
      attempt.toCheckpoint === proof.toCheckpoint &&
      attempt.obligation === toObligation(proof, attempt.isDiscretionary);
    if (state.type !== 'mined' || !isItsProof) {
      if (await isOnL1()) {
        return false;
      }
      // The read can be of a newer block, and whoever sends the proof again needs an account that is tied to it.
      await this.sync();
      return isItsProof ? this.wasTakenBack(attemptId) : true;
    }
    let seen = this.seenIn.get(attemptId);
    if (seen?.blockHash !== state.blockHash) {
      const { hash } = attempt;
      const receipt = await this.deps.client.getTransactionReceipt({ hash });
      if (receipt.blockHash !== state.blockHash) {
        throw new Error(`The receipt of private proof ${hash} is of another block`);
      }
      seen = { blockHash: receipt.blockHash, hasProof: hasProofEvent(this.deps.rollup, receipt, proof) };
      this.seenIn.set(attemptId, seen);
    }
    return seen.hasProof ? this.wasTakenBack(attemptId) : !(await isOnL1());
  }

  /**
   * Returns the ID of the attempt that offered a mandatory proof of the same epoch, if there is one, even if that proof
   * was shorter: the one that L1 has, or else the last one. L1 can have its transaction whatever is known of it, since
   * the L1 node can lack its receipt for a while.
   */
  public findOffered(
    proof: Pick<EpochProofSubmission, 'epochNumber' | 'toCheckpoint' | 'publicInputs'>,
  ): string | undefined {
    const obligation = toObligation(proof, false);
    const offered = [...this.attempts.values()].filter(
      attempt => attempt.obligation === obligation && this.isOfRollup(attempt) && this.getState(attempt.id),
    );
    const mined = offered.find(({ id }) => this.getState(id)?.type === 'mined');
    return (mined ?? maxBy(offered, ({ targetBlockNumber }) => Number(targetBlockNumber)))?.id;
  }

  /**
   * Returns the pending attempts of an epoch that a discretionary proof replaces, or undefined if it cannot replace one
   * of them, and so has to wait. It can replace discretionary ones of any length once their blocks are over. All have
   * to share the account and the nonce that it uses, so that L1 mines one of them at most.
   */
  public findReplaceable({
    epochNumber,
  }: Pick<EpochProofSubmission, 'epochNumber'>): PrivateProofAttempt[] | undefined {
    const pending = this.getPending().filter(({ epoch }) => epoch === epochNumber);
    const canReplace = pending.every(
      attempt =>
        this.isReplaceable(attempt) && attempt.nonce === pending[0].nonce && attempt.sender.equals(pending[0].sender),
    );
    return canReplace ? pending : undefined;
  }

  /** Returns the accounts of discretionary proofs that missed their blocks, which another proof can use. */
  public getReplaceableAccounts(): EthAddress[] {
    return this.getPending()
      .filter(attempt => this.isReplaceable(attempt))
      .map(({ sender }) => sender);
  }

  private isReplaceable(attempt: PrivateProofAttempt): boolean {
    return attempt.isDiscretionary && !this.isOpen(attempt);
  }

  /** Returns what can be done now with a proof that is ready. */
  public async getNextStep(submission: EpochProofSubmission): Promise<PrivateProofStep> {
    const { discretionary, pendingProposal } = submission;
    const wasPaidEnough = this.countSpentNonces(submission) >= getMaxSpentNonces(submission);
    if (!discretionary && wasPaidEnough) {
      return 'give-up';
    }
    // The transaction of an ordinary one replaces those of the epoch, so a mandatory proof does not wait for them.
    const isBlocked = discretionary ? wasPaidEnough || !this.findReplaceable(submission) : false;
    const isOrdinary = !this.hasTransportFor(submission) || (!discretionary && (await this.isForPublic(submission)));
    if (isOrdinary) {
      return isBlocked || pendingProposal ? 'wait' : 'send';
    }
    const target = this.head && this.chooseTarget(this.head);
    const canOffer =
      !isBlocked &&
      !this.hasOpenAttempt(submission) &&
      target !== undefined &&
      toMs(target.timestamp) < getDeadlineMs(submission) &&
      this.preparedFor.get(toPreparationKey(submission)) !== toTargetKey(target);
    return canOffer ? 'offer' : 'wait';
  }

  private hasOpenAttempt({ epochNumber }: EpochProofSubmission): boolean {
    return this.getPending().some(attempt => attempt.epoch === epochNumber && this.isOpen(attempt));
  }

  /** Whether the time of a proof is so close to its deadline that it only has time to go to the public pool. */
  public async isInReserve(deadline: Date | undefined): Promise<boolean> {
    return deadline !== undefined && (await this.getReserveStartMs(deadline)) <= this.deps.dateProvider.now();
  }

  private async getReserveStartMs(deadline: Date): Promise<number> {
    // The window of the network only makes the reserve shorter.
    const windowMs = await this.deps.getSubmissionWindowMs().catch(() => Infinity);
    return deadline.getTime() - Math.min(PUBLIC_RESERVE_MS, windowMs * MAX_RESERVE_SHARE);
  }

  /** Remembers that a mandatory proof goes to the public pool, before it does. Never throws. */
  public async markPublic(submission: EpochProofSubmission): Promise<void> {
    const progress = this.progress.get(toProofId(submission));
    if (progress?.isPublic) {
      return;
    }
    const { epochNumber: epoch, toCheckpoint } = submission;
    const attempts = this.getAttemptsOf(submission).length;
    if (attempts > 0 || progress?.firstBlockNumber !== undefined) {
      this.log.info(`Sending the proof of epoch ${epoch} to the public pool, since no private offer got it into L1`, {
        epoch,
        toCheckpoint,
        attempts,
        firstBlockNumber: progress?.firstBlockNumber,
      });
    }
    await this.updateProgress(submission, { isPublic: true });
  }

  /**
   * Limits the ordinary transactions of a mandatory proof that L1 charges for in vain, counting those of its offers.
   */
  public getRevertLimit(submission: EpochProofSubmission): RevertLimit {
    return {
      isReached: () => this.countSpentNonces(submission) >= getMaxSpentNonces(submission),
      add: ({ hasProof, ...used }) => {
        const before = this.progress.get(toProofId(submission))?.spentNonces ?? [];
        const nonce = toNonceKey(used);
        return this.updateProgress(
          submission,
          hasProof ? { provenNonce: nonce } : { spentNonces: unique([...before, nonce]) },
        );
      },
    };
  }

  /**
   * Returns how many nonces the transactions of a proof used without proving anything. One that was used by a
   * transaction that is not known counts, since L1 may have charged for it, unless that transaction is of another
   * proof.
   */
  private countSpentNonces(submission: EpochProofSubmission): number {
    const own = this.progress.get(toProofId(submission));
    const spent = new Set(own?.spentNonces);
    const attempts = this.getAttemptsOf(submission).map(attempt => ({ attempt, state: this.getState(attempt.id) }));
    if (attempts.some(({ state }) => state?.type === 'replaced')) {
      const others = [...this.progress.values()].filter(progress => progress !== own);
      const known = new Set(
        others.flatMap(({ spentNonces, provenNonce }) => compactArray([...spentNonces, provenNonce])),
      );
      this.attempts.forEach(attempt => {
        if (this.getState(attempt.id)?.type === 'mined') {
          known.add(toNonceKey(attempt));
        }
      });
      const replaced = attempts.filter(({ state }) => state?.type === 'replaced').map(({ attempt }) => attempt);
      replaced.map(toNonceKey).forEach(key => known.has(key) || spent.add(key));
    }
    for (const { attempt, state } of attempts) {
      if (state?.type === 'mined' && (state.status === 'reverted' || this.seenIn.get(attempt.id)?.hasProof === false)) {
        spent.add(toNonceKey(attempt));
      }
    }
    return spent.size;
  }

  private hasTransportFor(submission: EpochProofSubmission): boolean {
    const alone = this.getAloneTransport(submission);
    return submission.pendingProposal
      ? !!alone?.getEndpointsFor(PROOF_WITH_PROPOSAL).length
      : alone !== undefined || this.getJointTransport() !== undefined;
  }

  /**
   * Returns whether a mandatory proof cannot be offered in private any more, which only the one of a full epoch gets
   * to.
   */
  private async isForPublic(submission: EpochProofSubmission): Promise<boolean> {
    const progress = this.progress.get(toProofId(submission));
    if (progress?.isPublic) {
      return true;
    }
    if (submission.kind !== 'full') {
      return false;
    }
    const obligation = toObligation(submission, false);
    const hadOnlyOffer = [...this.attempts.values()].some(
      attempt => attempt.obligation === obligation && !attempt.proofId && this.isOfRollup(attempt),
    );
    if (hadOnlyOffer || (await this.isInReserve(submission.deadline))) {
      return true;
    }
    let firstBlockNumber = progress?.firstBlockNumber;
    if (firstBlockNumber === undefined) {
      // The last one that was seen can be some blocks behind, and none of those counts.
      await this.refresh();
    }
    if (!this.head) {
      return false;
    }
    if (firstBlockNumber === undefined) {
      // One that waits for the block of another offer of its epoch can only be offered for the one after it.
      firstBlockNumber = this.head.number + (this.hasOpenAttempt(submission) ? 2n : 1n);
      await this.updateProgress(submission, { firstBlockNumber });
    }
    return this.head.number >= firstBlockNumber + BigInt(this.deps.offers!.fullProofPublicAfterBlocks) - 1n;
  }

  /** Saves what changed of a mandatory proof. If it cannot be written, it is only known until the node stops. */
  private async updateProgress(
    submission: EpochProofSubmission,
    changes: Partial<Pick<PrivateProofProgress, 'firstBlockNumber' | 'isPublic' | 'spentNonces' | 'provenNonce'>>,
  ): Promise<void> {
    const { l1ChainId, rollup } = this.deps;
    const proofId = toProofId(submission);
    const deadlineMs = getDeadlineMs(submission);
    const progress = {
      proofId,
      l1ChainId,
      rollup,
      deadlineMs,
      spentNonces: [],
      ...this.progress.get(proofId),
      ...changes,
    };
    this.progress.set(proofId, progress);
    try {
      await this.journals!.attemptStore.saveProgress(progress);
    } catch (err) {
      this.log.error(`Cannot save the progress of a proof: ${describeErrorWithoutUrls(err)}`, undefined, { proofId });
    }
  }

  /**
   * Offers a proof for the next L1 block, with the exits that there are, and returns once the endpoints can have it.
   * Never throws. The account of the publisher stays tied to the proof afterwards, for as long as the transaction can
   * be mined.
   */
  public async offer(request: PrivateProofRequest): Promise<PrivateProofOfferResult> {
    const { epochNumber: epoch, fromCheckpoint, toCheckpoint } = request.submission;
    const context = { epoch, fromCheckpoint, toCheckpoint, sender: request.publisher.l1TxUtils.getSenderAddress() };
    if (this.isOffering) {
      return { type: 'not-sent', reason: 'another proof is being offered' };
    }
    this.isOffering = true;
    let result: PrivateProofOfferResult;
    try {
      result = await this.tryOffer(request, context);
    } catch (err) {
      result = { type: 'not-sent', reason: describeErrorWithoutUrls(err) };
    } finally {
      this.isOffering = false;
    }
    if (result.type === 'not-sent' || result.type === 'already-submitted') {
      this.metrics.recordOutcome(result.type);
    }
    this.log.info(`Private offer of the proof of epoch ${epoch}: ${result.type}`, { ...context, ...result });
    return result;
  }

  private async tryOffer(request: PrivateProofRequest, context: object): Promise<PrivateProofOfferResult> {
    const { rollup, l1ChainId, dateProvider, offers } = this.deps;
    const { submission, endBlock, publisher } = request;
    const {
      epochNumber: epoch,
      kind,
      fromCheckpoint,
      toCheckpoint,
      discretionary,
      publicInputs,
      pendingProposal,
    } = submission;
    const { bundles, attemptStore } = this.journals!;
    const { l1TxUtils } = publisher;
    const target = this.chooseTarget(await this.sync());
    if (!offers || !target) {
      return { type: 'not-sent', reason: offers ? 'the next L1 block can come at any moment' : 'offers are off' };
    }
    this.preparedFor.set(toPreparationKey(submission), toTargetKey(target));
    const targetTimeMs = toMs(target.timestamp);
    const getTimeLeft = () => targetTimeMs - dateProvider.now();
    const timer = new Timer();
    const notSent = (problem: OfferProblem) => ({ type: 'not-sent' as const, reason: PROBLEM_REASONS[problem] });

    const prepared = await publisher.prepareEpochProof(submission, target);
    if (prepared === 'already-submitted') {
      return { type: prepared };
    }
    const { to, data, gasLimit, recordsProof, minimumNew } = prepared;
    const nonce = await l1TxUtils.getIdleNonce();
    if (nonce === undefined) {
      return { type: 'not-sent', reason: 'the account has a pending transaction' };
    }
    const sender = l1TxUtils.getSenderAddress();
    // With any other nonce, L1 could mine this proof after one of those.
    const replaced = this.getPending().filter(attempt => attempt.epoch === epoch);
    const canReplace = replaced.every(attempt => {
      const isSame = attempt.nonce === nonce && attempt.sender.equals(sender);
      return !this.isOpen(attempt) && (attempt.isDiscretionary ? isSame || !discretionary : isSame && !discretionary);
    });
    if (!canReplace) {
      return { type: 'not-sent', reason: 'another proof of its epoch can still be mined' };
    }
    const feesPerGas = await l1TxUtils.getFeesPerGas();
    let required = gasLimit * feesPerGas.maxFeePerGas;
    if (kind === 'full') {
      // Throws if the fee cap leaves no room for the ordinary transaction to replace this one, and the ones before.
      const signed = this.getPending().filter(attempt => attempt.nonce === nonce && attempt.sender.equals(sender));
      const replacement = await l1TxUtils.getFeesPerGas({}, false, 1, getHighestFees([feesPerGas, ...signed]));
      required = (gasLimit * replacement.maxFeePerGas * REPLACEMENT_FEE_MARGIN) / 100n;
    }
    if ((await l1TxUtils.getSenderBalance()) < required) {
      const reason = 'the account cannot pay for it, and for what may have to replace it';
      return { type: 'not-sent', reason, lacksFunds: true };
    }
    const { maxFeePerGas, maxPriorityFeePerGas } = feesPerGas;
    const { feeAssetPriceModifier } = pendingProposal?.proposal ?? {};
    const cost = { gasLimit, maxFeePerGas, recordsProof, feeAssetPriceModifier };
    if (discretionary && !(await isApprovedWithMinimum(discretionary, cost, minimumNew))) {
      return { type: 'not-sent', reason: 'its cost was not approved' };
    }

    // Before anyone signs, so that nothing is signed that no endpoint can have.
    const alone = this.getAloneTransport(submission);
    const joint = this.getJointTransport();
    const shape = { type: 'proof' as const, dataBytes: size(data), hasProposal: pendingProposal !== undefined };
    const aloneIds = alone?.getEndpointsFor(shape) ?? [];
    const jointIds = joint?.getEndpointsFor({ ...shape, hasExits: true }) ?? [];
    if (aloneIds.length === 0 && jointIds.length === 0) {
      return alone ? { type: 'not-sent', reason: 'no endpoint can take it' } : { type: 'ordinary' };
    }
    const id = crypto.randomUUID();
    const fees = { maxFeePerGas, maxPriorityFeePerGas };
    const endArchiveRoot = publicInputs.endArchiveRoot;
    if (isAbandoned(request) || getTimeLeft() <= 0) {
      return notSent(isAbandoned(request) ? 'unwanted' : 'too-late');
    }
    const planUntilMs = await this.getPlanningDeadlineMs(submission, targetTimeMs, offers);
    const planning =
      jointIds.length > 0
        ? this.startPlanning(
            { epoch, fromCheckpoint, toCheckpoint, endArchiveRoot, sender, to, data, gasLimit, ...fees },
            { id, endpointIds: jointIds, target, proposal: pendingProposal && toPlannedProposal(pendingProposal) },
            request,
          )
        : undefined;
    const sign = () => l1TxUtils.signWithoutSending({ to, data }, { nonce, gasLimit, ...fees });
    let exits: SignedBundleTransaction[] = [];
    let signed: { hash: Hex; serializedTransaction: Hex };
    try {
      // Nothing that happens during the wait changes what a mandatory proof costs, so its signer does not add to it.
      const signing = discretionary ? undefined : sign();
      await Promise.all([signing, planning?.wait(planUntilMs - dateProvider.now())]);
      if (discretionary && planning && !(await isApprovedWithMinimum(discretionary, cost, minimumNew))) {
        return { type: 'not-sent', reason: 'its cost was not approved after the wait for exits' };
      }
      if (isAbandoned(request)) {
        return notSent('unwanted');
      }
      if (pendingProposal && !(await pendingProposal.isPending())) {
        return notSent('proposal-changed');
      }
      signed = await (signing ?? sign());
      const { hash: headHash } = await this.sync();
      const isMoved = headHash !== target.parent.hash;
      if (isAbandoned(request) || isMoved || getTimeLeft() <= 0) {
        return notSent(isMoved ? 'l1-moved' : isAbandoned(request) ? 'unwanted' : 'too-late');
      }
      exits = (await planning?.finish()) ?? [];
    } finally {
      planning?.stop();
    }
    const { hash, serializedTransaction } = signed;
    const transport = exits.length > 0 ? joint : alone;
    const endpointIds = exits.length > 0 ? jointIds : aloneIds;
    if (!transport || endpointIds.length === 0) {
      return alone ? { type: 'not-sent', reason: 'there is no exit for it' } : { type: 'ordinary' };
    }

    const attempt: PrivateProofAttempt = {
      id,
      l1ChainId,
      rollup,
      obligation: toObligation(submission, discretionary !== undefined),
      proofId: toProofId(submission),
      epoch,
      isDiscretionary: discretionary !== undefined,
      hasProposal: pendingProposal && true,
      minimumNew,
      toCheckpoint,
      endBlock,
      sender,
      nonce,
      hash,
      ...fees,
      targetBlockNumber: target.number,
      deadlineMs: getDeadlineMs(submission),
    };
    await attemptStore.save(attempt);
    this.attempts.set(id, attempt);

    let recorded: RecordedOffer;
    try {
      recorded = await bundles.record({
        id,
        endpointIds,
        targetBlockNumber: target.number,
        parent: target.parent,
        proof: { serializedTransaction, isRecorded: expected => this.isRecorded(expected) },
        exits,
        proposal: pendingProposal?.proposal.serializedTransaction,
      });
    } catch (err) {
      const reason = `its bundle was not recorded: ${describeErrorWithoutUrls(err)}`;
      this.log.warn(`Not offering a private proof, since ${reason}`, { ...context, id });
      return { type: 'not-sent', reason };
    }
    this.updateStates();

    // Signing and saving took time. Nobody has the transactions until this passes.
    const problem = await this.findProblem(target, request, () =>
      discretionary ? isApprovedWithMinimum(discretionary, cost, minimumNew) : Promise.resolve(true),
    );
    if (problem) {
      return (await this.tryDiscard(id, recorded)) ? notSent(problem) : { type: 'offered' };
    }
    this.tieAccounts();
    const channel = exits.length > 0 || pendingProposal ? 'bundle' : 'private';
    l1TxUtils.reportPrivate({ hash, nonce, channel, purpose: getProofPurpose(submission) });
    this.offers.set(id, {
      attempt,
      submission,
      publisher,
      prepared: { to, gasLimit, recordsProof },
      timer,
      context,
      isRefused: false,
      isMissed: false,
    });
    // An endpoint that does not answer must not hide that its block has the proof, or that it was mined without it.
    const delivery = this.deliver(attempt, recorded, transport, targetTimeMs, context);
    this.deliveries.add(delivery);
    void delivery.finally(() => this.deliveries.delete(delivery));
    return { type: 'offered' };
  }

  /** Returns until when an offer waits for its exits. */
  private async getPlanningDeadlineMs(
    { kind, deadline }: EpochProofSubmission,
    targetTimeMs: number,
    { maxExitPlanningMs, dispatchLeadMs }: ProofOffers,
  ): Promise<number> {
    // The time in which the proof of a full epoch goes to the public pool is not for exits.
    const reserveStartMs = kind === 'full' && deadline ? await this.getReserveStartMs(deadline) : Infinity;
    const nowMs = this.deps.dateProvider.now();
    return Math.floor(Math.min(nowMs + maxExitPlanningMs, targetTimeMs - dispatchLeadMs, reserveStartMs));
  }

  /** Gives an offer to its endpoints, and forgets it if none of them can have it. Never throws. */
  private async deliver(
    { id, epoch, hash, nonce, targetBlockNumber }: PrivateProofAttempt,
    recorded: RecordedOffer,
    transport: PrivateTransport,
    targetTimeMs: number,
    context: object,
  ): Promise<void> {
    const delivery = await transport.submit(recorded, { targetTimeMs, signal: this.stopping.signal });
    const { endpointIds } = recorded.offer;
    this.log.info(`Offered the proof of epoch ${epoch} to ${endpointIds.join(', ')}: ${delivery.status}`, {
      ...context,
      ...delivery,
      id,
      hash,
      nonce,
      targetBlockNumber,
    });
    if (delivery.status !== 'refused') {
      return;
    }
    const offer = this.offers.get(id);
    if (offer) {
      offer.isRefused = true;
    }
    // The transport makes its own checks, and nobody has the transactions if those fail.
    if (!recorded.wasOffered && (await this.tryDiscard(id, recorded))) {
      this.offers.delete(id);
      this.listener();
    }
  }

  /** Returns why a bundle that is ready cannot be sent, or undefined if it can. Never throws. */
  private async findProblem(
    { parent, timestamp }: BundleTarget,
    request: PrivateProofRequest,
    isApproved: () => Promise<boolean>,
  ): Promise<OfferProblem | undefined> {
    const { pendingProposal } = request.submission;
    try {
      if (!(await isApproved())) {
        return 'not-approved';
      }
      if (pendingProposal && !(await pendingProposal.isPending())) {
        return 'proposal-changed';
      }
      // Last, since it is what changes most often.
      const { hash } = await this.sync();
      if (hash !== parent.hash) {
        return 'l1-moved';
      }
    } catch (err) {
      this.log.warn(`Cannot check a private proof before sending it: ${describeErrorWithoutUrls(err)}`);
      return 'l1-unknown';
    }
    if (isAbandoned(request)) {
      return 'unwanted';
    }
    return toMs(timestamp) - this.deps.dateProvider.now() <= 0 ? 'too-late' : undefined;
  }

  /**
   * Forgets an attempt that was recorded and not sent, so that its proof does not wait for it. Returns false if that
   * is not certain or cannot be saved, and then it goes on counting as one that was sent. Never throws.
   */
  private async tryDiscard(id: string, recorded: RecordedOffer): Promise<boolean> {
    const { bundles, attemptStore } = this.journals!;
    try {
      await bundles.discard(recorded);
      await attemptStore.delete([id]);
      // A sync can have tied the account already.
      const { sender } = this.attempts.get(id)!;
      this.attempts.delete(id);
      this.updateStates();
      this.deps.findAccount(sender)?.setPrivateTransaction(undefined);
      return true;
    } catch (err) {
      this.log.warn(`Cannot forget a private proof that was not sent: ${describeErrorWithoutUrls(err)}`, { id });
      return false;
    } finally {
      this.tieAccounts();
    }
  }

  /** Returns where a proof without exits goes, or undefined if it goes the ordinary way. */
  private getAloneTransport({ discretionary }: EpochProofSubmission): PrivateTransport | undefined {
    const { mandatory, discretionary: optional } = this.deps.offers?.alone ?? {};
    return discretionary ? optional : mandatory;
  }

  /** Returns where proofs with exits go, or undefined while nobody prepares any. */
  private getJointTransport(): PrivateTransport | undefined {
    return this.planner && this.deps.offers?.joint;
  }

  /** Starts preparing the exits of a proof, which nothing waits for unless the caller does. */
  private startPlanning(
    proof: PlannedProof,
    bundle: PlannedBundle,
    { signal: abandoned, hurry }: Pick<PrivateProofRequest, 'signal' | 'hurry'>,
  ): ExitPlanning {
    const { dateProvider } = this.deps;
    const controller = new AbortController();
    const signal = AbortSignal.any([abandoned, controller.signal]);
    let exits: SignedBundleTransaction[] = [];
    const plan = async () => {
      try {
        exits = (await this.planner?.planExits(proof, bundle, signal)) ?? [];
      } catch (err) {
        if (!signal.aborted) {
          this.log.warn(`There is no exit for a proof: ${describeErrorWithoutUrls(err)}`, { bundleId: bundle.id });
        }
      }
    };
    const done = plan();
    return {
      wait: async timeoutMs => {
        if (timeoutMs <= 0) {
          return;
        }
        const wait = (timeout: AbortSignal) =>
          execWithSignal(() => done, AbortSignal.any(compactArray([abandoned, hurry, timeout])));
        await executeTimeout(wait, timeoutMs, 'planning the exits of a proof').catch(() => {
          this.log.verbose(`Not waiting longer for the exits of a proof`, { bundleId: bundle.id, timeoutMs });
        });
      },
      finish: async () => {
        controller.abort();
        // A planner answers at once after this. One that does not must not hold up the proof.
        await executeTimeout(signal => execWithSignal(() => done, signal), EXIT_HANDOVER_MS).catch(() => {});
        return exits.filter(({ validUntilMs = Infinity }) => validUntilMs > dateProvider.now());
      },
      stop: () => controller.abort(),
    };
  }

  /**
   * Returns the block after the last one, however close its slot is. Returns undefined if a slot just started, since it can
   * already have a block that this L1 node has not seen.
   */
  private chooseTarget({ number, hash, timestamp }: L1Head): BundleTarget | undefined {
    const slotMs = this.deps.config.ethereumSlotDuration * 1000;
    const elapsedMs = Math.max(0, this.deps.dateProvider.now() - Number(timestamp) * 1000);
    const slots = Math.floor(elapsedMs / slotMs);
    const elapsedInSlotMs = elapsedMs - slots * slotMs;
    if (slots > 0 && elapsedInSlotMs < MAX_BLOCK_DELAY_MS) {
      return undefined;
    }
    const next = timestamp + BigInt(this.deps.config.ethereumSlotDuration) * BigInt(slots + 1);
    return { number: number + 1n, timestamp: next, parent: { number, hash } };
  }

  private async openJournals(): Promise<Journals> {
    const { client, l1ChainId, openAttemptStore, openBundleStore } = this.deps;
    const attemptStore = await openAttemptStore();
    let bundleStore: IL1BundleStore | undefined;
    try {
      const stored = await attemptStore.load();
      const progress = await attemptStore.loadProgress();
      bundleStore = await openBundleStore();
      const bundles = await L1BundleJournal.open({ client, store: bundleStore, l1ChainId });
      stored
        .filter(attempt => attempt.l1ChainId === l1ChainId)
        .forEach(attempt => this.attempts.set(attempt.id, attempt));
      progress
        .filter(proof => proof.l1ChainId === l1ChainId && this.isOfRollup(proof))
        .forEach(proof => this.progress.set(proof.proofId, proof));
      return { attemptStore, bundleStore, bundles };
    } catch (err) {
      await bundleStore?.close();
      await attemptStore.close();
      throw err;
    }
  }

  /**
   * Reads the last L1 block now, so that what this says is as of that one. Never throws, but L1 may not be readable.
   */
  public async refresh(): Promise<void> {
    try {
      await this.sync();
    } catch (err) {
      this.logSyncError(err);
    }
  }

  private async poll(): Promise<void> {
    // The next block can come at any moment, and a proof waits for it.
    const isDue = this.head && !this.chooseTarget(this.head) && this.getUnusedAttempts().length > 0;
    if (!this.head || isDue || this.readTimer.ms() >= this.pollIntervalMs) {
      await this.refresh();
    }
    // Without a new block, the time of the next one changes. Whatever was not sent can go then.
    const target = this.head && this.chooseTarget(this.head);
    if (target && toTargetKey(target) !== this.announcedTarget) {
      this.announce(target);
    }
  }

  private announce(target: BundleTarget | undefined): void {
    this.announcedTarget = target && toTargetKey(target);
    this.listener();
  }

  /** Reads the last L1 block, and what became of every attempt if it is a new one. Throws if L1 cannot be read. */
  private sync(): Promise<L1Head> {
    return this.queue.put(async () => {
      const { number, hash, timestamp } = await this.deps.client.getBlock({
        blockTag: 'latest',
        includeTransactions: false,
      });
      this.readTimer = new Timer();
      if (hash !== this.head?.hash) {
        const { applied } = await this.journals!.bundles.reconcile({ number, hash });
        if (!applied) {
          throw new Error(`L1 block ${number} is before one that was seen`);
        }
        this.head = { number, hash, timestamp };
        this.preparedFor.clear();
        this.updateStates();
        this.tieAccounts();
        await this.countOutcomes();
        await this.forgetSettled();
        // Whoever asked for the sync can be working on what it knew of the block before.
        this.announce(this.chooseTarget(this.head));
      }
      this.lastSyncError = undefined;
      return { number, hash, timestamp };
    });
  }

  /** Counts what became of the offers of this run, and does what is left to do after a proof is on L1. */
  private async countOutcomes(): Promise<void> {
    for (const [id, offer] of Array.from(this.offers)) {
      const state = this.getState(id);
      if (state?.type === 'mined') {
        await this.countMined(id, offer, state.blockHash);
      } else if (!offer.isMissed && !this.isOpen(offer.attempt)) {
        offer.isMissed = true;
        const { attempt, context, isRefused } = offer;
        const outcome = isRefused ? 'refused' : 'not-included';
        this.metrics.recordOutcome(outcome);
        this.log.info(`The proof of epoch ${attempt.epoch} missed L1 block ${attempt.targetBlockNumber}: ${outcome}`, {
          ...context,
          id,
          targetBlockNumber: attempt.targetBlockNumber,
        });
      }
    }
  }

  /** Never throws. If the receipt cannot be read, it is left for the next block. */
  private async countMined(id: string, offer: OpenOffer, blockHash: Hex): Promise<void> {
    const { attempt, submission, publisher, prepared, timer, context } = offer;
    const { hash } = attempt;
    try {
      const receipt = await this.deps.client.getTransactionReceipt({ hash });
      if (receipt.blockHash !== blockHash) {
        throw new Error('it is of another block');
      }
      const result = await publisher.finishPreparedEpochProof(submission, prepared, receipt, timer.ms(), context);
      this.seenIn.set(id, { blockHash, hasProof: result === 'published' });
      this.offers.delete(id);
      this.metrics.recordOutcome(result === 'failed' ? 'reverted' : result);
    } catch (err) {
      this.log.warn(`Cannot read the receipt of a private proof: ${describeErrorWithoutUrls(err)}`, {
        ...context,
        hash,
      });
    }
  }

  private logSyncError(err: unknown): undefined {
    const message = describeErrorWithoutUrls(err);
    if (message !== this.lastSyncError) {
      this.log.warn(`Cannot tell what became of the private attempts of proofs. Will keep trying: ${message}`);
    }
    this.lastSyncError = message;
  }

  /** Makes each account replace the transactions with its next nonce that can still be mined, if it has any. */
  private tieAccounts(): void {
    const unused = this.getUnusedAttempts();
    for (const { sender } of this.attempts.values()) {
      const pending = unused.filter(attempt => attempt.sender.equals(sender));
      const nonce = Math.min(...pending.map(attempt => attempt.nonce));
      const next = pending.filter(attempt => attempt.nonce === nonce);
      this.deps
        .findAccount(sender)
        ?.setPrivateTransaction(next.length > 0 ? { nonce, feesPerGas: getHighestFees(next) } : undefined);
    }
  }

  /** Deletes the bundles that nothing can change any more, and the attempts whose epoch cannot get proofs. */
  private async forgetSettled(): Promise<void> {
    const { bundles, attemptStore } = this.journals!;
    const settled = bundles.getBundles().filter(isSettledBundle);
    const now = this.deps.dateProvider.now();
    // The bundles go after the end of the window, so that a service that asks for the state of an attempt can find it.
    const unsettled = new Set(bundles.getBundles().flatMap(b => (isSettledBundle(b) ? [] : [b.id])));
    const over = [...this.attempts.values()].filter(({ id, deadlineMs }) => deadlineMs <= now && !unsettled.has(id));
    if (over.length > 0) {
      const ids = over.map(({ id }) => id);
      await bundles.forget(ids);
      await attemptStore.delete(ids);
      for (const id of ids) {
        this.attempts.delete(id);
        this.seenIn.delete(id);
        this.offers.delete(id);
      }
      this.updateStates();
    }
    const ended = [...this.progress.values()].filter(({ deadlineMs }) => deadlineMs <= now);
    if (ended.length > 0) {
      await attemptStore.deleteProgress(ended);
      ended.forEach(({ proofId }) => this.progress.delete(proofId));
    }
    const orphans = settled.filter(({ id }) => !this.attempts.has(id)).map(({ id }) => id);
    if (orphans.length > 0) {
      await bundles.forget(orphans);
    }
  }

  private isRecorded(expected: { hash: string; bundleId: string; targetBlockNumber: bigint }): boolean {
    const attempt = this.attempts.get(expected.bundleId);
    return attempt?.hash === expected.hash && attempt.targetBlockNumber === expected.targetBlockNumber;
  }

  private isOfRollup({ rollup }: { rollup: EthAddress }): boolean {
    return rollup.equals(this.deps.rollup);
  }

  private getAttemptsOf(submission: EpochProofSubmission): PrivateProofAttempt[] {
    const proofId = toProofId(submission);
    return [...this.attempts.values()].filter(attempt => attempt.proofId === proofId && this.isOfRollup(attempt));
  }

  private getUnusedAttempts(): PrivateProofAttempt[] {
    return [...this.attempts.values()].filter(({ id }) => this.getState(id)?.type === 'pending');
  }

  /** Returns what became of the transaction of an attempt, or undefined if it was never offered or is long over. */
  private getState(attemptId: string): BundledTransactionState | undefined {
    return this.states.get(attemptId);
  }

  /** Has to be called after each change to the journal of bundles. */
  private updateStates(): void {
    const bundles = this.journals?.bundles.getBundles() ?? [];
    this.states = new Map(bundles.map(({ id, transactions }) => [id, transactions[0].state]));
  }
}

/** Returns the highest of each of the two fees. A transaction that replaces one with both replaces all of them. */
function getHighestFees(
  fees: Pick<PrivateProofAttempt, 'maxFeePerGas' | 'maxPriorityFeePerGas'>[],
): Pick<PrivateProofAttempt, 'maxFeePerGas' | 'maxPriorityFeePerGas'> {
  return {
    maxFeePerGas: maxBigint(...fees.map(({ maxFeePerGas }) => maxFeePerGas)),
    maxPriorityFeePerGas: maxBigint(...fees.map(({ maxPriorityFeePerGas }) => maxPriorityFeePerGas)),
  };
}

/** Returns whether an attempt has to end if its proof was not offered yet. */
function isAbandoned({ signal, isWanted }: Pick<PrivateProofRequest, 'signal' | 'isWanted'>): boolean {
  return signal.aborted || isWanted?.() === false;
}

/** Leaves out the signed bytes, since a planner only simulates. */
function toPlannedProposal({ proposal }: PendingProposalSource): PlannedProposal {
  const { sender, call, feeAssetPriceModifier } = proposal;
  return { sender, ...call, feeAssetPriceModifier };
}

function toObligation(
  {
    epochNumber,
    toCheckpoint,
    publicInputs,
    pendingProposal,
  }: Pick<EpochProofSubmission, 'epochNumber' | 'toCheckpoint' | 'publicInputs' | 'pendingProposal'>,
  isDiscretionary: boolean,
): string {
  const { endArchiveRoot } = publicInputs;
  const hasProposal = pendingProposal !== undefined;
  return getObligation({ epoch: epochNumber, toCheckpoint, endArchiveRoot, isDiscretionary, hasProposal });
}

/** Returns which proof a submission is. See {@link getProofId}. */
function toProofId({ epochNumber, kind, toCheckpoint, publicInputs, discretionary }: EpochProofSubmission): string {
  const { endArchiveRoot } = publicInputs;
  return getProofId({ epoch: epochNumber, kind, toCheckpoint, endArchiveRoot, isDiscretionary: !!discretionary });
}

/** A proof behind a proposal is prepared on its own. */
function toPreparationKey(submission: EpochProofSubmission): string {
  return `${toProofId(submission)}:${submission.pendingProposal?.proposal.hash ?? ''}`;
}

function toTargetKey({ parent, timestamp }: BundleTarget): string {
  return `${parent.hash}:${timestamp}`;
}

function toNonceKey({ sender, nonce }: Pick<PrivateProofAttempt, 'sender' | 'nonce'>): string {
  return `${sender}:${nonce}`;
}

function toMs(timestamp: bigint): number {
  return Number(timestamp) * 1000;
}

function getDeadlineMs({ deadline }: Pick<EpochProofSubmission, 'deadline'>): number {
  return deadline?.getTime() ?? Number.MAX_SAFE_INTEGER;
}

function getMaxSpentNonces({ discretionary }: Pick<EpochProofSubmission, 'discretionary'>): number {
  return discretionary ? MAX_SPENT_NONCES.discretionary : MAX_SPENT_NONCES.mandatory;
}
