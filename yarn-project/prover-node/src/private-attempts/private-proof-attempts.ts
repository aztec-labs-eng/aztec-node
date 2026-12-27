import type { L1TxUtils } from '@aztec-labs/ethereum/l1-tx-utils';
import {
  type BundledTransactionState,
  type ExitPlanner,
  type IL1BundleStore,
  L1BundleJournal,
  type PlannedBundle,
  type PlannedProof,
  type PrivateBundleTransport,
  type RecordedL1Bundle,
  type SignedBundleTransaction,
  isSettledBundle,
} from '@aztec-labs/ethereum/private-bundles';
import type { ViemPublicClient } from '@aztec-labs/ethereum/types';
import { describeErrorWithoutUrls } from '@aztec-labs/ethereum/utils';
import type { BlockNumber } from '@aztec-labs/foundation/branded-types';
import { maxBy } from '@aztec-labs/foundation/collection';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type Logger, createLogger } from '@aztec-labs/foundation/log';
import { SerialQueue } from '@aztec-labs/foundation/queue';
import { RunningPromise } from '@aztec-labs/foundation/running-promise';
import { sleep } from '@aztec-labs/foundation/sleep';
import { type DateProvider, Timer, execWithSignal, executeTimeout } from '@aztec-labs/foundation/timer';
import { type TelemetryClient, getTelemetryClient } from '@aztec-labs/telemetry-client';
import type { Block } from 'viem';

import { PrivateProofAttemptMetrics } from '../metrics.js';
import type { EpochProofSubmission, ProverNodePublisher } from '../prover-node-publisher.js';
import { type IPrivateProofAttemptStore, type PrivateProofAttempt, getObligation } from './attempt.js';

/** Time for the planner to prepare an exit. The proof waits for it. */
const PLANNING_TIMEOUT_MS = 4_000;

/** Time that has to be left until the next L1 slot to try its block: the planner, the signature and the endpoint. */
const MIN_LEAD_TIME_MS = PLANNING_TIMEOUT_MS + 2_000;

/**
 * How many L1 slots an attempt can last after it chooses its target: that one is never later than the second, and its
 * block can take the whole slot to be seen. If the slot has no block, the ordinary transaction does not wait for another.
 */
const MAX_ATTEMPT_SLOTS = 3;

/** Time that a mandatory proof always keeps for its ordinary transaction, with its replacements and retries. */
export const MIN_ORDINARY_TIME_MS = 5 * 60_000;

/** How often to look for a new L1 block, and while an attempt waits for its own. */
const POLL_INTERVAL_MS = 4_000;
const ATTEMPT_POLL_INTERVAL_MS = 500;

/** Fee margin over the replacement of a private transaction, in hundredths, for the balance of its account. */
const REPLACEMENT_FEE_MARGIN = 125n;

/** What an attempt did. Anything but `published` leaves the proof to be sent the ordinary way. */
export type PrivateProofResult =
  /** L1 has the proof, from this attempt or from before. */
  | { type: 'published' | 'already-submitted'; attemptId?: string }
  /** Nothing was signed. The obligation may still have its attempt. */
  | { type: 'not-sent'; reason: string }
  /** It was signed, and is not on L1. */
  | { type: 'missed'; reason: 'refused' | 'not-included' | 'reverted' | 'abandoned' | 'not-recorded' };

/** The proof to offer. */
export type PrivateProofRequest = {
  submission: EpochProofSubmission;
  /** Last L2 block of the proof. */
  endBlock: BlockNumber;
  /** Over an account that nothing else uses until the attempt ends. */
  publisher: Pick<ProverNodePublisher, 'prepareEpochProof' | 'finishPreparedEpochProof' | 'l1TxUtils'>;
  /** Aborted when nobody waits for the attempt any more. What was sent stays sent. */
  signal: AbortSignal;
};

export type PrivateProofAttemptsDeps = {
  client: ViemPublicClient;
  l1ChainId: number;
  rollup: EthAddress;
  openAttemptStore: () => Promise<IPrivateProofAttemptStore>;
  openBundleStore: () => Promise<IL1BundleStore>;
  transport: PrivateBundleTransport;
  /** Returns an account of the prover, or undefined if the node does not have it any more. */
  findAccount: (address: EthAddress) => L1TxUtils | undefined;
  /** Returns the time that L1 takes proofs of an epoch after it ends. */
  getSubmissionWindowMs: () => Promise<number>;
  config: {
    ethereumSlotDuration: number;
    /** Part of the submission window that has to be left for a mandatory proof to have an attempt, from 0 to 1. */
    minWindowShare: number;
  };
  dateProvider: DateProvider;
  telemetry?: TelemetryClient;
  log?: Logger;
  pollIntervalMs?: number;
};

type L1Head = Pick<Block<bigint, false, 'latest'>, 'number' | 'hash' | 'timestamp'>;

/** What was read from disk when it started. */
type Journals = {
  bundles: L1BundleJournal;
  bundleStore: IL1BundleStore;
  attemptStore: IPrivateProofAttemptStore;
};

/**
 * Offers proofs to a private endpoint in bundles with an exit, at most once per obligation, and follows their
 * transactions until the nonces are used for good. The publishing service decides when, and what to do after a miss.
 *
 * While the nonce of an attempt is free, its account replaces the private transaction with whatever it sends next. This
 * is set up again on each start, before anything is published.
 */
export class PrivateProofAttempts {
  private readonly log: Logger;
  private readonly attempts = new Map<string, PrivateProofAttempt>();
  private readonly cancelling = new Set<string>();
  /** Two at once could offer two proofs of the same epoch, and the transport only takes one bundle at a time. */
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
   * Reads what was pending, and ties it to its accounts. Has to end before anything is published. Never throws: if the
   * journals cannot be read there are no attempts, since proofs matter more than what an old transaction can cost.
   */
  public async start(): Promise<void> {
    try {
      this.journals = await this.openJournals();
    } catch (err) {
      this.log.error(`Not making private attempts of proofs, since their journals cannot be read`, err);
      return;
    }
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

  /** Sets who prepares the exits. Until then there are no attempts, but the earlier ones are followed. */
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

  /** Returns whether a proof can have an attempt, as far as what is known without reading L1. */
  public async canAttempt(submission: EpochProofSubmission): Promise<boolean> {
    const { epochNumber: epoch, deadline, discretionary } = submission;
    if (!this.journals || !this.planner || !this.head || !deadline || this.isAttempting) {
      return false;
    }
    const obligation = toObligation(submission);
    const attempts = [...this.attempts.values()].filter(({ rollup }) => rollup.equals(this.deps.rollup));
    if (attempts.some(attempt => attempt.obligation === obligation)) {
      return false;
    }
    if (this.getPending().some(attempt => attempt.epoch === epoch)) {
      return false;
    }
    const { ethereumSlotDuration, minWindowShare } = this.deps.config;
    const attemptTimeMs = PLANNING_TIMEOUT_MS + MAX_ATTEMPT_SLOTS * ethereumSlotDuration * 1000;
    const shareMs = discretionary ? 0 : minWindowShare * (await this.deps.getSubmissionWindowMs());
    return deadline.getTime() - this.deps.dateProvider.now() >= Math.max(shareMs, attemptTimeMs + MIN_ORDINARY_TIME_MS);
  }

  /**
   * Offers a proof with an exit for the next L1 block, and waits until L1 shows what happened, or until the signal of the
   * request. Never throws. The account of the publisher stays tied to the proof afterwards, for as long as the transaction
   * can be mined.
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

  /**
   * Uses the nonce of an attempt that nobody wants any more for a transfer, so that its proof cannot be mined. Does nothing
   * if the account is already sending something. Never throws.
   */
  public async cancel({ id, sender, nonce, epoch }: PrivateProofAttempt): Promise<void> {
    const account = this.deps.findAccount(sender);
    if (!this.journals || !account || account.isMonitoring || this.cancelling.has(id)) {
      return;
    }
    this.cancelling.add(id);
    try {
      await this.sync();
      if (!this.getPending().some(attempt => attempt.id === id)) {
        return;
      }
      this.log.info(`Giving up the private proof of epoch ${epoch}`, { id, sender, nonce, epoch });
      const transfer = { to: sender.toString(), data: '0x' as const, value: 0n };
      // Without the fee caps, as other cancellations: it costs little, and frees the account.
      await account.sendAndMonitorTransaction(transfer, { gasLimit: 21_000n, maxGwei: 0 });
      await this.sync();
    } catch (err) {
      const reason = describeErrorWithoutUrls(err);
      this.log.warn(`Could not give up the private proof of epoch ${epoch}`, { id, sender, nonce, reason });
    } finally {
      this.cancelling.delete(id);
    }
  }

  private async tryAttempt(request: PrivateProofRequest, context: object): Promise<PrivateProofResult> {
    const { transport, client, rollup, l1ChainId } = this.deps;
    const { submission, endBlock, publisher, signal } = request;
    const { epochNumber: epoch, fromCheckpoint, toCheckpoint, deadline, discretionary, publicInputs } = submission;
    const { bundles, attemptStore } = this.journals!;
    const { l1TxUtils } = publisher;
    const timer = new Timer();
    if (!deadline) {
      return { type: 'not-sent', reason: 'its epoch has no known deadline' };
    }

    const prepared = await publisher.prepareEpochProof(submission);
    if (prepared === 'already-submitted') {
      return { type: prepared };
    }
    const { to, data, gasLimit, recordsProof } = prepared;
    const nonce = await l1TxUtils.getIdleNonce();
    if (nonce === undefined) {
      return { type: 'not-sent', reason: 'the account has a pending transaction' };
    }
    const feesPerGas = await l1TxUtils.getFeesPerGas();
    // Throws if the fee cap leaves no room for the ordinary transaction to replace this one.
    const replacement = await l1TxUtils.getFeesPerGas({}, false, 1, feesPerGas);
    const required = (gasLimit * replacement.maxFeePerGas * REPLACEMENT_FEE_MARGIN) / 100n;
    if ((await l1TxUtils.getSenderBalance()) < required) {
      return { type: 'not-sent', reason: 'the account cannot pay for the ordinary transaction too' };
    }
    const { maxFeePerGas, maxPriorityFeePerGas } = feesPerGas;
    if (discretionary && !(await discretionary.approveCost({ gasLimit, maxFeePerGas, recordsProof }))) {
      return { type: 'not-sent', reason: 'its cost was not approved' };
    }

    const target = this.chooseTarget(await this.sync());
    const id = crypto.randomUUID();
    const fees = { maxFeePerGas, maxPriorityFeePerGas };
    const sender = l1TxUtils.getSenderAddress();
    const endArchiveRoot = publicInputs.endArchiveRoot;
    const exits = await this.planExits(
      { epoch, fromCheckpoint, toCheckpoint, endArchiveRoot, sender, to, data, gasLimit, ...fees },
      {
        id,
        provider: transport.provider,
        targetBlockNumber: target.blockNumber,
        targetTimestamp: BigInt(Math.floor(target.timeMs / 1000)),
      },
      signal,
    );
    if (signal.aborted) {
      return { type: 'not-sent', reason: 'something else has to be sent first' };
    }
    if (exits.length === 0) {
      return { type: 'not-sent', reason: 'there is no exit for it' };
    }

    const { hash, serializedTransaction } = await l1TxUtils.signWithoutSending(
      { to, data },
      { nonce, gasLimit, ...fees },
    );
    const { number } = await this.sync();
    if (signal.aborted || number >= target.blockNumber || this.deps.dateProvider.now() >= target.timeMs) {
      return { type: 'not-sent', reason: 'there was no time left before the target block' };
    }
    const attempt: PrivateProofAttempt = {
      id,
      l1ChainId,
      rollup,
      obligation: toObligation(submission),
      epoch,
      isDiscretionary: discretionary !== undefined,
      toCheckpoint,
      endBlock,
      sender,
      nonce,
      hash,
      ...fees,
      targetBlockNumber: target.blockNumber,
      deadlineMs: deadline.getTime(),
    };
    await attemptStore.save(attempt);
    this.attempts.set(id, attempt);

    let recorded: RecordedL1Bundle;
    try {
      recorded = await bundles.record({
        id,
        provider: transport.provider,
        targetBlockNumber: target.blockNumber,
        proof: { serializedTransaction, isRecorded: expected => this.isRecorded(expected) },
        exits,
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
    this.tieAccounts();
    const delivery = await transport.submit(recorded, { targetTimeMs: target.timeMs, signal });
    this.log.info(`Offered the proof of epoch ${epoch} to ${transport.provider}: ${delivery.status}`, {
      ...context,
      ...delivery,
      id,
      hash,
      nonce,
      targetBlockNumber: target.blockNumber,
    });
    if (delivery.status === 'refused') {
      return { type: 'missed', reason: signal.aborted ? 'abandoned' : 'refused' };
    }

    const state = await this.waitForTarget(attempt, target.timeMs, signal);
    if (state?.type !== 'mined') {
      return { type: 'missed', reason: signal.aborted ? 'abandoned' : 'not-included' };
    }
    try {
      const receipt = await client.getTransactionReceipt({ hash });
      await publisher.finishPreparedEpochProof(prepared, receipt, timer.ms(), context);
    } catch (err) {
      this.log.warn(`Cannot read what a private proof cost: ${describeErrorWithoutUrls(err)}`, { ...context, hash });
    }
    return state.status === 'success' ? { type: 'published', attemptId: id } : { type: 'missed', reason: 'reverted' };
  }

  /** Returns the exits of the planner, or none if it fails, takes too long, or nobody waits for it any more. */
  private async planExits(
    proof: PlannedProof,
    bundle: PlannedBundle,
    abandoned: AbortSignal,
  ): Promise<SignedBundleTransaction[]> {
    const { planner } = this;
    if (!planner) {
      return [];
    }
    try {
      const plan = (timeout: AbortSignal) =>
        execWithSignal(signal => planner.planExits(proof, bundle, signal), AbortSignal.any([abandoned, timeout]));
      return await executeTimeout(plan, PLANNING_TIMEOUT_MS, 'planning the exits of a proof');
    } catch (err) {
      if (!abandoned.aborted) {
        this.log.warn(`There is no exit for a proof: ${describeErrorWithoutUrls(err)}`, { bundleId: bundle.id });
      }
      return [];
    }
  }

  /** Chooses the first block that there is time for, and returns the earliest time that it can have. */
  private chooseTarget({ number, timestamp }: L1Head): { blockNumber: bigint; timeMs: number } {
    const slotMs = this.deps.config.ethereumSlotDuration * 1000;
    const headMs = Number(timestamp) * 1000;
    const elapsedMs = Math.max(0, this.deps.dateProvider.now() - headMs);
    const slots = Math.floor(elapsedMs / slotMs) + 1;
    const nextSlotMs = headMs + slots * slotMs;
    return nextSlotMs - headMs - elapsedMs >= MIN_LEAD_TIME_MS
      ? { blockNumber: number + 1n, timeMs: nextSlotMs }
      : { blockNumber: number + 2n, timeMs: nextSlotMs + slotMs };
  }

  /** Follows an attempt until its transaction is mined, or until the target block passes, or its slot without a block. */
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
    const previous = this.head?.hash;
    try {
      const { hash } = await this.sync();
      if (hash !== previous && this.attempts.size > 0) {
        this.listener();
      }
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

  /** Makes each account replace the transaction that can still be mined, if it has one. */
  private tieAccounts(): void {
    const unused = this.getUnusedAttempts();
    for (const { sender } of this.attempts.values()) {
      const pending = maxBy(
        unused.filter(attempt => attempt.sender.equals(sender)),
        ({ nonce }) => -nonce,
      );
      this.deps.findAccount(sender)?.setPrivateTransaction(pending && { nonce: pending.nonce, feesPerGas: pending });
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
      ids.forEach(id => this.attempts.delete(id));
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

  private getUnusedAttempts(): PrivateProofAttempt[] {
    return [...this.attempts.values()].filter(({ id }) => this.getState(id)?.type === 'pending');
  }

  /** Returns what became of the transaction of an attempt, or undefined if it was never offered or is long over. */
  private getState(attemptId: string): BundledTransactionState | undefined {
    const bundle = this.journals?.bundles.getBundles().find(({ id }) => id === attemptId);
    return bundle?.transactions.find(({ role }) => role === 'proof')?.state;
  }
}

function toObligation({ epochNumber, toCheckpoint, publicInputs, discretionary }: EpochProofSubmission): string {
  const { endArchiveRoot } = publicInputs;
  return getObligation({
    epoch: epochNumber,
    toCheckpoint,
    endArchiveRoot,
    isDiscretionary: discretionary !== undefined,
  });
}
