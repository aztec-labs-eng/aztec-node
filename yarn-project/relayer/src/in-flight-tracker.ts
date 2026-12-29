import { type L1Attempt, isIrreversibleAttempt } from '@aztec-labs/ethereum/l1-attempts';
import { maxBigint, sumBigint } from '@aztec-labs/foundation/bigint';
import { EpochNumber } from '@aztec-labs/foundation/branded-types';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { Logger } from '@aztec-labs/foundation/log';
import { SerialQueue } from '@aztec-labs/foundation/queue';
import { RunningPromise } from '@aztec-labs/foundation/running-promise';
import type { DateProvider } from '@aztec-labs/foundation/timer';
import { RelayCodecError, unpackRelayTerms } from '@aztec-labs/relay-lib';
import type { L2BlockSource } from '@aztec-labs/stdlib/block';
import type { HeldProofSpend, NonceSpend, ProofSpendLimit } from '@aztec-labs/stdlib/interfaces/server';
import { formatEther } from 'viem';

import type { RelayCall } from './call-assembler.js';
import { describeError } from './errors.js';
import {
  type InFlightLedger,
  type InFlightReservation,
  type NewReservation,
  type ProvenRoot,
  type ReleaseReason,
  type ReservationChange,
  type SpendState,
  getAmount,
  isCounted,
} from './in-flight-ledger.js';
import type { RelaySpendLimit, RiskedTransaction } from './l1-relay-sender.js';
import type { L1BlockId, L1BlockView } from './l1-state.js';
import type { MessageWitnessFinder } from './message-witnesses.js';
import type { InFlightMetrics, InFlightStatus } from './metrics.js';
import type { RelayAttempts, RelayPublisherPool } from './publisher-pool.js';
import { RelayRejectedError } from './rejection.js';
import type { RelayerComponent, RelayerComponentHealth } from './relayer-service.js';
import type { RequestReservations } from './request-reservations.js';
import type { RelayRequestStore } from './request-store.js';
import { type IncludedRelayRequest, getLastInclusionTime, isIncluded } from './request.js';

const DEFAULT_POLL_INTERVAL_MS = 5000;

/** Proofs to look for at a time. The node reads a whole epoch for each. */
const MAX_LOOKUPS_PER_PASS = 20;

/** After this long without a comparison with L1, what is committed is not known. */
const MAX_COMPARISON_AGE_MS = 60_000;

export type InFlightTrackerDeps = {
  /** Stays open when the tracker stops. */
  ledger: InFlightLedger;
  /** Most that can be committed at once, in wei. Unset if there is no limit. Everything is recorded in any case. */
  limit?: bigint;
  reservations: Pick<RequestReservations, 'getAttemptsById' | 'isReserved'>;
  pool: Pick<RelayPublisherPool, 'getHead' | 'syncHead'> & {
    readonly attempts: Pick<RelayAttempts, 'getSenderStatus'>;
  };
  /** Has the store of requests that is open at each moment. */
  tracker: { readonly requests: Pick<RelayRequestStore, 'get' | 'getFinalTimestamp'> };
  witnessFinder: Pick<MessageWitnessFinder, 'findPaymentWitness'>;
  /** The L2 chain of the node. */
  blockSource: Pick<L2BlockSource, 'getBlockNumber'>;
  /** Looks at an L1 block that is known. */
  getL1View: (block: L1BlockId) => Pick<L1BlockView, 'getOutboxRoot' | 'getTransactionCount'>;
  /** Looks at the last L1 block. */
  getLatestL1View: () => Promise<Pick<L1BlockView, 'block' | 'getTransactionCount'>>;
  /** Looks at the last final L1 block. */
  getFinalL1View: () => Promise<Pick<L1BlockView, 'getOutboxRoot' | 'getTransactionCount'>>;
  /** Whether a signer works on a transaction for a request, even if the relayer gave up on it. */
  isSigning: (id: Fr) => boolean;
  /** Is told of the executions with a final transaction whose requests no L2 block can have any more. Never throws. */
  onUnpayable?: (executions: Pick<InFlightReservation, 'sender' | 'nonce'>[]) => void;
  metrics: Pick<InFlightMetrics, 'recordReleased' | 'recordBlocked'>;
  dateProvider: DateProvider;
  log: Logger;
  pollIntervalMs?: number;
};

/** What the relayer knows about a reservation, all of it as of the same L1 block. */
type Evidence = {
  reservation: InFlightReservation;
  /** The transactions of the reservation that the journal has. */
  attempts: L1Attempt[];
  /** Whether something may be signed for its request now. */
  isBusy: boolean;
  /** Whether something that the journal does not know used the nonce. */
  isWinnerUnknown: boolean;
};

/**
 * Limits what the relayer has committed to executions at once, and records it. Reserves the most that each one can cost
 * before it is signed. Then it compares all of them with the journal of L1 transactions and with the last L1 block:
 * - While a transaction can still be mined, the most that it can cost counts, whatever became of its request.
 * - Once it is mined, what it cost counts until L1 has a proof of that exact request. It does not matter if it reverted,
 *   nor if anybody pays for it.
 * - It stops counting if nothing was signed, if another transaction used the nonce, or if no L2 block can have the
 *   request any more.
 * - If the nonce was used and nobody knows by what, it could be by its own transaction, which L1 does not show yet. So
 *   the most that it can cost counts until the request is proven or no L2 block can have it.
 *
 * An L1 reorg can undo any of that, and then it counts again. So what was released stays in the record until it is final,
 * and nothing is reserved until all has been compared with the L1 block that the journal is at.
 *
 * The partial proofs of the node share the limit. Each of their nonces counts until L1 uses it. They only need the ledger
 * and L1, so they can also go while this does not run.
 */
export class InFlightTracker implements RelayerComponent, RelaySpendLimit, ProofSpendLimit {
  public readonly name = 'in-flight-tracker';

  /** Set while it runs. */
  private ledger: InFlightLedger | undefined;
  private running: RunningPromise | undefined;
  /** Keeps comparisons from interleaving with each other and with what the journal forgets. */
  private queue = new SerialQueue();
  /** The last comparison. Unset if it failed. It is complete if L1 and the node gave all that it needed. */
  private compared: { head: L1BlockId; atMs: number; isComplete: boolean } | undefined;
  /** How many comparisons have started. */
  private comparisons = 0;
  /** Requests whose proof is not in an L1 block. */
  private notFound = { blockHash: '', ids: new Set<string>() };
  /** Requests whose proof could not be found the last time, from the one that has waited the longest for another try. */
  private readonly failedLookups = new Set<string>();
  private isOverLimit = false;
  private isFailing = false;
  private lastError: RelayerComponentHealth['lastError'];

  constructor(private readonly deps: InFlightTrackerDeps) {}

  public async start(): Promise<void> {
    const { ledger, limit, log, pollIntervalMs = DEFAULT_POLL_INTERVAL_MS } = this.deps;
    this.compared = undefined;
    this.isOverLimit = false;
    this.isFailing = false;
    await this.adoptAttempts(ledger);
    this.ledger = ledger;
    log.info('Following what the relayer has in flight', { ...ledger.getTotals(), limit });
    this.queue = new SerialQueue();
    this.queue.start();
    this.running = new RunningPromise(
      () => this.queue.put(() => this.compare()),
      log,
      pollIntervalMs,
      // It is reported when it happens, since it can also be on behalf of an execution.
      () => {},
    );
    this.running.start();
  }

  public async stop(): Promise<void> {
    await this.running?.stop();
    await this.queue.end();
    this.ledger = undefined;
    this.compared = undefined;
  }

  public getHealth(): RelayerComponentHealth {
    return { isWorking: !this.isFailing, lastError: this.lastError };
  }

  /** Compares what is reserved with L1 now, without waiting for the next poll. */
  public async sync(): Promise<void> {
    await this.running?.trigger();
  }

  public getStatus(): InFlightStatus {
    const { limit, dateProvider } = this.deps;
    const { committed, oldestReservedAt } = this.ledger?.getTotals() ?? {};
    const now = dateProvider.now();
    return {
      isValid: !!this.compared?.isComplete && now - this.compared.atMs < MAX_COMPARISON_AGE_MS,
      committed,
      limit,
      available: limit === undefined || committed === undefined ? undefined : maxBigint(0n, limit - committed),
      oldestAge: this.ledger && Math.max(0, now - (oldestReservedAt ?? now)) / 1000,
    };
  }

  /**
   * Whether an execution could fit now: if some of the limit is available, or if an account can replace a transaction
   * that already counts.
   */
  public hasRoom(): boolean {
    const { limit } = this.deps;
    if (!this.ledger) {
      return false;
    }
    if (limit === undefined || this.ledger.getTotals().committed < limit) {
      return true;
    }
    const getSenderStatus = this.createStatusReader();
    return this.ledger
      .getAll()
      .filter(isCounted)
      .some(({ sender, nonce }) => {
        const status = getSenderStatus(sender);
        return status.type === 'available' && status.nonce === nonce;
      });
  }

  /** Returns whether there is a record of a request, which nobody can forget until then. */
  public has(id: Fr): boolean {
    return this.getReservations(id).length > 0;
  }

  /** Returns whether the relayer may have signed an execution of a request before a block had it. */
  public wasFromMempool(id: Fr): boolean {
    return this.getReservations(id).some(({ fromMempool }) => fromMempool);
  }

  public async refresh({ block }: { block: L1BlockId }): Promise<void> {
    if (this.deps.limit === undefined || this.getComparedHead()?.hash === block.hash) {
      return;
    }
    // Either L1 has moved since the block was read, or the journal is at one that a reorg removed, whatever its number is.
    const { comparisons } = this;
    await this.queue.put(async () => {
      // One that started after this call, for another execution, is as good.
      if (this.comparisons === comparisons || !this.compared) {
        await this.compare();
      }
    });
    const head = this.getComparedHead();
    if (!head || (head.hash !== block.hash && head.number <= block.number)) {
      throw new RelayRejectedError(
        'stale',
        'new-state',
        `What is in flight is not known yet as of L1 block ${block.number}`,
      );
    }
  }

  public hasRoomFor(call: RelayCall, tx: RiskedTransaction): boolean {
    return this.getLedger().checkReserve(this.toReservation(call, tx)) === 'reserved';
  }

  /**
   * Counts all that a proof that needs exits can cost, with those exits, until what this returns is disposed. To call
   * before any of it is signed, and after `refresh`. Returns undefined if it does not fit in the limit.
   */
  public hold(spends: NonceSpend[]): Promise<Disposable | undefined> {
    return this.getLedger().hold(spends);
  }

  /** See {@link ProofSpendLimit}. Without a limit, this only records what the proofs can cost. */
  public async holdProofs(spends: NonceSpend[]): Promise<HeldProofSpend | { problem: string }> {
    const { ledger, limit, dateProvider } = this.deps;
    const countsReleased = limit !== undefined && !(await this.tryRefreshForProofs());
    const held = await ledger.hold(spends, { countsReleased });
    if (!held) {
      return { problem: describeLackOfRoom(spends, limit!, ledger.getTotals({ countsReleased }).committed) };
    }
    const reservedAt = dateProvider.now();
    return {
      commit: () => ledger.recordProofs(spends.map(spend => ({ ...spend, reservedAt }))),
      [Symbol.dispose]: () => held[Symbol.dispose](),
    };
  }

  /** See {@link ProofSpendLimit}. */
  public adoptProofs(spends: NonceSpend[]): Promise<void> {
    const reservedAt = this.deps.dateProvider.now();
    return this.deps.ledger.recordProofs(spends.map(spend => ({ ...spend, reservedAt })));
  }

  /**
   * Updates what counts to the last L1 block, for a proof. If the executions cannot be compared with it, which happens
   * while the relayer does not run, only does that for the proofs and returns false. Throws if L1 cannot be read.
   */
  private async tryRefreshForProofs(): Promise<boolean> {
    const view = await this.deps.getLatestL1View();
    if (this.ledger) {
      try {
        await this.refresh(view);
        return true;
      } catch (err) {
        this.deps.log.verbose(`Counting also the executions that stopped counting: ${describeError(err)}`);
      }
    }
    await this.deps.ledger.syncProofs(sender => view.getTransactionCount(sender));
    return false;
  }

  public check(call: RelayCall, tx: RiskedTransaction): void {
    this.assertReserved(this.getLedger().checkReserve(this.toReservation(call, tx)), tx);
  }

  public async reserve(call: RelayCall, tx: RiskedTransaction): Promise<void> {
    await this.refresh(call.state);
    this.assertReserved(await this.getLedger().reserve(this.toReservation(call, tx)), tx);
  }

  /**
   * Remembers what became of the transactions for a request that are final, and what they cost. Has to be called before
   * the journal forgets them.
   */
  public async recordOutcomes(id: Fr, attempts: L1Attempt[]): Promise<void> {
    const final = attempts.filter(isIrreversibleAttempt);
    await this.queue.put(async () => {
      const changes = this.getReservations(id).flatMap(from => {
        const own = getOwnAttempts(from, final);
        return own.length > 0 ? [{ from, to: { ...from, spend: readSpend(from, own) } }] : [];
      });
      await this.getLedger().update(changes);
    });
  }

  private getLedger(): InFlightLedger {
    if (!this.ledger) {
      throw new Error('The record of what the relayer has in flight is not open');
    }
    return this.ledger;
  }

  private getReservations(id: Fr): InFlightReservation[] {
    return this.getLedger()
      .getAll()
      .filter(reservation => reservation.id.equals(id));
  }

  /** Returns the block of the last comparison, if the journal is still at it. */
  private getComparedHead(): L1BlockId | undefined {
    const head = this.compared?.head;
    return head?.hash === this.deps.pool.getHead()?.hash ? head : undefined;
  }

  /** Reads the status of each account once, since the journal goes through all its transactions for each. */
  private createStatusReader(): RelayAttempts['getSenderStatus'] {
    const { attempts } = this.deps.pool;
    const statuses = new Map<string, ReturnType<RelayAttempts['getSenderStatus']>>();
    return sender => {
      const key = sender.toString();
      const status = statuses.get(key) ?? attempts.getSenderStatus(sender);
      statuses.set(key, status);
      return status;
    };
  }

  /** Reserves what the journal has and the record does not, such as after an upgrade or if the record was deleted. */
  private async adoptAttempts(ledger: InFlightLedger): Promise<void> {
    const { reservations, tracker, dateProvider } = this.deps;
    const now = dateProvider.now();
    const adopted: NewReservation[] = [];
    for (const [key, attempts] of reservations.getAttemptsById()) {
      const id = Fr.fromHexString(key);
      const open = attempts.filter(({ state }) => !(state.type === 'displaced' && state.irreversible));
      const groups = [...Map.groupBy(open, ({ sender, nonce }) => `${sender}:${nonce}`).values()];
      const missing = groups.filter(([{ sender, nonce }]) => !ledger.get({ id, sender, nonce }));
      if (missing.length === 0) {
        continue;
      }
      const request = await tracker.requests.get(id);
      // The store only forgets a request that is over, so it cannot be valid for longer than one that ends now.
      const terms = request
        ? unpackRelayTerms(request.core)
        : { deadline: BigInt(Math.floor(now / 1000)), latencyDeadline: 0n };
      for (const group of missing) {
        const { sender, nonce } = group[0];
        const lastInclusion = getLastInclusionTime(terms);
        const maxSpend = getMaxSpend(group);
        adopted.push({ id, sender, nonce, maxSpend, fromMempool: false, lastInclusion, reservedAt: now });
      }
    }
    await ledger.adopt(adopted);
  }

  /** Compares everything that is reserved with the journal and with L1. */
  private async compare(): Promise<void> {
    const { log, dateProvider } = this.deps;
    const wasComplete = this.compared?.isComplete ?? true;
    this.comparisons++;
    try {
      this.compared = { ...(await this.compareWithHead()), atMs: dateProvider.now() };
    } catch (err) {
      this.compared = undefined;
      this.onError(err);
      throw err;
    }
    if (this.isFailing) {
      this.isFailing = false;
      log.info('Following what the relayer has in flight again after an error');
    }
    if (wasComplete && !this.compared.isComplete) {
      log.warn('L1 or the node did not say what became of some executions, which count as in flight until they do');
    }
    this.reportOverLimit();
  }

  private async compareWithHead(): Promise<{ head: L1BlockId; isComplete: boolean }> {
    const { pool, reservations, getL1View, getFinalL1View, isSigning, log } = this.deps;
    const ledger = this.getLedger();
    await pool.syncHead();

    // Nothing can change between these reads, which are all as of the same block.
    const head = pool.getHead();
    if (!head) {
      throw new Error('The L1 RPC is behind the last block that the relayer has seen');
    }
    const attemptsById = reservations.getAttemptsById();
    const getSenderStatus = this.createStatusReader();
    const evidence = this.sortByLookup(ledger.getAll()).map((reservation): Evidence => {
      const status = getSenderStatus(reservation.sender);
      return {
        reservation,
        attempts: getOwnAttempts(reservation, attemptsById.get(reservation.id.toString()) ?? []),
        isBusy: reservations.isReserved(reservation.id) || isSigning(reservation.id),
        isWinnerUnknown: status.type === 'fenced' && status.reason === 'unknown-winner',
      };
    });

    if (this.notFound.blockHash !== head.hash) {
      this.notFound = { blockHash: head.hash, ids: new Set() };
    }
    const view = getL1View(head);
    await ledger.syncProofs(sender => view.getTransactionCount(sender));
    const comparison = new Comparison(this.deps, view, this.notFound.ids, this.failedLookups);
    const changes: ReservationChange[] = [];
    const outcomes: InFlightReservation[] = [];
    for (const item of evidence) {
      const to = await comparison.review(item);
      outcomes.push(to ?? item.reservation);
      if (to !== item.reservation) {
        changes.push({ from: item.reservation, to });
      }
    }
    this.reportUnpayable(outcomes);
    // What was reserved again in the meantime counts in full, so it can wait for the next comparison.
    const applied = await ledger.update(changes);
    applied.forEach(change => this.report(change));
    try {
      await ledger.forgetFinalProofs(async sender => await (await getFinalL1View()).getTransactionCount(sender));
    } catch (err) {
      log.verbose(`Keeping the proofs that do not count any more in the record: ${describeError(err)}`);
    }
    return { head, isComplete: comparison.isComplete };
  }

  /**
   * Puts the requests whose proof could not be found last, starting with the one that has waited the longest, so that
   * they do not take the lookups of the others.
   */
  private sortByLookup(all: InFlightReservation[]): InFlightReservation[] {
    const known = new Set<string>(all.map(({ id }) => id.toString()));
    for (const id of this.failedLookups) {
      if (!known.has(id)) {
        this.failedLookups.delete(id);
      }
    }
    const positions = new Map<string, number>([...this.failedLookups].map((id, i) => [id, i + 1]));
    const getPosition = ({ id }: InFlightReservation) => positions.get(id.toString()) ?? 0;
    return all.toSorted((a, b) => getPosition(a) - getPosition(b));
  }

  /** Logs and counts what does not count any more, and what does again. */
  private report({ from, to }: ReservationChange): void {
    const { log, metrics } = this.deps;
    const { id, sender, nonce } = from;
    // Something that is deleted without a release was never signed.
    const reason: ReleaseReason | undefined = to ? to.released : (from.released ?? 'unsigned');
    const context = { id, sender, nonce, amount: getAmount(to ?? from), reason };
    if (isCounted(from) && reason) {
      log.verbose(`Released what was reserved for relay request ${id}`, context);
      metrics.recordReleased(reason);
    } else if (!isCounted(from) && !reason) {
      log.warn(`An L1 reorg undid what released the reservation for relay request ${id}, which counts again`, context);
    }
  }

  /**
   * Reports the executions that nothing can pay for any more, before the ledger forgets them. One is reported again and
   * again until then, so that none is missed after a restart.
   */
  private reportUnpayable(reservations: InFlightReservation[]): void {
    const unpayable = reservations.filter(
      ({ released, spend }) => released === 'impossible' && !('isFinal' in spend && !spend.isFinal),
    );
    this.deps.onUnpayable?.(unpayable.map(({ sender, nonce }) => ({ sender, nonce })));
  }

  private reportOverLimit(): void {
    const { limit, log } = this.deps;
    const { committed } = this.getLedger().getTotals();
    const isOverLimit = limit !== undefined && committed > limit;
    if (isOverLimit && !this.isOverLimit) {
      log.warn(
        'The relayer has more in flight than its limit, so it executes nothing more and the node sends no more partial ' +
          'proofs until that goes down',
        { committed, limit },
      );
    } else if (!isOverLimit && this.isOverLimit) {
      log.info('What the relayer has in flight is under its limit again', { committed, limit });
    }
    this.isOverLimit = isOverLimit;
  }

  private onError(err: unknown): void {
    const message = `Could not follow what the relayer has in flight: ${describeError(err)}`;
    if (!this.isFailing) {
      this.deps.log.warn(`Will keep trying. ${message}`);
    }
    this.isFailing = true;
    this.lastError = { message, timestamp: this.deps.dateProvider.now() };
  }

  private toReservation({ request, terms }: RelayCall, tx: RiskedTransaction): NewReservation {
    const { sender, nonce, maxSpend } = tx;
    return {
      id: request.id,
      sender,
      nonce,
      maxSpend,
      fromMempool: request.inclusion === undefined,
      lastInclusion: getLastInclusionTime(terms),
      reservedAt: this.deps.dateProvider.now(),
    };
  }

  private assertReserved(
    result: ReturnType<InFlightLedger['checkReserve']>,
    { sender, nonce, maxSpend }: RiskedTransaction,
  ): void {
    if (result === 'nonce-used') {
      throw new RelayRejectedError('stale', 'new-state', `Nonce ${nonce} of ${sender} is already used for good`);
    }
    if (result === 'over-limit') {
      const { limit, metrics } = this.deps;
      metrics.recordBlocked();
      if (limit !== undefined && maxSpend > limit) {
        throw new RelayRejectedError(
          'spend-limit',
          'new-state',
          `Up to ${maxSpend} wei would not fit in RELAYER_MAX_IN_FLIGHT_WEI, which is ${limit} wei, even with nothing else in flight`,
          { exceedsWholeLimit: true },
        );
      }
      throw new RelayRejectedError(
        'spend-limit',
        'new-state',
        'The most that the transaction can cost does not fit in what the operator accepts to have in flight',
      );
    }
  }
}

/** Decides what becomes of reservations as of an L1 block. Reads what they need from L1 and from the node once. */
class Comparison {
  /** Whether L1 and the node gave all that was asked. What they did not say counts as in flight. */
  public isComplete = true;

  private finalView: ReturnType<InFlightTrackerDeps['getFinalL1View']> | undefined;
  private provenBlock: Promise<number> | undefined;
  private lookups = 0;

  constructor(
    private readonly deps: InFlightTrackerDeps,
    private readonly view: ReturnType<InFlightTrackerDeps['getL1View']>,
    /** Requests whose proof is not in the block. Adds the ones that it does not find. */
    private readonly notFound: Set<string>,
    /** Requests whose proof could not be found, in the order in which that was tried. */
    private readonly failedLookups: Set<string>,
  ) {}

  /** Returns the same reservation if nothing changes, or undefined if nobody needs it any more. */
  public async review(evidence: Evidence): Promise<InFlightReservation | undefined> {
    const { reservation, attempts, isBusy } = evidence;
    if (reservation.spend.type === 'pending' && attempts.length === 0) {
      return isBusy ? reservation : undefined;
    }
    const spend = await this.getSpend(evidence);
    // What was reserved and not signed in the end does not count.
    const maxSpend = attempts.length > 0 && !isBusy ? getMaxSpend(attempts) : reservation.maxSpend;
    const { released, proof } = await this.getRelease({ ...reservation, spend });
    const next: InFlightReservation = { ...reservation, spend, maxSpend, released, proof };
    if (attempts.length === 0 && reservation.released && (await this.isReleaseFinal(next))) {
      return undefined;
    }
    return isSame(reservation, next) ? reservation : next;
  }

  private async getSpend({ reservation, attempts, isWinnerUnknown }: Evidence): Promise<SpendState> {
    const spend = readSpend(reservation, attempts);
    if (spend.type === 'pending' && isWinnerUnknown) {
      const { id, sender, nonce, spend: previous } = reservation;
      const isUsed = async () => (await (await this.getFinalView()).getTransactionCount(sender)) > nonce;
      const isUnknown = previous.type === 'unknown' || (await this.tryRead(id, isUsed, false));
      return isUnknown ? { type: 'unknown' } : spend;
    }
    return spend;
  }

  private async getRelease(reservation: InFlightReservation): Promise<Pick<InFlightReservation, 'released' | 'proof'>> {
    const { spend, proof: known } = reservation;
    switch (spend.type) {
      case 'pending':
        return { released: undefined, proof: known };
      case 'displaced':
        return { released: 'displaced', proof: known };
      case 'mined':
      case 'unknown': {
        if (known) {
          const isThere = () => this.hasRoot(this.view, known);
          // Nothing can be reserved without knowing whether something that does not count has to.
          if (reservation.released ? await isThere() : await this.tryRead(reservation.id, isThere, false)) {
            return { released: 'proven', proof: known };
          }
        }
        // First, so that the store has all the blocks up to that time when the request is read.
        const finalTimestamp = await this.deps.tracker.requests.getFinalTimestamp();
        const request = await this.deps.tracker.requests.get(reservation.id);
        if (!request || !isIncluded(request)) {
          const isImpossible = reservation.lastInclusion < finalTimestamp;
          return { released: isImpossible ? 'impossible' : undefined, proof: undefined };
        }
        const proof = await this.findProof(request);
        return { released: proof && 'proven', proof };
      }
      default: {
        const _: never = spend;
        return { released: undefined, proof: known };
      }
    }
  }

  /** Returns the root that proves a request, if the block has it. If that is not known, there is none. */
  private async findProof(request: IncludedRelayRequest): Promise<ProvenRoot | undefined> {
    const { blockSource, witnessFinder, log } = this.deps;
    const { id } = request;
    const key = id.toString();
    if (this.notFound.has(key) || this.lookups >= MAX_LOOKUPS_PER_PASS) {
      return undefined;
    }
    const getProvenBlock = () =>
      (this.provenBlock ??= blockSource.getBlockNumber({ tag: 'proven' }).then((number): number => number ?? 0));
    if (request.inclusion.blockNumber > (await this.tryRead<number>(id, getProvenBlock, 0))) {
      return undefined;
    }
    this.lookups++;
    this.failedLookups.delete(key);
    const find = async (): Promise<ProvenRoot | undefined> => {
      try {
        const witness = await witnessFinder.findPaymentWitness(request, this.view);
        const epoch = EpochNumber.fromBigInt(witness.epoch);
        const numCheckpointsInEpoch = Number(witness.numCheckpointsInEpoch);
        return { epoch, numCheckpointsInEpoch, root: await this.view.getOutboxRoot(epoch, numCheckpointsInEpoch) };
      } catch (err) {
        if (!isProofMissing(err)) {
          throw err;
        }
        this.notFound.add(key);
        const reason = describeError(err);
        log.verbose(`The proof of relay request ${key} is not on L1: ${reason}`, { id: key, reason });
        return undefined;
      }
    };
    const proof = await this.tryRead(id, find, undefined);
    if (!proof) {
      this.failedLookups.add(key);
    }
    return proof;
  }

  /** Reads something from L1 or from the node. One that they do not give must not stop the comparison of the rest. */
  private async tryRead<T>(id: Fr, read: () => Promise<T>, fallback: T): Promise<T> {
    try {
      return await read();
    } catch (err) {
      this.isComplete = false;
      const reason = describeError(err);
      this.deps.log.verbose(`Could not find out what became of relay request ${id}: ${reason}`, { id, reason });
      return fallback;
    }
  }

  /** Whether no L1 reorg can bring a reservation back, once the journal has forgotten its transactions. */
  private async isReleaseFinal({ id, spend, released, proof }: InFlightReservation): Promise<boolean> {
    if (!released || ('isFinal' in spend && !spend.isFinal)) {
      return false;
    }
    if (released !== 'proven') {
      return true;
    }
    return !!proof && (await this.tryRead(id, async () => this.hasRoot(await this.getFinalView(), proof), false));
  }

  private async hasRoot(view: Pick<L1BlockView, 'getOutboxRoot'>, proof: ProvenRoot): Promise<boolean> {
    const root = await view.getOutboxRoot(EpochNumber(proof.epoch), proof.numCheckpointsInEpoch);
    return root.equals(proof.root);
  }

  private getFinalView() {
    return (this.finalView ??= this.deps.getFinalL1View());
  }
}

/** Says why some transactions of a proof do not fit in the limit. */
function describeLackOfRoom(spends: NonceSpend[], limit: bigint, committed: bigint): string {
  const cost = sumBigint(spends.map(({ maxSpend }) => maxSpend));
  const left = maxBigint(0n, limit - committed);
  return (
    `it can cost up to ${formatEther(cost)} ETH, and ` +
    (cost > limit
      ? `RELAYER_MAX_IN_FLIGHT_WEI is ${formatEther(limit)} ETH, so it does not fit even with nothing else in flight`
      : `RELAYER_MAX_IN_FLIGHT_WEI has ${formatEther(left)} ETH left of ${formatEther(limit)} ETH`)
  );
}

/** Whether an error says that a proof is not there, and not only that L1 or the node could not tell. */
function isProofMissing(err: unknown): boolean {
  return err instanceof RelayCodecError || (err instanceof RelayRejectedError && err.code !== 'unavailable');
}

function getOwnAttempts(
  { sender, nonce }: Pick<InFlightReservation, 'sender' | 'nonce'>,
  attempts: L1Attempt[],
): L1Attempt[] {
  return attempts.filter(attempt => attempt.sender.equals(sender) && attempt.nonce === nonce);
}

/** Returns what the journal says that became of the transactions of a reservation, or what it said before it forgot. */
function readSpend({ spend }: InFlightReservation, attempts: L1Attempt[]): SpendState {
  if (attempts.length === 0 || ('isFinal' in spend && spend.isFinal)) {
    return spend;
  }
  const states = attempts.map(({ state }) => state);
  const mined = states.find(state => state.type === 'mined');
  if (mined) {
    return { type: 'mined', cost: mined.cost, isFinal: mined.irreversible };
  }
  return states.every(state => state.type === 'displaced')
    ? { type: 'displaced', isFinal: states.every(({ irreversible }) => irreversible) }
    : { type: 'pending' };
}

function getMaxSpend(attempts: L1Attempt[]): bigint {
  return maxBigint(...attempts.map(({ maxSpend }) => maxSpend));
}

/** Whether what can change in a reservation did not. */
function isSame(a: InFlightReservation, b: InFlightReservation): boolean {
  const isSameSpend =
    a.spend.type === b.spend.type &&
    getAmount(a) === getAmount(b) &&
    ('isFinal' in a.spend && a.spend.isFinal) === ('isFinal' in b.spend && b.spend.isFinal);
  const isSameProof = a.proof === b.proof || (!!a.proof && !!b.proof && a.proof.root.equals(b.proof.root));
  return isSameSpend && isSameProof && a.maxSpend === b.maxSpend && a.released === b.released;
}
