import { type L1Attempt, isIrreversibleAttempt } from '@aztec-labs/ethereum/l1-attempts';
import { partition, pick } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { Logger } from '@aztec-labs/foundation/log';
import { RunningPromise } from '@aztec-labs/foundation/running-promise';
import type { DateProvider } from '@aztec-labs/foundation/timer';
import type { AztecAsyncKVStore } from '@aztec-labs/kv-store';
import type { RelayDeployment } from '@aztec-labs/relay-lib';
import type { L2BlockSource } from '@aztec-labs/stdlib/block';

import type { RelayCall } from './call-assembler.js';
import { describeError } from './errors.js';
import {
  ExposureLedger,
  type ExposureLedgerOptions,
  type ExposureReservation,
  type ExposureTotals,
  type FinalOutcome,
  type NewReservation,
  type ReservationOutcome,
  type ReserveResult,
} from './exposure-ledger.js';
import type { RelaySpendLimit, RiskedTransaction } from './l1-relay-sender.js';
import type { CanonicalL1State } from './l1-state.js';
import type { MessageWitnessFinder } from './message-witnesses.js';
import type { ExposureMetrics, ExposureOutcome } from './metrics.js';
import type { RelayAttempts } from './publisher-pool.js';
import { RelayRejectedError } from './rejection.js';
import type { RelayerComponent, RelayerComponentHealth } from './relayer-service.js';
import type { RequestReservation, RequestReservations } from './request-reservations.js';
import type { RelayRequestStore } from './request-store.js';
import { getLastInclusionTime, isIncluded } from './request.js';
import { isExecutionWorkKey } from './work-keys.js';

const DEFAULT_POLL_INTERVAL_MS = 5000;

/** How long to wait before looking again for a payment that a final L1 block does not prove yet. */
const PAYMENT_RETRY_MS = 60_000;

/** Payments to look for at a time. The node reads a whole epoch for each. */
const MAX_PAYMENTS_PER_PASS = 20;

export type ExposureTrackerDeps = {
  openDatabase: () => Promise<AztecAsyncKVStore>;
  options: ExposureLedgerOptions;
  reservations: Pick<RequestReservations, 'getAttemptsById'> & {
    tryReserve: (id: Fr) => Pick<RequestReservation, 'end'> | undefined;
  };
  pool: { readonly attempts: Pick<RelayAttempts, 'getAttempts' | 'getSenderStatus'> };
  /** Has the store of requests that is open at each moment. */
  tracker: { readonly requests: Pick<RelayRequestStore, 'get' | 'getFinalTimestamp'> };
  witnessFinder: Pick<MessageWitnessFinder, 'findPaymentWitness'>;
  /** The L2 chain of the node. */
  blockSource: Pick<L2BlockSource, 'getBlockNumber' | 'getBlockData'>;
  /** Takes the state of the last final L1 block. */
  getFinalL1State: () => Promise<CanonicalL1State>;
  /** Whether a signer works on a transaction for a request, even if the relayer gave up on it. */
  isSigning: (id: Fr) => boolean;
  metrics: Pick<ExposureMetrics, 'recordOutcome'>;
  dateProvider: DateProvider;
  log: Logger;
  pollIntervalMs?: number;
};

/** What becomes of the payment of a request, once it cannot change. */
type FinalPayment = 'proven' | 'impossible';

/**
 * Limits what the relayer can lose on executions that are signed before their payment is proven on L1. Reserves the
 * most that each one can cost before it is signed, and finds out later what became of it:
 * - While a transaction can be mined, or taken out of its block by a reorg, all of it counts.
 * - Once a final L1 block has the transaction, what it cost counts until a final L1 block proves the payment of that
 *   exact request. It is lost at once if it reverted, and later if no L2 block can have the request any more.
 * - It ends if another transaction used the nonce for good, or if nothing was signed and nothing will be.
 *
 * Only the operator can forgive what is lost. Whatever is not known counts as spent and not paid. Nothing here depends
 * on what endpoints or L2 proposers say.
 */
export class ExposureTracker implements RelayerComponent, RelaySpendLimit {
  public readonly name = 'exposure-tracker';

  private ledger: ExposureLedger | undefined;
  private running: RunningPromise | undefined;
  /** When to look again for the payment of some requests, in milliseconds. */
  private readonly retryAt = new Map<string, number>();
  private isFailing = false;
  private lastError: RelayerComponentHealth['lastError'];

  constructor(private readonly deps: ExposureTrackerDeps) {}

  public async start({ l1ChainId }: Pick<RelayDeployment, 'l1ChainId'>): Promise<void> {
    const { openDatabase, options, log, pollIntervalMs = DEFAULT_POLL_INTERVAL_MS } = this.deps;
    this.retryAt.clear();
    this.isFailing = false;
    const database = await openDatabase();
    try {
      const { ledger, forgiven } = await ExposureLedger.open(database, { ...options, l1ChainId });
      this.ledger = ledger;
      const totals = ledger.getTotals();
      if (forgiven > 0n) {
        log.warn(`The operator refilled the exposure limit of the relayer with ${forgiven} wei`, { forgiven });
      }
      log.info('Opened the record of what the relayer can lose', { ...totals, limit: options.maxExposureWei });
    } catch (err) {
      await database.close();
      throw err;
    }
    this.running = new RunningPromise(
      () => this.runPass(),
      log,
      pollIntervalMs,
      err => this.onError(err),
    );
    this.running.start();
  }

  public async stop(): Promise<void> {
    await this.running?.stop();
    const { ledger } = this;
    this.ledger = undefined;
    await ledger?.close();
  }

  public getHealth(): RelayerComponentHealth {
    return { isWorking: !this.isFailing, lastError: this.lastError };
  }

  /** Looks at what is reserved now, without waiting for the next poll. */
  public async sync(): Promise<void> {
    await this.running?.trigger();
  }

  /** Returns undefined while it is not running. */
  public getTotals(): ExposureTotals | undefined {
    return this.ledger?.getTotals();
  }

  /** Returns whether it still has to find out if a request was paid, so that nobody can forget it. */
  public isOpen(id: Fr): boolean {
    return this.getLedger()
      .getAll(id)
      .some(({ isLost }) => !isLost);
  }

  /** Returns whether the relayer may have signed an execution of a request before a block had it. */
  public wasFromMempool(id: Fr): boolean {
    return this.getLedger()
      .getAll(id)
      .some(({ fromMempool }) => fromMempool);
  }

  public async check(call: RelayCall, tx: RiskedTransaction): Promise<void> {
    const result = this.getLedger().checkReserve(toReservation(call, tx));
    if (result === 'nonce-used' || (result === 'over-limit' && !(await this.isPaymentProven(call)))) {
      throw createRejection(call, tx, result);
    }
  }

  public async reserve(call: RelayCall, tx: RiskedTransaction): Promise<void> {
    const ledger = this.getLedger();
    const reservation = toReservation(call, tx);
    const isProven = await this.isPaymentProven(call);
    const result = await (isProven ? ledger.raise(reservation) : ledger.reserve(reservation));
    if (result !== 'reserved') {
      throw createRejection(call, tx, result);
    }
  }

  /**
   * Remembers what became of transactions for a request, and what the ones that were mined cost, for those that are
   * final. Has to be called before the journal forgets them, since one that nobody remembers counts as a loss.
   * @param id - Undefined if they are not for a request, such as those to the vault, which can use the nonce of one.
   */
  public async recordOutcomes(id: Fr | undefined, attempts: L1Attempt[]): Promise<void> {
    const final = attempts.filter(isIrreversibleAttempt);
    const byNonce = Map.groupBy(final, ({ sender, nonce }) => `${sender}:${nonce}`);
    const nonces = [...byNonce.values()].map(group => ({
      ...pick(group[0], 'sender', 'nonce'),
      outcome: getOutcome(group),
    }));
    if (nonces.length === 0) {
      return;
    }
    for (const { final, ...reservation } of await this.getLedger().recordFinal(id, nonces)) {
      this.report(reservation, final === 'reverted' ? 'reverted' : 'not-executed');
    }
  }

  private getLedger(): ExposureLedger {
    if (!this.ledger) {
      throw new Error('The record of what the relayer can lose is not open');
    }
    return this.ledger;
  }

  /** Whether the vault can already pay for a call, as far as the node knows. */
  private async isPaymentProven({ request: { inclusion } }: RelayCall): Promise<boolean> {
    const { blockSource } = this.deps;
    if (!inclusion || inclusion.blockNumber > ((await blockSource.getBlockNumber({ tag: 'proven' })) ?? 0)) {
      return false;
    }
    const block = await blockSource.getBlockData({ number: inclusion.blockNumber });
    return block?.blockHash.toString() === inclusion.blockHash;
  }

  private async runPass(): Promise<void> {
    await this.recordJournal();
    const open: Map<string, ExposureReservation[]> = Map.groupBy(this.getLedger().getOpen(), ({ id }) => id.toString());
    [...this.retryAt.keys()].filter(key => !open.has(key)).forEach(key => this.retryAt.delete(key));
    let finalState: Promise<CanonicalL1State> | undefined;
    let payments = 0;
    const getFinalState = () => {
      payments++;
      return (finalState ??= this.deps.getFinalL1State());
    };
    for (const [{ id }] of open.values()) {
      // Nobody can sign for the request in the meantime.
      const reservation = this.deps.reservations.tryReserve(id);
      if (!reservation) {
        continue;
      }
      if (this.deps.isSigning(id)) {
        await reservation.end();
        continue;
      }
      try {
        await this.review(id, getFinalState);
      } finally {
        await reservation.end();
      }
      if (payments >= MAX_PAYMENTS_PER_PASS) {
        break;
      }
    }
    if (this.isFailing) {
      this.isFailing = false;
      this.deps.log.info('Following what the relayer can lose again after an error');
    }
  }

  /** Records what became of all the transactions in the journal that are final, whatever they are for. */
  private async recordJournal(): Promise<void> {
    for (const [id, attempts] of this.deps.reservations.getAttemptsById()) {
      await this.recordOutcomes(Fr.fromHexString(id), attempts);
    }
    const others = this.deps.pool.attempts
      .getAttempts()
      .filter(({ work }) => !work.some(({ key }) => isExecutionWorkKey(key)));
    await this.recordOutcomes(undefined, others);
  }

  /** Finds out what became of what is reserved for a request. */
  private async review(id: Fr, getFinalState: () => Promise<CanonicalL1State>): Promise<void> {
    const ledger = this.getLedger();
    const settled = await this.readOutcomes(id, getFinalState);
    if (settled.length === 0) {
      return;
    }
    const payment = await this.getFinalPayment(id, settled[0], getFinalState);
    if (!payment) {
      return;
    }
    const [free, lost] = partition(
      settled,
      ({ outcome }) => outcome === 'unsigned' || (outcome === 'included' && payment === 'proven'),
    );
    if (free.length > 0) {
      await ledger.release(free);
    }
    const marked = lost.length > 0 ? await ledger.lose(lost) : [];
    for (const reservation of [...free, ...marked]) {
      this.report(reservation, describeOutcome(reservation.outcome, payment));
    }
  }

  /**
   * Returns what is reserved for a request that only depends on its payment, since nothing can be mined for it any
   * more. Ends what nothing was signed for, if its nonce was used for good.
   */
  private async readOutcomes(id: Fr, getFinalState: () => Promise<CanonicalL1State>): Promise<ExposureReservation[]> {
    const ledger = this.getLedger();
    const attempts = this.deps.reservations.getAttemptsById().get(id.toString()) ?? [];
    const settled: ExposureReservation[] = [];
    for (const reservation of ledger.getAll(id)) {
      const { sender, nonce, outcome, isLost } = reservation;
      const isPending = attempts.some(
        attempt => attempt.sender.equals(sender) && attempt.nonce === nonce && !isIrreversibleAttempt(attempt),
      );
      if (isLost || isPending) {
        continue;
      }
      if (outcome === 'included') {
        settled.push(reservation);
        continue;
      }
      const use = await this.getNonceUse(reservation, getFinalState);
      if (outcome === 'unknown' && use === 'unused') {
        // The journal keeps what it knows until the nonce is used, so it would have a transaction if there was any.
        await ledger.recordUnsigned(reservation);
        settled.push({ ...reservation, outcome: 'unsigned' });
      } else if (outcome === 'unsigned' && use === 'used') {
        await ledger.release([reservation]);
        this.report(reservation, 'not-executed');
      } else if (outcome === 'unsigned' || use === 'used' || use === 'no-account') {
        // If it is unknown, something used the nonce and the journal does not remember what, or it cannot tell because
        // the operator removed the account.
        settled.push(reservation);
      }
    }
    return settled;
  }

  /** Returns whether a nonce was used for good, or undefined if a reorg can change that or if it is not known now. */
  private async getNonceUse(
    { sender, nonce }: Pick<ExposureReservation, 'sender' | 'nonce'>,
    getFinalState: () => Promise<CanonicalL1State>,
  ): Promise<'unused' | 'used' | 'no-account' | undefined> {
    const ledger = this.getLedger();
    const { attempts } = this.deps.pool;
    const same = attempts.getAttempts().filter(attempt => attempt.sender.equals(sender) && attempt.nonce === nonce);
    if (same.some(isIrreversibleAttempt)) {
      // The next pass records what won, which can end the reservation.
      return same.some(({ state }) => state.type === 'mined') ? undefined : 'used';
    }
    if (ledger.isNonceUsed({ sender, nonce })) {
      return 'used';
    }
    const status = attempts.getSenderStatus(sender);
    if (status.type === 'available') {
      if (status.nonce <= nonce) {
        return 'unused';
      }
      // The journal knows when its own transactions are final, but not one that the relayer did not sign.
      if (same.length > 0 || (await (await getFinalState()).getTransactionCount(sender)) <= nonce) {
        return undefined;
      }
      await ledger.recordNonceUsed({ sender, nonce });
      return 'used';
    }
    if (
      status.reason === 'live-attempt' &&
      same.some(({ state }) => state.type === 'live' || state.type === 'missed')
    ) {
      return 'unused';
    }
    return status.reason === 'not-reconciled' ? 'no-account' : undefined;
  }

  /** Logs and counts how a reservation ended, or that it is lost. */
  private report({ id, sender, nonce, amount, fromMempool }: ExposureReservation, outcome: ExposureOutcome): void {
    const { log, metrics } = this.deps;
    const context = { id, sender, nonce, amount, outcome, fromMempool };
    if (outcome === 'paid' || outcome === 'not-executed') {
      log.verbose(`Released ${amount} wei that were reserved for relay request ${id}`, context);
    } else {
      log.warn(`Lost ${amount} wei of the exposure limit with relay request ${id}`, context);
    }
    if (fromMempool) {
      metrics.recordOutcome(outcome);
    }
  }

  /** Returns undefined if a request can still be paid, but is not in a final L1 block. */
  private async getFinalPayment(
    id: Fr,
    { lastInclusion }: Pick<ExposureReservation, 'lastInclusion'>,
    getFinalState: () => Promise<CanonicalL1State>,
  ): Promise<FinalPayment | undefined> {
    const { tracker, blockSource, witnessFinder, dateProvider, log } = this.deps;
    // First, so that the store has all the blocks up to that time when the request is read.
    const finalTimestamp = await tracker.requests.getFinalTimestamp();
    const request = await tracker.requests.get(id);
    if (!request || !isIncluded(request)) {
      return lastInclusion < finalTimestamp ? 'impossible' : undefined;
    }
    const key = id.toString();
    const finalBlock = (await blockSource.getBlockNumber({ tag: 'finalized' })) ?? 0;
    if (request.inclusion.blockNumber > finalBlock || dateProvider.now() < (this.retryAt.get(key) ?? 0)) {
      return undefined;
    }
    try {
      await witnessFinder.findPaymentWitness(request, await getFinalState());
      return 'proven';
    } catch (err) {
      if (!(err instanceof RelayRejectedError)) {
        throw err;
      }
      log.verbose(`Cannot prove the payment of relay request ${id} in a final L1 block: ${err.message}`, { id });
      this.retryAt.set(key, dateProvider.now() + PAYMENT_RETRY_MS);
      return undefined;
    }
  }

  private onError(err: unknown): void {
    const message = `Could not follow what the relayer can lose: ${describeError(err)}`;
    if (!this.isFailing) {
      this.deps.log.warn(`Will keep trying. ${message}`);
    }
    this.isFailing = true;
    this.lastError = { message, timestamp: this.deps.dateProvider.now() };
  }
}

function toReservation({ request, terms }: RelayCall, { sender, nonce, maxSpend }: RiskedTransaction): NewReservation {
  return {
    id: request.id,
    sender,
    nonce,
    amount: maxSpend,
    fromMempool: request.inclusion === undefined,
    lastInclusion: getLastInclusionTime(terms),
  };
}

function createRejection(
  { request: { inclusion } }: RelayCall,
  { sender, nonce }: RiskedTransaction,
  reason: Exclude<ReserveResult, 'reserved'>,
): RelayRejectedError {
  if (reason === 'nonce-used') {
    return new RelayRejectedError('stale', 'new-state', `Nonce ${nonce} of ${sender} is already used for good`);
  }
  return new RelayRejectedError(
    'spend-limit',
    'when-proven',
    'The most that the transaction can cost does not fit in what the operator accepts to lose',
    { awaitedBlock: inclusion?.blockNumber },
  );
}

/** Returns what became of the final transactions for a request with the same nonce. */
function getOutcome(attempts: L1Attempt[]): FinalOutcome {
  const mined = attempts.map(({ state }) => state).find(state => state.type === 'mined');
  return mined
    ? { type: mined.status === 'reverted' ? 'reverted' : 'included', cost: mined.cost }
    : { type: 'displaced' };
}

function describeOutcome(outcome: ReservationOutcome, payment: FinalPayment): ExposureOutcome {
  switch (outcome) {
    case 'unknown':
    case 'reverted':
      return outcome;
    case 'unsigned':
      return 'not-executed';
    case 'included':
      return payment === 'proven' ? 'paid' : 'unpaid';
    default: {
      const _: never = outcome;
      return 'unknown';
    }
  }
}
