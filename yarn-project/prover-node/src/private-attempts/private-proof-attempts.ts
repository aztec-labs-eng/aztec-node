import type { FeesPerGas, L1TxUtils } from '@aztec-labs/ethereum/l1-tx-utils';
import {
  type BundleTarget,
  type BundledTransaction,
  type BundledTransactionState,
  type ExitPlanner,
  type GuardedProofPlan,
  type IL1BundleStore,
  L1BundleJournal,
  type OfferShape,
  type PlannedBundle,
  type PlannedCall,
  type PlannedProof,
  type PlannedProposal,
  type PrivateTransport,
  type RecordedOffer,
  type SignedBundleTransaction,
  getOfferDeliveryStage,
  isGuardedBundle,
  isSettledBundle,
} from '@aztec-labs/ethereum/private-bundles';
import type { ViemPublicClient } from '@aztec-labs/ethereum/types';
import { describeErrorWithoutUrls } from '@aztec-labs/ethereum/utils';
import { maxBigint } from '@aztec-labs/foundation/bigint';
import type { BlockNumber } from '@aztec-labs/foundation/branded-types';
import { compactArray, maxBy, partition, unique, uniqueBy } from '@aztec-labs/foundation/collection';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type Logger, createLogger } from '@aztec-labs/foundation/log';
import { SerialQueue } from '@aztec-labs/foundation/queue';
import { RunningPromise } from '@aztec-labs/foundation/running-promise';
import { type DateProvider, Timer, execWithSignal, executeTimeout } from '@aztec-labs/foundation/timer';
import type { HeldProofSpend, NonceSpend } from '@aztec-labs/stdlib/interfaces/server';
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
  getSpendLimit,
  hasProofEvent,
  isApprovedOnTerms,
} from '../prover-node-publisher.js';
import {
  type GuardedProofSplit,
  type IPrivateProofAttemptStore,
  type PrivateProofAttempt,
  type PrivateProofProgress,
  getFullProofId,
  getObligation,
  getProofId,
} from './attempt.js';
import { getGuardedOutcome } from './guarded-outcome.js';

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
  /**
   * Nobody can have it. Another account may do better if this one lacks funds. With `lacksRoom`, what it can cost does not
   * fit in what the operator accepts to have in flight.
   */
  | { type: 'not-sent'; reason: string; lacksFunds?: boolean; lacksRoom?: boolean };

/**
 * What became of an offer once L1 had its block. With `split`, L1 has some of a proof that needed its exits and not all,
 * and the same offer also counts as one of the others.
 */
export type PrivateProofOutcome = 'published' | 'refused' | 'not-included' | 'reverted' | 'without-proof' | 'split';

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
  /**
   * Whether the operator chose to run without proofs that need their exits. That lets them go again in a later run, after
   * L1 had one without its exits.
   */
  clearsSplits?: boolean;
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
type OfferProblem =
  | 'unwanted'
  | 'not-approved'
  | 'proposal-changed'
  | 'guarded-stopped'
  | 'l1-moved'
  | 'l1-unknown'
  | 'not-recorded'
  | 'too-late';

const PROPOSAL_CHANGED = 'the proposal that it needs is not pending any more';

const PROBLEM_REASONS: Record<OfferProblem, string> = {
  unwanted: 'something else goes first, or nobody wants it any more',
  'not-approved': 'its cost is not approved any more',
  'proposal-changed': PROPOSAL_CHANGED,
  'l1-moved': 'there is a new L1 block',
  'l1-unknown': 'L1 cannot be read',
  'not-recorded': 'what it can cost could not be recorded',
  'too-late': 'there was no time left before the next L1 block',
  'guarded-stopped': 'the outcome of another proof that needed its exits is not known, or L1 had it without them',
};

function notSent(problem: OfferProblem): PrivateProofOfferResult {
  return { type: 'not-sent', reason: PROBLEM_REASONS[problem] };
}

/** An offer before anything of it is signed. */
type OfferDraft = {
  /** Of the bundle, and of the attempt. */
  id: string;
  request: PrivateProofRequest;
  prepared: PreparedEpochProof;
  target: BundleTarget;
  nonce: number;
  fees: FeesPerGas;
};

/** Where an offer goes. */
type OfferDestination = { transport: PrivateTransport; endpointIds: string[] };

/** A plan for a proof that needs its exits. */
type GuardedOfferPlan = OfferDestination & { plan: GuardedProofPlan };

type SignedProverTransaction = { hash: Hex; serializedTransaction: Hex };

/** What an offer has, all signed. */
type SignedOffer = OfferDestination & {
  proof: SignedProverTransaction;
  exits: SignedBundleTransaction[];
  check?: SignedProverTransaction;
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

const HOW_TO_CLEAR_SPLITS =
  'Look at what happened to its transactions. To offer such proofs again, start the node once with ' +
  "RELAYER_PARTIAL_PROOFS_EXITS set to 'off' or 'measure', and then again with 'guarded'";
type ProofRouteDecision = {
  alone?: PrivateTransport;
  joint?: PrivateTransport;
  /** Only a proof that is allowed to go alone to the public pool may fall back to ordinary publication. */
  fallback: 'ordinary' | 'wait';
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
  /** Proofs that L1 had without all of the exits that they needed, by the ID of their bundle. */
  private readonly splits = new Map<string, GuardedProofSplit>();
  /** Whether it is not known yet what became of a proof that needs its exits. */
  private hasUnknownOutcome = false;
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
    await this.reviewSplits();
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
    const missed = this.getPending().filter(attempt => this.isReplaceable(attempt));
    return uniqueBy([...this.getStrandedAccounts(), ...missed.map(({ sender }) => sender)], String);
  }

  /**
   * Returns the accounts whose next nonce has the check of a proof that something else replaced. The check can only fail, so
   * the next proof should use that nonce. Nothing is sent only for that.
   */
  public getStrandedAccounts(): EthAddress[] {
    const [proofs, checks] = partition(this.getOpenTransactions(), ({ role }) => role === 'proof');
    const stranded = checks.filter(({ sender }) => !proofs.some(proof => proof.sender.equals(sender)));
    return uniqueBy(
      stranded.map(({ sender }) => sender).filter(sender => this.deps.findAccount(sender)),
      String,
    );
  }

  /**
   * Returns what the transactions of the proofs that were not for a whole epoch can cost, with those that an L1 reorg could
   * bring back. One of an earlier version that does not say what it was for is among them.
   */
  public getPartialSpend(): NonceSpend[] {
    const bundles = this.journals?.bundles.getBundles() ?? [];
    return bundles
      .filter(({ id }) => !isOfFullEpoch(this.attempts.get(id)))
      .flatMap(({ transactions }) => transactions)
      .filter(({ role, state }) => role !== 'exit' && (state.type === 'pending' || !state.irreversible))
      .map(({ sender, nonce, maxSpend }) => ({ sender, nonce, maxSpend }));
  }

  /** Whether proofs that need exits can be offered, as far as it does not depend on the block. */
  public canNeedExits(): boolean {
    const endpoints = this.getJointTransport()?.getEndpointsFor(getGuardedShape(0)) ?? [];
    return !!this.planner && endpoints.length > 0 && !!this.journals && !this.hasSplit();
  }

  /** Returns the transactions of the prover in bundles, proofs and checks, that can still be mined. */
  private getOpenTransactions(): BundledTransaction[] {
    const bundles = this.journals?.bundles.getBundles() ?? [];
    return bundles
      .flatMap(({ transactions }) => transactions)
      .filter(({ role, state }) => role !== 'exit' && state.type === 'pending');
  }

  private isReplaceable(attempt: PrivateProofAttempt): boolean {
    return attempt.isDiscretionary && !this.isOpen(attempt);
  }

  /** Returns what can be done now with a proof that is ready. */
  public async getNextStep(submission: EpochProofSubmission): Promise<PrivateProofStep> {
    const { discretionary } = submission;
    const wasPaidEnough = this.countSpentNonces(submission) >= getMaxSpentNonces(submission);
    if (!discretionary && wasPaidEnough) {
      return 'give-up';
    }
    // The transaction of an ordinary one replaces those of the epoch, so a mandatory proof does not wait for them.
    const isBlocked = discretionary ? wasPaidEnough || !this.findReplaceable(submission) : false;
    const { alone, joint, fallback } = this.getRoute(submission);
    if (!alone && !joint) {
      return isBlocked || fallback === 'wait' ? 'wait' : 'send';
    }
    if (!discretionary && (await this.isForPublic(submission))) {
      return submission.pendingProposal ? 'wait' : 'send';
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

  /** A proof behind a proposal must have an endpoint for both, even when it may also get exits. */
  private getRoute(submission: EpochProofSubmission): ProofRouteDecision {
    const alone = this.getAloneTransport(submission);
    if (submission.pendingProposal && !alone?.getEndpointsFor(PROOF_WITH_PROPOSAL).length) {
      return { fallback: 'wait' };
    }
    return {
      alone,
      joint: this.getJointTransport(),
      fallback: alone || submission.pendingProposal ? 'wait' : 'ordinary',
    };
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
    const { rollup, l1ChainId, offers } = this.deps;
    const { submission, endBlock, publisher } = request;
    const { epochNumber: epoch, kind, toCheckpoint, discretionary, pendingProposal } = submission;
    const { bundles, attemptStore } = this.journals!;
    const { l1TxUtils } = publisher;
    const target = this.chooseTarget(await this.sync());
    if (!offers || !target) {
      return { type: 'not-sent', reason: offers ? 'the next L1 block can come at any moment' : 'offers are off' };
    }
    this.preparedFor.set(toPreparationKey(submission), toTargetKey(target));
    const targetTimeMs = toMs(target.timestamp);
    const timer = new Timer();

    const prepared = await publisher.prepareEpochProof(submission, target);
    if (prepared === 'already-submitted') {
      return { type: prepared };
    }
    const { to, gasLimit, recordsProof, minimumNew } = prepared;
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
      const replaced = this.getOpenTransactions().filter(tx => tx.nonce === nonce && tx.sender.equals(sender));
      const replacement = await l1TxUtils.getFeesPerGas({}, false, 1, getHighestFees([feesPerGas, ...replaced]));
      required = (gasLimit * replacement.maxFeePerGas * REPLACEMENT_FEE_MARGIN) / 100n;
    }
    if ((await l1TxUtils.getSenderBalance()) < required) {
      const reason = 'the account cannot pay for it, and for what may have to replace it';
      return { type: 'not-sent', reason, lacksFunds: true };
    }
    const { maxFeePerGas, maxPriorityFeePerGas } = feesPerGas;
    const { feeAssetPriceModifier } = pendingProposal?.proposal ?? {};
    const cost = { gasLimit, maxFeePerGas, recordsProof, feeAssetPriceModifier };
    const { signal } = request;
    const needsExits = prepared.needsExits === true;
    if (
      discretionary &&
      (minimumNew === undefined ||
        !(await isApprovedOnTerms(discretionary, cost, { phase: 'quote', minimumNew, signal }, needsExits)))
    ) {
      return notSent('not-approved');
    }

    const id = crypto.randomUUID();
    const fees = { maxFeePerGas, maxPriorityFeePerGas };
    const draft: OfferDraft = { id, request, prepared, target, nonce, fees };
    let releaseApproval = false;
    try {
      const guarded = needsExits ? await this.planGuarded(draft) : undefined;
      if (guarded && 'type' in guarded) {
        return guarded;
      }
      using plan = guarded?.plan;
      const guardedPlan = plan ? {} : undefined;
      const approve = async (phase: 'commit' | 'revalidate') => {
        if (!discretionary) {
          return true;
        }
        const accepted =
          minimumNew !== undefined &&
          (await isApprovedOnTerms(
            discretionary,
            cost,
            { phase, attemptId: id, minimumNew, guardedPlan, signal },
            needsExits,
          ));
        releaseApproval ||= phase === 'commit' && accepted;
        return accepted;
      };

      // Before optional exits are planned, so that they only get what the proof leaves.
      const held = await getSpendLimit(submission, prepared)?.holdProofs(getSpends(draft, plan));
      if (held && 'problem' in held) {
        return { type: 'not-sent', reason: held.problem, lacksRoom: true };
      }
      using spend = held;
      const commit = () => approve('commit');
      const signed = guarded ? await this.signGuarded(draft, guarded, commit) : await this.signProof(draft, commit);
      if ('type' in signed) {
        return signed;
      }
      const { exits, check, transport, endpointIds } = signed;
      const { hash, serializedTransaction } = signed.proof;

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
        needsExits: prepared.needsExits,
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
          check: check && {
            serializedTransaction: check.serializedTransaction,
            // It has no journal but this one, and goes with the proof or not at all.
            isRecorded: ({ hash: _, ...expected }) => this.isRecorded({ ...expected, hash }),
          },
          proposal: pendingProposal?.proposal.serializedTransaction,
        });
      } catch (err) {
        const reason = `its bundle was not recorded: ${describeErrorWithoutUrls(err)}`;
        this.log.warn(`Not offering a private proof, since ${reason}`, { ...context, id });
        return { type: 'not-sent', reason };
      }
      this.updateStates();

      // The journal must survive restart, and all checks and spend persistence must finish before dispatch.
      const problem =
        (await this.findProblem(draft, plan, () => approve('revalidate'))) ??
        (await this.recordSpend(spend, id)) ??
        (isAbandoned(request) ? 'unwanted' : this.isTooLate(draft) ? 'too-late' : undefined);
      if (problem) {
        if (await this.tryDiscard(id, recorded)) {
          return notSent(problem);
        }
        releaseApproval = false;
        return { type: 'offered' };
      }
      this.tieAccounts();
      const channel = exits.length > 0 || pendingProposal ? 'bundle' : 'private';
      const purpose = getProofPurpose(submission);
      l1TxUtils.reportPrivate({ hash, nonce, channel, purpose });
      if (check) {
        l1TxUtils.reportPrivate({ hash: check.hash, nonce: nonce + 1, channel, purpose });
      }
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
      releaseApproval = false;
      const delivery = this.deliver(attempt, recorded, transport, targetTimeMs, context);
      this.deliveries.add(delivery);
      void delivery.finally(() => this.deliveries.delete(delivery));
      return { type: 'offered' };
    } finally {
      if (releaseApproval) {
        discretionary?.onNotSent?.(id);
      }
    }
  }

  /** Records what a bundle can cost, if it has to be. Never throws. */
  private async recordSpend(spend: HeldProofSpend | undefined, id: string): Promise<OfferProblem | undefined> {
    try {
      await spend?.commit();
      return undefined;
    } catch (err) {
      this.log.warn(`Cannot record what a private proof can cost: ${describeErrorWithoutUrls(err)}`, { id });
      return 'not-recorded';
    }
  }

  /** Signs a proof and finds the exits that can join it. */
  private async signProof(
    draft: OfferDraft,
    commit: () => Promise<boolean>,
  ): Promise<SignedOffer | PrivateProofOfferResult> {
    const { id, request, prepared, target, nonce, fees } = draft;
    const { submission, publisher } = request;
    const { discretionary, pendingProposal } = submission;
    const { l1TxUtils } = publisher;
    const { to, data, gasLimit } = prepared;
    const { alone, joint, fallback } = this.getRoute(submission);
    const withoutOffer = (reason: string): PrivateProofOfferResult =>
      fallback === 'ordinary' ? { type: 'ordinary' } : { type: 'not-sent', reason };
    const shape = { type: 'proof' as const, dataBytes: size(data), hasProposal: pendingProposal !== undefined };
    const aloneIds = alone?.getEndpointsFor(shape) ?? [];
    const jointIds = joint?.getEndpointsFor({ ...shape, hasExits: true }) ?? [];
    if (aloneIds.length === 0 && jointIds.length === 0) {
      return withoutOffer('no endpoint can take it');
    }
    if (isAbandoned(request) || this.isTooLate(draft)) {
      return notSent(isAbandoned(request) ? 'unwanted' : 'too-late');
    }
    const planUntilMs = await this.getPlanningDeadlineMs(submission, target);
    if (isAbandoned(request) || this.isTooLate(draft)) {
      return notSent(isAbandoned(request) ? 'unwanted' : 'too-late');
    }
    const planning =
      jointIds.length > 0
        ? this.startPlanning(
            toPlannedProof(draft),
            { id, endpointIds: jointIds, target, proposal: pendingProposal && toPlannedProposal(pendingProposal) },
            request,
          )
        : undefined;
    const sign = () => l1TxUtils.signWithoutSending({ to, data }, { nonce, gasLimit, ...fees });
    try {
      // Mandatory proof costs do not depend on the optional exits.
      const signing = discretionary ? undefined : sign();
      await Promise.all([signing, planning?.wait(planUntilMs - this.deps.dateProvider.now())]);
      const exits = (await planning?.finish()) ?? [];
      const transport = exits.length > 0 ? joint : alone;
      const endpointIds = exits.length > 0 ? jointIds : aloneIds;
      const problem = await this.findProblem(
        draft,
        undefined,
        transport && endpointIds.length > 0 ? commit : undefined,
      );
      if (problem) {
        return notSent(problem);
      }
      if (!transport || endpointIds.length === 0) {
        return withoutOffer('there is no exit for it');
      }
      return { proof: await (signing ?? sign()), exits, transport, endpointIds };
    } finally {
      planning?.stop();
    }
  }

  /** Asks for exits that pay for a proof that needs them. Nobody has to dispose of the answer unless it is a plan. */
  private async planGuarded(draft: OfferDraft): Promise<GuardedOfferPlan | PrivateProofOfferResult> {
    const { id, request, prepared, target } = draft;
    const joint = this.getJointTransport();
    const endpointIds = joint?.getEndpointsFor(getGuardedShape(size(prepared.data))) ?? [];
    if (!this.planner || !joint || endpointIds.length === 0) {
      return { type: 'not-sent', reason: 'no builder can have a proof that needs its exits' };
    }
    if (this.isGuardedStopped(id)) {
      return notSent('guarded-stopped');
    }
    const timeoutMs = (await this.getPlanningDeadlineMs(request.submission, target)) - this.deps.dateProvider.now();
    if (isAbandoned(request) || timeoutMs <= 0) {
      return notSent(isAbandoned(request) ? 'unwanted' : 'too-late');
    }
    const controller = new AbortController();
    const signal = AbortSignal.any([request.signal, controller.signal]);
    const planning = this.planner.planGuardedProof(
      { ...toPlannedProof(draft), nonce: draft.nonce },
      { id, endpointIds, target },
      signal,
    );
    try {
      const wait = (timeout: AbortSignal) => execWithSignal(() => planning, AbortSignal.any([request.signal, timeout]));
      const plan = await executeTimeout(wait, timeoutMs, 'planning the exits that a proof needs');
      return plan ? { plan, transport: joint, endpointIds } : { type: 'not-sent', reason: 'no exits pay for it now' };
    } catch (err) {
      controller.abort();
      void planning.then(
        plan => plan?.[Symbol.dispose](),
        () => {},
      );
      return { type: 'not-sent', reason: `there is no plan for its exits: ${describeErrorWithoutUrls(err)}` };
    }
  }

  /**
   * Signs a proof that only pays with the exits after it, and the check that goes last. They are for the builders that
   * keep such bundles whole, and for nobody else.
   */
  private async signGuarded(
    draft: OfferDraft,
    { plan, transport, endpointIds }: GuardedOfferPlan,
    commit: () => Promise<boolean>,
  ): Promise<SignedOffer | PrivateProofOfferResult> {
    const { request, nonce, fees } = draft;
    const { l1TxUtils } = request.publisher;
    const { proof, check, exits } = plan;
    if ((await l1TxUtils.getSenderBalance()) < (proof.gasLimit + check.gasLimit) * fees.maxFeePerGas) {
      return { type: 'not-sent', reason: 'the account cannot pay for it and for its check', lacksFunds: true };
    }
    const problem = await this.findProblem(draft, plan, commit);
    if (problem) {
      return notSent(problem);
    }
    const sign = ({ to, data, gasLimit }: PlannedCall, txNonce: number) =>
      l1TxUtils.signWithoutSending({ to, data }, { nonce: txNonce, gasLimit, ...fees });
    const signedProof = await sign(proof, nonce);
    if (isAbandoned(request) || this.isTooLate(draft)) {
      return notSent(isAbandoned(request) ? 'unwanted' : 'too-late');
    }
    const signedCheck = await sign(check, nonce + 1);
    const now = this.deps.dateProvider.now();
    if (this.isTooLate(draft) || exits.some(({ validUntilMs = Infinity }) => validUntilMs <= now)) {
      return notSent('too-late');
    }
    return { proof: signedProof, exits, check: signedCheck, transport, endpointIds };
  }

  private isTooLate({ target, request }: OfferDraft): boolean {
    const deadline = getDeadlineMs(request.submission);
    return (
      Math.min(toMs(target.timestamp), deadline) <= this.deps.dateProvider.now() || toMs(target.timestamp) >= deadline
    );
  }

  /** Returns until when an offer waits for its exits. */
  private async getPlanningDeadlineMs(
    { kind, deadline }: EpochProofSubmission,
    { timestamp }: BundleTarget,
  ): Promise<number> {
    const { maxExitPlanningMs, dispatchLeadMs } = this.deps.offers!;
    const targetTimeMs = toMs(timestamp);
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
    // Only when the signed bytes were never taken can the bundle journal discard the offer.
    if (getOfferDeliveryStage(delivery) === 'untouched' && (await this.tryDiscard(id, recorded))) {
      this.offers.delete(id);
      offer?.submission.discretionary?.onNotSent?.(id);
      this.listener();
    }
  }

  /**
   * Returns why a bundle that is ready cannot be sent, or undefined if it can. Never throws.
   * @param plan - The one of a proof that needs its exits.
   */
  private async findProblem(
    draft: OfferDraft,
    plan?: GuardedProofPlan,
    approve?: () => Promise<boolean>,
  ): Promise<OfferProblem | undefined> {
    const { id, request, target } = draft;
    const { pendingProposal } = request.submission;
    try {
      if (isAbandoned(request)) {
        return 'unwanted';
      }
      if ((plan && !(await plan.confirm())) || (approve && !(await approve()))) {
        return 'not-approved';
      }
      if (pendingProposal && !(await pendingProposal.isPending())) {
        return 'proposal-changed';
      }
      // Last, since it is what changes most often.
      const { hash } = await this.sync();
      if (hash !== target.parent.hash) {
        return 'l1-moved';
      }
      if (plan && this.isGuardedStopped(id)) {
        return 'guarded-stopped';
      }
    } catch (err) {
      this.log.warn(`Cannot check a private proof before sending it: ${describeErrorWithoutUrls(err)}`);
      return 'l1-unknown';
    }
    if (isAbandoned(request)) {
      return 'unwanted';
    }
    const now = this.deps.dateProvider.now();
    return this.isTooLate(draft) || plan?.exits.some(({ validUntilMs = Infinity }) => validUntilMs <= now)
      ? 'too-late'
      : undefined;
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
      const splits = await attemptStore.loadSplits();
      bundleStore = await openBundleStore();
      const bundles = await L1BundleJournal.open({ client, store: bundleStore, l1ChainId });
      stored
        .filter(attempt => attempt.l1ChainId === l1ChainId)
        .forEach(attempt => this.attempts.set(attempt.id, attempt));
      progress
        .filter(proof => proof.l1ChainId === l1ChainId && this.isOfRollup(proof))
        .forEach(proof => this.progress.set(proof.proofId, proof));
      splits.filter(split => split.l1ChainId === l1ChainId).forEach(split => this.splits.set(split.id, split));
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
        await this.findSplits();
        await this.countOutcomes();
        await this.forgetSettled();
        // Whoever asked for the sync can be working on what it knew of the block before.
        this.announce(this.chooseTarget(this.head));
      }
      this.lastSyncError = undefined;
      return { number, hash, timestamp };
    });
  }

  /**
   * Whether no proof that needs its exits can go now: L1 had one without them, or it is not known yet what became of one.
   * @param id - The one that is about to go, which does not count.
   */
  private isGuardedStopped(id: string): boolean {
    const isOpen = [...this.attempts.values()].some(
      attempt => attempt.id !== id && attempt.needsExits && this.isOpen(attempt),
    );
    return isOpen || this.hasUnknownOutcome || this.hasSplit();
  }

  private hasSplit(): boolean {
    return [...this.splits.values()].some(({ isCleared }) => !isCleared);
  }

  /**
   * Looks for proofs that needed their exits and that L1 has without all of the bundle. Those are remembered even if an L1
   * reorg takes them back, since they say what a builder does with such bundles.
   */
  private async findSplits(): Promise<void> {
    const bundles = this.journals!.bundles.getBundles();
    const mined = new Set(
      bundles.flatMap(({ transactions }) => transactions.filter(({ state }) => state.type === 'mined').map(toNonceKey)),
    );
    const outcomes = bundles
      .filter(bundle => isGuardedBundle(bundle) && !this.splits.has(bundle.id))
      .map(bundle => ({ bundle, outcome: getGuardedOutcome(bundle, tx => mined.has(toNonceKey(tx))) }));
    this.hasUnknownOutcome = outcomes.some(({ outcome }) => outcome.type === 'unknown');
    for (const { bundle, outcome } of outcomes) {
      if (outcome.type === 'split') {
        const { id, l1ChainId, endpointIds, targetBlockNumber } = bundle;
        const { problem, hash, blockNumber } = outcome;
        const { rollup } = this.deps;
        this.log.error(
          `L1 block ${blockNumber} has transaction ${hash} of a proof that needed its exits, but not its whole bundle: ` +
            `${problem}. A builder or an L1 reorg can do that. No other such proof goes out. ${HOW_TO_CLEAR_SPLITS}`,
          undefined,
          { bundleId: id, hash, blockNumber, endpointIds, targetBlockNumber },
        );
        this.metrics.recordOutcome('split');
        await this.saveSplits([{ id, l1ChainId, rollup, problem, hash, blockNumber, endpointIds }]);
      }
    }
  }

  /** Saves some splits. If they cannot be written, they are only known until the node stops. */
  private async saveSplits(splits: GuardedProofSplit[]): Promise<void> {
    splits.forEach(split => this.splits.set(split.id, split));
    try {
      await this.journals!.attemptStore.saveSplits(splits);
    } catch (err) {
      const ids = splits.map(({ id }) => id);
      this.log.error(`Cannot save that proofs went without their exits: ${describeErrorWithoutUrls(err)}`, undefined, {
        ids,
      });
    }
  }

  /** Lets proofs that need their exits go again if the operator said so, or else says why they cannot. */
  private async reviewSplits(): Promise<void> {
    const open = [...this.splits.values()].filter(({ isCleared }) => !isCleared);
    if (open.length === 0) {
      return;
    }
    const context = {
      splits: open.map(({ id, problem, hash, blockNumber, endpointIds }) => ({
        ...{ id, problem, hash, blockNumber, endpointIds },
      })),
    };
    if (!this.deps.clearsSplits) {
      this.log.error(
        `Not offering any proof that needs its exits, since L1 did not have the whole bundle of ${open.length} of them. ` +
          HOW_TO_CLEAR_SPLITS,
        undefined,
        context,
      );
      return;
    }
    this.log.warn(
      `Forgetting that L1 did not have the whole bundle of ${open.length} proofs that needed their exits, since this start ` +
        `is without RELAYER_PARTIAL_PROOFS_EXITS=guarded. The next start with it can offer such proofs again`,
      context,
    );
    await this.saveSplits(open.map(split => ({ ...split, isCleared: true })));
  }

  /** Counts what became of the offers of this run, and does what is left to do after a proof is on L1. */
  private async countOutcomes(): Promise<void> {
    for (const [id, offer] of Array.from(this.offers)) {
      const state = this.getState(id);
      if (state?.type === 'replaced' && state.irreversible) {
        offer.submission.discretionary?.onNotSent?.(id);
        this.offers.delete(id);
      }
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
    const open = Map.groupBy(this.getOpenTransactions(), ({ sender }) => sender.toString());
    for (const sender of uniqueBy(
      Array.from(this.attempts.values(), ({ sender }) => sender),
      String,
    )) {
      const pending = open.get(sender.toString()) ?? [];
      const nonce = Math.min(...pending.map(tx => tx.nonce));
      const next = pending.filter(tx => tx.nonce === nonce);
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
    const known = new Set(bundles.getBundles().map(({ id }) => id));
    const done = [...this.splits.values()].filter(({ id, isCleared }) => isCleared && !known.has(id));
    if (done.length > 0) {
      await attemptStore.deleteSplits(done.map(({ id }) => id));
      done.forEach(({ id }) => this.splits.delete(id));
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

/** What a transport has to take for a proof that needs its exits. */
function getGuardedShape(dataBytes: number): OfferShape {
  return { type: 'proof', dataBytes, hasExits: true, isGuarded: true };
}

/** Returns what the transactions of an offer can cost: the proof, and its check if it needs exits. */
function getSpends({ request, prepared, nonce, fees }: OfferDraft, plan: GuardedProofPlan | undefined): NonceSpend[] {
  const sender = request.publisher.l1TxUtils.getSenderAddress();
  const calls = plan ? [plan.proof, plan.check] : [prepared];
  return calls.map(({ gasLimit }, i) => ({ sender, nonce: nonce + i, maxSpend: gasLimit * fees.maxFeePerGas }));
}

/** Returns whether an attempt is known to be of the ordinary proof of a full epoch. */
function isOfFullEpoch(attempt: PrivateProofAttempt | undefined): boolean {
  return !!attempt?.proofId && attempt.proofId === getFullProofId(attempt.epoch);
}

/** Returns the transaction that a proof would have alone, for the planner of its exits. */
function toPlannedProof({ request, prepared: { to, data, gasLimit }, fees }: OfferDraft): PlannedProof {
  const { submission, publisher } = request;
  const { epochNumber: epoch, fromCheckpoint, toCheckpoint, publicInputs } = submission;
  const sender = publisher.l1TxUtils.getSenderAddress();
  const { endArchiveRoot } = publicInputs;
  return { epoch, fromCheckpoint, toCheckpoint, endArchiveRoot, sender, to, data, gasLimit, ...fees };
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
