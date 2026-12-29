import type { L1TxUtils } from '@aztec-labs/ethereum/l1-tx-utils';
import {
  type BundleTarget,
  type BundledTransactionState,
  type ExitPlanner,
  type IL1BundleStore,
  L1BundleJournal,
  MIN_DISPATCH_LEAD_MS,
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
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type Logger, createLogger } from '@aztec-labs/foundation/log';
import { SerialQueue } from '@aztec-labs/foundation/queue';
import { makeBackoff, retry } from '@aztec-labs/foundation/retry';
import { RunningPromise } from '@aztec-labs/foundation/running-promise';
import { sleep } from '@aztec-labs/foundation/sleep';
import { type DateProvider, Timer, execWithSignal, executeTimeout } from '@aztec-labs/foundation/timer';
import { type TelemetryClient, getTelemetryClient } from '@aztec-labs/telemetry-client';
import { type Block, type Hex, type TransactionReceipt, size } from 'viem';

import type { DiscretionaryFallback } from '../config.js';
import { PrivateProofAttemptMetrics } from '../metrics.js';
import type { PendingProposalSource } from '../pending-proposals/pending-proposal.js';
import {
  type EpochProofSubmission,
  type ProverNodePublisher,
  getProofPurpose,
  hasProofEvent,
  isApprovedWithMinimum,
} from '../prover-node-publisher.js';
import { type IPrivateProofAttemptStore, type PrivateProofAttempt, getObligation } from './attempt.js';

/**
 * How many L1 slots an attempt can last: one to find a block that there is time for, another until the slot of that block,
 * and that one, since the block can take all of it to be seen. If the slot has no block, the ordinary transaction does
 * not wait for another.
 */
const MAX_ATTEMPT_SLOTS = 3;

/** How long the block of a slot can take to be seen. Until then, the last known block may not be the parent of the next. */
const MAX_BLOCK_DELAY_MS = 4_000;

/** Time that a mandatory proof always keeps for its ordinary transaction, with its replacements and retries. */
export const MIN_ORDINARY_TIME_MS = 5 * 60_000;

/** How often to look for a new L1 block, and while an attempt waits for its own. */
const POLL_INTERVAL_MS = 4_000;
const ATTEMPT_POLL_INTERVAL_MS = 500;

/** Backoff to read the receipt of a transaction that is mined. */
const RECEIPT_RETRY_BACKOFF_S = [0.5, 1];

/** Fee margin over the replacement of a private transaction, in hundredths, for the balance of its account. */
const REPLACEMENT_FEE_MARGIN = 125n;

/** Any proof that goes after a pending proposal, whatever its length. */
export const PROOF_WITH_PROPOSAL: OfferShape = { type: 'proof', dataBytes: 0, hasProposal: true };

/** What an attempt did. Anything but `published` leaves the proof to be sent the ordinary way. */
export type PrivateProofResult =
  /** L1 has the proof, from this attempt or from before. */
  | { type: 'published' | 'already-submitted' }
  /** Nothing was signed. The obligation may still have its attempt. */
  | { type: 'not-sent'; reason: string }
  /** It was signed, and L1 does not have the proof, or it is not known. */
  | {
      type: 'missed';
      reason: 'refused' | 'not-included' | 'reverted' | 'without-proof' | 'unconfirmed' | 'abandoned' | 'not-recorded';
    };

/** The proof to offer. */
export type PrivateProofRequest = {
  submission: EpochProofSubmission;
  /** Last L2 block of the proof. */
  endBlock: BlockNumber;
  /** What to do with a discretionary proof after a miss, which is saved with the attempt. */
  fallback?: DiscretionaryFallback;
  /** Over an account that nothing else uses until the attempt ends. */
  publisher: Pick<ProverNodePublisher, 'prepareEpochProof' | 'finishPreparedEpochProof' | 'l1TxUtils'>;
  /** Aborted when nobody waits for the attempt any more. What was sent stays sent. */
  signal: AbortSignal;
  /** Returns false once the proof must not be offered. If it already was, the attempt goes on. Defaults to true. */
  isWanted?: () => boolean;
};

/** Where to offer proofs, and when. */
export type ProofOffers = {
  /** Takes proofs with exits. Unset if the node has no exits for them. */
  joint?: PrivateTransport;
  /** Takes proofs without exits. Unset if those go the ordinary way. */
  alone?: PrivateTransport;
  /** Part of the submission window that has to be left for a mandatory proof to have an attempt, from 0 to 1. */
  minWindowShare: number;
  /** Time before the slot of the target block at which a proof stops waiting for exits. */
  dispatchLeadMs: number;
  /** Most time that a discretionary proof waits for exits. A mandatory one only takes what is ready. */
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
  /** Returns the exits that are ready, and stops the planner if it is not done. */
  finish(): SignedBundleTransaction[];
};

type L1Head = Pick<Block<bigint, false, 'latest'>, 'number' | 'hash' | 'timestamp'>;

/** Why a bundle that is ready cannot be sent. */
type OfferProblem = 'unwanted' | 'not-approved' | 'proposal-changed' | 'l1-moved' | 'l1-unknown' | 'too-late';

const PROPOSAL_CHANGED = 'the proposal that it needs is not pending any more';

/** Those that another try for the next block would not solve, with what to say about them. */
const FINAL_PROBLEMS: Partial<Record<OfferProblem, string>> = {
  'not-approved': 'its cost is not approved any more',
  'proposal-changed': PROPOSAL_CHANGED,
};

/** What was read from disk when it started. */
type Journals = {
  bundles: L1BundleJournal;
  bundleStore: IL1BundleStore;
  attemptStore: IPrivateProofAttemptStore;
};

/**
 * Offers proofs to private endpoints, alone or in bundles with an exit, at most once per obligation, and follows their
 * transactions until the nonces are used for good. The publishing service decides when, and what to do after a miss.
 *
 * While the nonce of an attempt is free, its account replaces the private transaction with whatever it sends next. This
 * is set up again on each start, before anything is published.
 */
export class PrivateProofAttempts {
  private readonly log: Logger;
  private readonly attempts = new Map<string, PrivateProofAttempt>();
  /** Whether the transaction of an attempt proved its checkpoints in the last L1 block it was seen in, by its ID. */
  private readonly seenIn = new Map<string, { blockHash: Hex; hasProof: boolean }>();
  /** Two at once could offer two proofs of the same epoch. */
  private isAttempting = false;
  /** Keeps the reads of L1 from interleaving. */
  private readonly queue = new SerialQueue();
  private readonly poller: RunningPromise;
  private journals: Journals | undefined;
  private head: L1Head | undefined;
  private listener: () => void = () => {};
  private planner: ExitPlanner | undefined;
  private readonly metrics: PrivateProofAttemptMetrics;
  private lastSyncError: string | undefined;

  constructor(private readonly deps: PrivateProofAttemptsDeps) {
    this.log = deps.log ?? createLogger('prover-node:private-proof-attempts');
    this.metrics = new PrivateProofAttemptMetrics(deps.telemetry ?? getTelemetryClient());
    this.poller = new RunningPromise(() => this.poll(), this.log, deps.pollIntervalMs ?? POLL_INTERVAL_MS);
    this.queue.start();
  }

  /**
   * Reads what was pending, and ties it to its accounts. Has to end before anything is published. Throws if the journals
   * cannot be read, but not if L1 cannot.
   */
  public async start(): Promise<void> {
    this.journals = await this.openJournals();
    this.tieAccounts();
    const lost = this.getUnusedAttempts().filter(({ sender }) => !this.deps.findAccount(sender));
    for (const { id, sender, nonce } of lost) {
      this.log.warn(`The prover does not have ${sender} any more, whose private proof can still be mined`, {
        id,
        nonce,
      });
    }
    await this.poll();
    this.poller.start();
  }

  public async stop(): Promise<void> {
    await this.poller.stop();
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

  /** Sets what to call after something changes on L1, or while a nonce waits to be used. */
  public onChange(listener: () => void): void {
    this.listener = listener;
  }

  /** Returns the attempts whose transactions can still be mined, and whose accounts the node has. */
  public getPending(): PrivateProofAttempt[] {
    return this.getUnusedAttempts().filter(({ sender }) => this.deps.findAccount(sender) !== undefined);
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
   * was shorter. L1 can have its transaction whatever is known of it, since the L1 node can lack its receipt for a while.
   */
  public findOffered(
    proof: Pick<EpochProofSubmission, 'epochNumber' | 'toCheckpoint' | 'publicInputs'>,
  ): string | undefined {
    const attempt = this.findAttemptFor(toObligation(proof, false));
    return attempt && this.getState(attempt.id) ? attempt.id : undefined;
  }

  /** Whether the operator wants private attempts of the proofs without exits. */
  public get offersAlone(): boolean {
    return this.deps.offers?.alone !== undefined;
  }

  /**
   * Returns what to do with a discretionary proof that already had its attempt, in this run or in an earlier one, whatever
   * became of it, or undefined if it had none. One that needed a pending proposal only counts for a proof that does too.
   */
  public getFallback(
    proof: Pick<EpochProofSubmission, 'epochNumber' | 'toCheckpoint' | 'publicInputs' | 'pendingProposal'>,
  ): DiscretionaryFallback | undefined {
    const attempt = this.findAttemptFor(toObligation(proof, true));
    return attempt && (attempt.fallback ?? 'hold');
  }

  /**
   * Returns the pending attempts of an epoch that a discretionary proof replaces, or undefined if it cannot replace one of
   * them, and so has to wait. It can replace the shorter discretionary ones that are held, once their target blocks have
   * passed, and also one of the same length that needed a pending proposal. All have to share the account and the nonce
   * that it uses, so that L1 mines one of them at most.
   */
  public findReplaceable({
    epochNumber,
    toCheckpoint,
  }: Pick<EpochProofSubmission, 'epochNumber' | 'toCheckpoint'>): PrivateProofAttempt[] | undefined {
    const pending = this.getPending().filter(({ epoch }) => epoch === epochNumber);
    const canReplace = pending.every(
      attempt =>
        this.isReplaceable(attempt) &&
        (attempt.toCheckpoint < toCheckpoint || (attempt.hasProposal && attempt.toCheckpoint === toCheckpoint)) &&
        attempt.nonce === pending[0].nonce &&
        attempt.sender.equals(pending[0].sender),
    );
    return canReplace ? pending : undefined;
  }

  /** Returns the accounts that can still send a discretionary proof, if it is longer than the ones that they are tied to. */
  public getReplaceableAccounts(): EthAddress[] {
    return this.getPending()
      .filter(attempt => this.isReplaceable(attempt))
      .map(({ sender }) => sender);
  }

  private isReplaceable(attempt: PrivateProofAttempt): boolean {
    const { isDiscretionary, hasProposal, fallback, targetBlockNumber } = attempt;
    return (
      isDiscretionary &&
      (hasProposal || fallback !== 'ordinary') &&
      this.head !== undefined &&
      this.head.number >= targetBlockNumber
    );
  }

  /** Returns whether a proof can have an attempt, as far as what is known without reading L1. */
  public async canAttempt(submission: EpochProofSubmission): Promise<boolean> {
    const { epochNumber: epoch, deadline, discretionary, pendingProposal } = submission;
    const { offers } = this.deps;
    const hasTransport = pendingProposal
      ? offers?.alone?.getEndpointsFor(PROOF_WITH_PROPOSAL).length
      : offers?.alone !== undefined || this.getJointTransport() !== undefined;
    if (!offers || !hasTransport || !this.head || !deadline || this.isAttempting) {
      return false;
    }
    if (this.findAttemptFor(toObligation(submission, discretionary !== undefined))) {
      return false;
    }
    const isBlocked = discretionary
      ? !this.findReplaceable(submission)
      : this.getPending().some(attempt => attempt.epoch === epoch);
    if (isBlocked) {
      return false;
    }
    return await this.hasTimeFor(submission, deadline, offers);
  }

  /** Returns whether a proof can still go the ordinary way after an attempt that starts now and misses. */
  private async hasTimeFor(
    { discretionary }: Pick<EpochProofSubmission, 'discretionary'>,
    deadline: Date,
    { maxExitPlanningMs, minWindowShare }: ProofOffers,
  ): Promise<boolean> {
    const attemptTimeMs = maxExitPlanningMs + MAX_ATTEMPT_SLOTS * this.deps.config.ethereumSlotDuration * 1000;
    const shareMs = discretionary ? 0 : minWindowShare * (await this.deps.getSubmissionWindowMs());
    return deadline.getTime() - this.deps.dateProvider.now() >= Math.max(shareMs, attemptTimeMs + MIN_ORDINARY_TIME_MS);
  }

  /**
   * Offers a proof for the next L1 block, with an exit if there is one, and waits until L1 shows what happened, or until
   * the signal of the request. Never throws. The account of the publisher stays tied to the proof afterwards, for as long as the
   * transaction can be mined.
   */
  public async attempt(request: PrivateProofRequest): Promise<PrivateProofResult> {
    const { epochNumber: epoch, fromCheckpoint, toCheckpoint } = request.submission;
    const context = { epoch, fromCheckpoint, toCheckpoint, sender: request.publisher.l1TxUtils.getSenderAddress() };
    if (this.isAttempting) {
      return { type: 'not-sent', reason: 'another attempt is in progress' };
    }
    this.isAttempting = true;
    let result: PrivateProofResult;
    try {
      result = await this.tryAttempt(request, context);
    } catch (err) {
      result = { type: 'not-sent', reason: describeErrorWithoutUrls(err) };
    } finally {
      this.isAttempting = false;
    }
    this.metrics.recordAttempt(result);
    this.log.info(`Private attempt of the proof of epoch ${epoch}: ${result.type}`, { ...context, ...result });
    return result;
  }

  private async tryAttempt(request: PrivateProofRequest, context: object): Promise<PrivateProofResult> {
    const { offers, config, dateProvider } = this.deps;
    const { submission, signal } = request;
    if (!submission.deadline || !offers) {
      return { type: 'not-sent', reason: offers ? 'its epoch has no known deadline' : 'new attempts are off' };
    }
    // A mandatory proof does not wait for another block only to have a chance of an exit.
    const canWait = submission.discretionary !== undefined || offers.alone !== undefined;
    const replaced = submission.discretionary ? this.findReplaceable(submission) : [];
    if (!replaced) {
      return { type: 'not-sent', reason: 'another proof of its epoch can still be mined' };
    }
    const endMs = dateProvider.now() + config.ethereumSlotDuration * 1000;
    while (!isAbandoned(request) && dateProvider.now() < endMs) {
      const target = this.chooseTarget(await this.sync());
      const result =
        target && (await this.tryAttemptFor(target, submission.deadline, offers, request, replaced, context));
      if (result) {
        return result;
      }
      if (!canWait) {
        break;
      }
      await sleep(ATTEMPT_POLL_INTERVAL_MS);
      if (!(await this.hasTimeFor(submission, submission.deadline, offers))) {
        return { type: 'not-sent', reason: 'there is not enough of the window left for another attempt' };
      }
    }
    const reason = signal.aborted
      ? 'something else has to be sent first'
      : isAbandoned(request)
        ? 'nobody wants it any more'
        : 'there was no time left before the next L1 block';
    return { type: 'not-sent', reason };
  }

  /**
   * Makes the attempt for one block. Returns undefined if L1 moved on, or the time was over, before it was sent.
   * @param replaced - The pending attempts that this one is for replacing.
   */
  private async tryAttemptFor(
    target: BundleTarget,
    deadline: Date,
    offers: ProofOffers,
    request: PrivateProofRequest,
    replaced: PrivateProofAttempt[],
    context: object,
  ): Promise<PrivateProofResult | undefined> {
    const { client, rollup, l1ChainId, dateProvider } = this.deps;
    const { submission, endBlock, publisher, signal, fallback } = request;
    const {
      epochNumber: epoch,
      fromCheckpoint,
      toCheckpoint,
      discretionary,
      publicInputs,
      pendingProposal,
    } = submission;
    const { bundles, attemptStore } = this.journals!;
    const { l1TxUtils } = publisher;
    const targetTimeMs = Number(target.timestamp) * 1000;
    const getTimeLeft = () => targetTimeMs - dateProvider.now();
    const timer = new Timer();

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
    const replaceable = discretionary ? this.findReplaceable(submission) : [];
    // With any other nonce, L1 could mine this proof after one of those, for tips that were counted for this one.
    const isSame = (attempt: PrivateProofAttempt) =>
      replaced.includes(attempt) && attempt.nonce === nonce && attempt.sender.equals(sender);
    if (replaceable?.length !== replaced.length || !replaceable.every(isSame)) {
      return { type: 'not-sent', reason: 'the proofs that it had to replace have changed' };
    }
    const feesPerGas = await l1TxUtils.getFeesPerGas();
    // Throws if the fee cap leaves no room for the ordinary transaction to replace this one, and the ones before.
    const replacement = await l1TxUtils.getFeesPerGas({}, false, 1, getHighestFees([feesPerGas, ...replaced]));
    const required = (gasLimit * replacement.maxFeePerGas * REPLACEMENT_FEE_MARGIN) / 100n;
    if ((await l1TxUtils.getSenderBalance()) < required) {
      return { type: 'not-sent', reason: 'the account cannot pay for the ordinary transaction too' };
    }
    const { maxFeePerGas, maxPriorityFeePerGas } = feesPerGas;
    const cost = { gasLimit, maxFeePerGas, recordsProof };
    if (discretionary && !(await isApprovedWithMinimum(discretionary, cost, minimumNew))) {
      return { type: 'not-sent', reason: 'its cost was not approved' };
    }

    // Before anyone signs, so that nothing is signed that no endpoint can have.
    const { alone } = offers;
    const joint = this.getJointTransport();
    const shape = { type: 'proof' as const, dataBytes: size(data), hasProposal: pendingProposal !== undefined };
    const aloneIds = alone?.getEndpointsFor(shape) ?? [];
    const jointIds = joint?.getEndpointsFor({ ...shape, hasExits: true }) ?? [];
    if (aloneIds.length === 0 && jointIds.length === 0) {
      return { type: 'not-sent', reason: 'no endpoint can take it' };
    }
    const id = crypto.randomUUID();
    const fees = { maxFeePerGas, maxPriorityFeePerGas };
    const endArchiveRoot = publicInputs.endArchiveRoot;
    if (isAbandoned(request) || getTimeLeft() < MIN_DISPATCH_LEAD_MS) {
      return undefined;
    }
    const planning =
      jointIds.length > 0
        ? this.startPlanning(
            { epoch, fromCheckpoint, toCheckpoint, endArchiveRoot, sender, to, data, gasLimit, ...fees },
            { id, endpointIds: jointIds, target, proposal: pendingProposal && toPlannedProposal(pendingProposal) },
            signal,
          )
        : undefined;
    let exits: SignedBundleTransaction[] = [];
    let signed: { hash: Hex; serializedTransaction: Hex };
    try {
      if (discretionary) {
        await planning?.wait(Math.min(offers.maxExitPlanningMs, getTimeLeft() - offers.dispatchLeadMs));
        if (planning && !(await isApprovedWithMinimum(discretionary, cost, minimumNew))) {
          return { type: 'not-sent', reason: 'its cost was not approved after the wait for exits' };
        }
      }
      // If the proof that this one replaces has landed by now, the nonce is used.
      if (isAbandoned(request) || (replaced.length > 0 && (await this.sync()).hash !== target.parent.hash)) {
        return undefined;
      }
      if (pendingProposal && !(await pendingProposal.isPending())) {
        return { type: 'not-sent', reason: PROPOSAL_CHANGED };
      }
      signed = await l1TxUtils.signWithoutSending({ to, data }, { nonce, gasLimit, ...fees });
      const head = await this.sync();
      if (isAbandoned(request) || head.hash !== target.parent.hash || getTimeLeft() < MIN_DISPATCH_LEAD_MS) {
        return undefined;
      }
    } finally {
      exits = planning?.finish() ?? [];
    }
    const { hash, serializedTransaction } = signed;
    const transport = exits.length > 0 ? joint : alone;
    const endpointIds = exits.length > 0 ? jointIds : aloneIds;
    if (!transport || endpointIds.length === 0) {
      return { type: 'not-sent', reason: 'there is no exit for it' };
    }

    const attempt: PrivateProofAttempt = {
      id,
      l1ChainId,
      rollup,
      obligation: toObligation(submission, discretionary !== undefined),
      epoch,
      isDiscretionary: discretionary !== undefined,
      hasProposal: pendingProposal && true,
      fallback: discretionary && fallback,
      minimumNew,
      toCheckpoint,
      endBlock,
      sender,
      nonce,
      hash,
      ...fees,
      targetBlockNumber: target.number,
      deadlineMs: deadline.getTime(),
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
      this.log.warn(
        `Not sending a private proof, since its bundle was not recorded: ${describeErrorWithoutUrls(err)}`,
        {
          ...context,
          id,
        },
      );
      return { type: 'missed', reason: 'not-recorded' };
    }

    // Signing and saving took time. Nobody has the transactions until this passes.
    const problem = await this.findProblem(target, request, () =>
      discretionary ? isApprovedWithMinimum(discretionary, cost, minimumNew) : Promise.resolve(true),
    );
    if (problem) {
      this.log.info(`Not sending the private proof of epoch ${epoch}: ${problem}`, { ...context, id });
      if (!(await this.tryDiscard(id, recorded))) {
        return { type: 'missed', reason: 'abandoned' };
      }
      const reason = FINAL_PROBLEMS[problem];
      return reason ? { type: 'not-sent', reason } : undefined;
    }
    this.tieAccounts();
    const channel = exits.length > 0 || pendingProposal ? 'bundle' : 'private';
    l1TxUtils.reportPrivate({ hash, nonce, channel, purpose: getProofPurpose(submission) });
    // An endpoint that does not answer must not hide that its block has the proof, or that it was mined without it.
    const refused = new AbortController();
    const offer = async () => {
      const delivery = await transport.submit(recorded, { targetTimeMs, signal });
      this.log.info(`Offered the proof of epoch ${epoch} to ${endpointIds.join(', ')}: ${delivery.status}`, {
        ...context,
        ...delivery,
        id,
        hash,
        nonce,
        targetBlockNumber: target.number,
      });
      if (delivery.status === 'refused') {
        refused.abort();
      }
    };
    void offer();
    const state = await this.waitForTarget(attempt, targetTimeMs, AbortSignal.any([signal, refused.signal]));
    if (state?.type !== 'mined') {
      // The transport makes its own checks, and nobody has the transactions if those fail.
      if (refused.signal.aborted && !recorded.wasOffered && (await this.tryDiscard(id, recorded))) {
        return isAbandoned(request) || getTimeLeft() < MIN_DISPATCH_LEAD_MS
          ? undefined
          : { type: 'not-sent', reason: 'its transport did not send it' };
      }
      const reason = signal.aborted ? 'abandoned' : refused.signal.aborted ? 'refused' : 'not-included';
      return { type: 'missed', reason };
    }
    let receipt: TransactionReceipt;
    try {
      receipt = await retry(
        () => client.getTransactionReceipt({ hash }),
        'Reading the receipt of a private proof',
        makeBackoff(RECEIPT_RETRY_BACKOFF_S),
        this.log,
        true,
      );
    } catch (err) {
      this.log.warn(`Cannot read the receipt of a private proof: ${describeErrorWithoutUrls(err)}`, {
        ...context,
        hash,
      });
      return { type: 'missed', reason: state.status === 'success' ? 'unconfirmed' : 'reverted' };
    }
    const outcome = await publisher.finishPreparedEpochProof(submission, prepared, receipt, timer.ms(), context);
    if (outcome === 'published') {
      this.seenIn.set(id, { blockHash: receipt.blockHash, hasProof: true });
      return { type: 'published' };
    }
    return { type: 'missed', reason: outcome === 'without-proof' ? outcome : 'reverted' };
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
    return Number(timestamp) * 1000 - this.deps.dateProvider.now() < MIN_DISPATCH_LEAD_MS ? 'too-late' : undefined;
  }

  /**
   * Forgets an attempt that was recorded and not sent, so that its obligation can have another one. Returns false if that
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
      this.deps.findAccount(sender)?.setPrivateTransaction(undefined);
      return true;
    } catch (err) {
      this.log.warn(`Cannot forget a private proof that was not sent: ${describeErrorWithoutUrls(err)}`, { id });
      return false;
    } finally {
      this.tieAccounts();
    }
  }

  /** Returns where proofs with exits go, or undefined while nobody prepares any. */
  private getJointTransport(): PrivateTransport | undefined {
    return this.planner && this.deps.offers?.joint;
  }

  /** Starts preparing the exits of a proof, which nothing waits for unless the caller does. */
  private startPlanning(proof: PlannedProof, bundle: PlannedBundle, abandoned: AbortSignal): ExitPlanning {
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
        const wait = (timeout: AbortSignal) => execWithSignal(() => done, AbortSignal.any([abandoned, timeout]));
        await executeTimeout(wait, timeoutMs, 'planning the exits of a proof').catch(() => {
          this.log.verbose(`Not waiting longer for the exits of a proof`, { bundleId: bundle.id, timeoutMs });
        });
      },
      finish: () => {
        controller.abort();
        return exits;
      },
    };
  }

  /**
   * Returns the block after the last one, or undefined if there is no time for it any more, or if its slot just started, so
   * that there can already be one that this L1 node has not seen.
   */
  private chooseTarget({ number, hash, timestamp }: L1Head): BundleTarget | undefined {
    const slotMs = this.deps.config.ethereumSlotDuration * 1000;
    const elapsedMs = Math.max(0, this.deps.dateProvider.now() - Number(timestamp) * 1000);
    const slots = Math.floor(elapsedMs / slotMs);
    const elapsedInSlotMs = elapsedMs - slots * slotMs;
    if (slotMs - elapsedInSlotMs < MIN_DISPATCH_LEAD_MS || (slots > 0 && elapsedInSlotMs < MAX_BLOCK_DELAY_MS)) {
      return undefined;
    }
    const next = timestamp + BigInt(this.deps.config.ethereumSlotDuration) * BigInt(slots + 1);
    return { number: number + 1n, timestamp: next, parent: { number, hash } };
  }

  /**
   * Follows an attempt until its transaction is mined, or until the target block passes, or its slot without a block.
   */
  private async waitForTarget(
    { id, targetBlockNumber }: PrivateProofAttempt,
    targetTimeMs: number,
    signal: AbortSignal,
  ): Promise<BundledTransactionState | undefined> {
    const { config, dateProvider } = this.deps;
    const endMs = targetTimeMs + config.ethereumSlotDuration * 1000;
    while (!signal.aborted && dateProvider.now() < endMs) {
      const head = await this.sync().catch(err => this.logSyncError(err));
      const state = this.getState(id);
      if (head && (state?.type !== 'pending' || head.number >= targetBlockNumber)) {
        return state;
      }
      await sleep(ATTEMPT_POLL_INTERVAL_MS);
    }
    // What ends the wait can be a block that has the proof, and that was not read yet.
    await this.sync().catch(err => this.logSyncError(err));
    return this.getState(id);
  }

  private async openJournals(): Promise<Journals> {
    const { client, l1ChainId, openAttemptStore, openBundleStore } = this.deps;
    const attemptStore = await openAttemptStore();
    let bundleStore: IL1BundleStore | undefined;
    try {
      const stored = await attemptStore.load();
      bundleStore = await openBundleStore();
      const bundles = await L1BundleJournal.open({ client, store: bundleStore, l1ChainId });
      stored
        .filter(attempt => attempt.l1ChainId === l1ChainId)
        .forEach(attempt => this.attempts.set(attempt.id, attempt));
      return { attemptStore, bundleStore, bundles };
    } catch (err) {
      await bundleStore?.close();
      await attemptStore.close();
      throw err;
    }
  }

  private async poll(): Promise<void> {
    try {
      await this.sync();
    } catch (err) {
      this.logSyncError(err);
    }
  }

  /** Reads the last L1 block, and what became of every attempt if it is a new one. Throws if L1 cannot be read. */
  private sync(): Promise<L1Head> {
    return this.queue.put(async () => {
      const { number, hash, timestamp } = await this.deps.client.getBlock({
        blockTag: 'latest',
        includeTransactions: false,
      });
      if (hash !== this.head?.hash) {
        const { applied } = await this.journals!.bundles.reconcile({ number, hash });
        if (!applied) {
          throw new Error(`L1 block ${number} is before one that was seen`);
        }
        this.head = { number, hash, timestamp };
        this.tieAccounts();
        await this.forgetSettled();
        // Whoever asked for the sync can be working on what it knew of the block before.
        if (this.attempts.size > 0) {
          this.listener();
        }
      }
      this.lastSyncError = undefined;
      return { number, hash, timestamp };
    });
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
    const over = [...this.attempts.values()].filter(
      ({ id, deadlineMs }) => deadlineMs <= now && !bundles.getBundles().some(b => b.id === id && !isSettledBundle(b)),
    );
    if (over.length > 0) {
      const ids = over.map(({ id }) => id);
      await bundles.forget(ids);
      await attemptStore.delete(ids);
      for (const id of ids) {
        this.attempts.delete(id);
        this.seenIn.delete(id);
      }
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

  private findAttemptFor(obligation: string): PrivateProofAttempt | undefined {
    return [...this.attempts.values()].find(
      attempt => attempt.obligation === obligation && attempt.rollup.equals(this.deps.rollup),
    );
  }

  private getUnusedAttempts(): PrivateProofAttempt[] {
    return [...this.attempts.values()].filter(({ id }) => this.getState(id)?.type === 'pending');
  }

  /** Returns what became of the transaction of an attempt, or undefined if it was never offered or is long over. */
  private getState(attemptId: string): BundledTransactionState | undefined {
    const bundle = this.journals?.bundles.getBundles().find(({ id }) => id === attemptId);
    return bundle?.transactions.find(({ role }) => role === 'proof')?.state;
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
function toPlannedProposal({ proposal: { sender, call } }: PendingProposalSource): PlannedProposal {
  return { sender, ...call };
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
