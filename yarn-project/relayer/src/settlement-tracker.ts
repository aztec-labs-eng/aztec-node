import { minBigint } from '@aztec-labs/foundation/bigint';
import type { BlockNumber, CheckpointNumber } from '@aztec-labs/foundation/branded-types';
import { compactArray, partition } from '@aztec-labs/foundation/collection';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { Logger } from '@aztec-labs/foundation/log';
import type { DateProvider } from '@aztec-labs/foundation/timer';
import { RelayCodecError, type SettlementItem, unpackRelayTerms } from '@aztec-labs/relay-lib';
import type { L2BlockSource } from '@aztec-labs/stdlib/block';

import { aztecToWei } from './call-price.js';
import type { CanonicalL1State } from './l1-state.js';
import type { MessageWitnessFinder } from './message-witnesses.js';
import type { ProofRecorder } from './proof-recorder.js';
import { RelayRejectedError } from './rejection.js';
import type { RequestReservations } from './request-reservations.js';
import type { RelayRequestChanges, RelayRequestStore } from './request-store.js';
import { type RelayRequest, getLastInclusionTime, isIncluded } from './request.js';
import { type ReadySettlement, sumIncome } from './settlement-batch.js';
import { evaluateSettlements } from './settlement.js';

/** Most requests to look at in a pass. The node reads a whole epoch to prove the message of a new one. */
const MAX_CHECKS_PER_PASS = 50;

const MINUTE_MS = 60_000;
/** After this, a request that is done may be so in a final block. Also how long to wait for a pending execution. */
const RECHECK_DONE_MS = MINUTE_MS;
/** A request that can be settled is checked again right before that, so this only notices that others did it. */
const RECHECK_READY_MS = 6 * 60 * MINUTE_MS;
const MIN_RETRY_MS = 5 * MINUTE_MS;
const MAX_RETRY_MS = 6 * 60 * MINUTE_MS;
/** Added to the deadlines of a request, so that the L1 state to look at is after them. */
const DEADLINE_MARGIN_S = 60n;

/** Less than what one more request takes in any batch. A tip that does not pay for it is not worth a look. */
const MIN_SETTLEMENT_GAS = 40_000n;

/** A request that the relayer may have to settle. */
type TrackedRequest = {
  readonly id: Fr;
  /** Timestamp of its L2 block, or undefined if it was pruned. */
  readonly createdAt: bigint | undefined;
  /** When to look at it again, if it does not wait for a proof. */
  checkAtMs: number;
  /** The L2 block that has to be proven before looking at it again. */
  awaitedBlock?: BlockNumber;
  /** Failed tries in a row, each of which makes the next wait longer. */
  tries: number;
  /** L1 block whose state may have been older than what the node knew. That is a failed try if a later one is too. */
  oldStateBlock?: bigint;
  /** Whether a final L1 block says that it owes nothing more. The store can still need it for its transactions. */
  isClosed?: boolean;
  /** Set if it can be settled and pays something. */
  ready?: ReadySettlement;
};

/** A latency tip that nobody won yet, or that is worth less than the gas to settle it now. */
type UndecidedTip = {
  readonly id: Fr;
  readonly checkpoint: CheckpointNumber;
  readonly amount: bigint;
  readonly createdAt: bigint;
  /** Whether a prover of the operator won it. */
  isWon: boolean;
};

export type SettlementTrackerDeps = {
  /** Has the store of requests that is open at each moment. */
  tracker: { readonly requests: Pick<RelayRequestStore, 'getAll' | 'get' | 'getFinalTimestamp' | 'retain' | 'forget'> };
  /** Says which requests have transactions of the relayer. */
  reservations: Pick<RequestReservations, 'getHistories'>;
  witnessFinder: Pick<MessageWitnessFinder, 'findPaymentWitness'>;
  /** The L2 chain of the node. */
  blockSource: Pick<L2BlockSource, 'getBlockNumber'>;
  /** Needs a request until it knows if it was paid. Unset if nothing limits what the relayer can lose. */
  exposure?: { isOpen(id: Fr): boolean };
  /** Needs to know the same requests. */
  recorder?: Pick<ProofRecorder, 'reset' | 'track'>;
  vault: EthAddress;
  proverIds: EthAddress[];
  dateProvider: DateProvider;
  log: Logger;
};

/**
 * Knows which requests owe something to the operator, and what the vault would do with each. They are those that the
 * relayer marked before it executed them, and those with a latency tip that a prover of the operator won.
 *
 * It asks the vault instead of following its rules, and learns nothing from a read of L1 that fails. A request whose L2
 * block is not proven waits for the proof, however long that takes, and nothing looks at it until then. A request
 * leaves the store once, in a final L1 block, it is settled or has nothing for the operator any more.
 */
export class SettlementTracker {
  private readonly requests = new Map<string, TrackedRequest>();
  private readonly tips = new Map<string, UndecidedTip>();
  /** Requests that changed in the store since the last update. */
  private readonly changed = new Map<string, Fr>();
  private isLoaded = false;
  private beneficiaries = new Set<string>();

  constructor(private readonly deps: SettlementTrackerDeps) {}

  /** @param payees - All the addresses that executions of this relayer have paid. */
  public start(payees: EthAddress[]): void {
    this.requests.clear();
    this.tips.clear();
    this.changed.clear();
    this.isLoaded = false;
    this.deps.recorder?.reset();
    this.beneficiaries = new Set([...payees, ...this.deps.proverIds].map(String));
  }

  /** Whether an address belongs to the operator. */
  public readonly isOurs = (address: EthAddress): boolean => this.beneficiaries.has(address.toString());

  /** Has to be called after each change to the store of requests. */
  public onRequestsChanged({ updated, removed }: RelayRequestChanges): void {
    [...updated, ...removed].forEach(id => this.changed.set(id.toString(), id));
  }

  public get hasChanges(): boolean {
    return !this.isLoaded || this.changed.size > 0;
  }

  /** Returns the requests that could be settled the last time that they were checked. */
  public getReady(): ReadySettlement[] {
    return [...this.requests.values()].flatMap(({ ready }) => ready ?? []);
  }

  /**
   * Returns the requests that may still owe something, whether or not they can be settled now. They count until a final L1
   * block says that they do not. A latency tip only counts once a final block says that a prover of the operator won it.
   */
  public getOpen(): { count: number; oldest: bigint | undefined } {
    const requests = [...this.requests.values()].filter(({ isClosed }) => !isClosed);
    const times = compactArray(requests.map(({ createdAt }) => createdAt));
    return { count: requests.length, oldest: times.length > 0 ? minBigint(...times) : undefined };
  }

  /** Checks again the requests that can be settled, because something may have settled them. */
  public recheckReady(): void {
    for (const request of this.requests.values()) {
      request.checkAtMs = request.ready ? 0 : request.checkAtMs;
    }
  }

  /**
   * Reads what changed in the store, and checks the requests that are due.
   * @param getFinalState - Takes the state of the last final L1 block.
   * @returns Whether there are more to check.
   */
  public async update(
    state: CanonicalL1State,
    getFinalState: () => Promise<CanonicalL1State>,
    signal: AbortSignal,
  ): Promise<boolean> {
    await this.readChanges(signal);
    await this.findEarnedTips(state, getFinalState);
    const due = await this.getDue(state);
    due.sort((a, b) => a.checkAtMs - b.checkAtMs);
    await this.check(due.slice(0, MAX_CHECKS_PER_PASS), state, getFinalState);
    return due.length > MAX_CHECKS_PER_PASS;
  }

  /** Checks some requests again on an L1 state, and returns the ones that can still be settled. */
  public async refresh(
    settlements: ReadySettlement[],
    state: CanonicalL1State,
    getFinalState: () => Promise<CanonicalL1State>,
  ): Promise<ReadySettlement[]> {
    const tracked = settlements.flatMap(({ id }) => this.requests.get(id.toString()) ?? []);
    await this.check(tracked, state, getFinalState);
    return tracked.flatMap(({ ready }) => ready ?? []);
  }

  /** Leaves a request out for a while, because the vault does not settle it in a transaction. */
  public postpone(id: Fr): void {
    const request = this.requests.get(id.toString());
    if (request) {
      this.retryLater(request);
    }
  }

  /** Returns the requests to look at now. Those that wait for a proof only cost one question to the node for all. */
  private async getDue({ block }: CanonicalL1State): Promise<TrackedRequest[]> {
    const now = this.deps.dateProvider.now();
    const [waiting, others] = partition([...this.requests.values()], entry => entry.awaitedBlock !== undefined);
    const due = others.filter(({ checkAtMs, oldStateBlock }) => checkAtMs <= now && oldStateBlock !== block.number);
    if (waiting.length > 0) {
      const provenBlock = (await this.deps.blockSource.getBlockNumber({ tag: 'proven' })) ?? 0;
      due.push(...waiting.filter(({ awaitedBlock }) => awaitedBlock! <= provenBlock));
    }
    return due;
  }

  private async readChanges(signal: AbortSignal): Promise<void> {
    const { requests } = this.deps.tracker;
    if (!this.isLoaded) {
      for await (const request of requests.getAll()) {
        signal.throwIfAborted();
        this.track(request);
      }
      this.isLoaded = true;
    }
    for (const [key, id] of this.changed) {
      signal.throwIfAborted();
      // Before reading it, so that another change in the meantime is not lost.
      this.changed.delete(key);
      try {
        const request = await requests.get(id);
        this.requests.delete(key);
        this.tips.delete(key);
        if (request) {
          this.track(request);
        } else {
          this.deps.recorder?.track(id, undefined);
        }
      } catch (err) {
        this.changed.set(key, id);
        throw err;
      }
    }
  }

  private track(request: RelayRequest): void {
    const { id, core, retained } = request;
    const key = id.toString();
    const { latencyTip: amount } = unpackRelayTerms(core);
    this.deps.recorder?.track(id, request);
    const createdAt = isIncluded(request) ? request.inclusion.blockTimestamp : undefined;
    if (retained) {
      this.requests.set(key, { id, createdAt, checkAtMs: 0, tries: 0 });
    } else if (amount > 0n && isIncluded(request) && this.deps.proverIds.length > 0) {
      const { checkpointNumber: checkpoint, blockTimestamp } = request.inclusion;
      this.tips.set(key, { id, amount, checkpoint, createdAt: blockTimestamp, isWon: false });
    }
  }

  /** Looks for tips that a prover of the operator won. Only final blocks count, so the answer never changes. */
  private async findEarnedTips(state: CanonicalL1State, getFinalState: () => Promise<CanonicalL1State>): Promise<void> {
    for (const tip of [...this.tips.values()].sort((a, b) => a.checkpoint - b.checkpoint)) {
      const { id, checkpoint, amount, createdAt } = tip;
      if (!tip.isWon) {
        const prover = await (await getFinalState()).getFirstProver(checkpoint);
        if (!prover) {
          return;
        }
        if (!this.deps.proverIds.some(id => id.equals(prover))) {
          this.tips.delete(id.toString());
          continue;
        }
        tip.isWon = true;
      }
      if (aztecToWei(amount, state.ethPerFeeAsset) >= MIN_SETTLEMENT_GAS * state.nextBlock.baseFee) {
        this.requests.set(id.toString(), { id, createdAt, checkAtMs: 0, tries: 0 });
        this.tips.delete(id.toString());
      }
    }
  }

  private async check(
    tracked: TrackedRequest[],
    state: CanonicalL1State,
    getFinalState: () => Promise<CanonicalL1State>,
  ): Promise<void> {
    const { tracker, reservations, exposure, vault, dateProvider, log } = this.deps;
    const histories = reservations.getHistories();
    const found: { entry: TrackedRequest; request: RelayRequest; item: SettlementItem; createdAt: bigint }[] = [];
    const forgettable: Fr[] = [];
    /** Those that may owe nothing more, if a final block says so too. */
    const done: SettlementItem[] = [];
    for (const entry of tracked) {
      const request = await tracker.requests.get(entry.id);
      const history = histories.get(entry.id.toString());
      if (!request) {
        this.requests.delete(entry.id.toString());
      } else if (entry.isClosed) {
        entry.checkAtMs = dateProvider.now() + RECHECK_DONE_MS;
        if (!history) {
          forgettable.push(entry.id);
        }
      } else if (!isIncluded(request)) {
        this.retryLater(entry, request);
        if (!history && (await this.isGone(request))) {
          forgettable.push(entry.id);
        }
      } else {
        const witness = await this.findWitness(entry, request, state);
        const item = witness && { id: entry.id, core: request.core, witness };
        if (history?.isPending) {
          // The outcome of the execution may never be known, but what is final does not depend on it.
          done.push(...compactArray([item]));
          entry.ready = undefined;
          entry.tries = 0;
          entry.checkAtMs = dateProvider.now() + RECHECK_DONE_MS;
        } else if (item) {
          found.push({ entry, request, item, createdAt: request.inclusion.blockTimestamp });
        }
      }
    }

    const items = found.map(({ item }) => item);
    const outcomes = await evaluateSettlements(items, state, vault);
    for (const [i, { entry, request, item, createdAt }] of found.entries()) {
      const outcome = outcomes[i];
      if (outcome.status === 'refused') {
        log.verbose(`The vault does not settle relay request ${item.id} now`, { id: item.id, reason: outcome.reason });
        this.retryLater(entry, request);
        continue;
      }
      const { payments, gasUsed } = outcome.status === 'ready' ? outcome : { payments: [], gasUsed: 0n };
      const income = sumIncome(payments, this.isOurs);
      entry.tries = 0;
      if (income === 0n) {
        entry.ready = undefined;
        entry.checkAtMs = dateProvider.now() + RECHECK_DONE_MS;
        done.push(item);
        continue;
      }
      entry.ready = { ...item, payments, income, gasUsed, createdAt };
      entry.checkAtMs = dateProvider.now() + RECHECK_READY_MS;
      // The worker takes the mark away from a request that it can still execute and has not tried.
      const isClosed = request.payload.status === 'none' || request.payload.status === 'unavailable';
      if (!request.retained && isClosed) {
        await tracker.requests.retain(item.id);
      }
    }

    if (done.length > 0) {
      for (const id of await this.findFinal(done, await getFinalState())) {
        const entry = this.requests.get(id.toString());
        if (entry) {
          entry.isClosed = true;
        }
        forgettable.push(id);
      }
    }
    // Reads the journal again, since it can have something new by now.
    const recent = reservations.getHistories();
    const forgotten = forgettable.filter(id => !recent.has(id.toString()) && !exposure?.isOpen(id));
    if (forgotten.length > 0) {
      await tracker.requests.forget(forgotten);
      log.verbose(`Forgot ${forgotten.length} relay requests that owe nothing more`, { ids: forgotten });
    }
  }

  /** Returns which requests are settled, or have nothing for the operator, on a final state. */
  private async findFinal(items: SettlementItem[], finalState: CanonicalL1State): Promise<Fr[]> {
    const outcomes = await evaluateSettlements(items, finalState, this.deps.vault);
    const isDone = (_: SettlementItem, i: number) => {
      const outcome = outcomes[i];
      return (
        outcome.status === 'settled' || (outcome.status === 'ready' && sumIncome(outcome.payments, this.isOurs) === 0n)
      );
    };
    return items.filter(isDone).map(({ id }) => id);
  }

  /**
   * Returns undefined if the message is not proven, or the node cannot prove it now, and says when to look at the
   * request again. Throws if it is L1 that fails.
   */
  private async findWitness(
    entry: TrackedRequest,
    request: Parameters<MessageWitnessFinder['findPaymentWitness']>[0],
    state: CanonicalL1State,
  ): Promise<SettlementItem['witness'] | undefined> {
    entry.awaitedBlock = undefined;
    try {
      const witness = await this.deps.witnessFinder.findPaymentWitness(request, state);
      entry.oldStateBlock = undefined;
      return witness;
    } catch (err) {
      if (!(err instanceof RelayRejectedError || err instanceof RelayCodecError)) {
        throw err;
      }
      this.deps.log.verbose(`Cannot settle relay request ${entry.id} now: ${err.message}`, { id: entry.id });
      const retry = err instanceof RelayRejectedError ? err.retry : 'never';
      if (retry === 'when-proven') {
        this.waitForProof(entry, request.inclusion.blockNumber);
      } else if (retry === 'new-state' && state.block.number <= (entry.oldStateBlock ?? state.block.number)) {
        entry.ready = undefined;
        entry.oldStateBlock = state.block.number;
        entry.checkAtMs = this.deps.dateProvider.now();
      } else {
        this.retryLater(entry, request);
      }
      return undefined;
    }
  }

  /** Whether no L2 block has a request and none can any more, so that the vault will never have its funds. */
  private async isGone({ core }: RelayRequest): Promise<boolean> {
    return getLastInclusionTime(unpackRelayTerms(core)) < (await this.deps.tracker.requests.getFinalTimestamp());
  }

  /** Leaves a request out until its L2 block is proven. If a reorg moves it to another, the store says so. */
  private waitForProof(entry: TrackedRequest, blockNumber: BlockNumber): void {
    entry.ready = undefined;
    entry.awaitedBlock = blockNumber;
    entry.checkAtMs = this.deps.dateProvider.now();
    entry.tries = 0;
    entry.oldStateBlock = undefined;
  }

  /** Waits longer after each try, but not past the next deadline of the request, since that can change the answer. */
  private retryLater(entry: TrackedRequest, request?: RelayRequest): void {
    const now = this.deps.dateProvider.now();
    const { deadline = 0n, latencyDeadline = 0n } = request ? unpackRelayTerms(request.core) : {};
    const deadlines = [deadline, latencyDeadline]
      .map(time => Number(time + DEADLINE_MARGIN_S) * 1000)
      .filter(time => time > now);
    const delay = Math.min(MIN_RETRY_MS * 2 ** Math.min(entry.tries, 10), MAX_RETRY_MS);
    entry.ready = undefined;
    entry.tries++;
    entry.checkAtMs = Math.min(now + delay, ...deadlines);
  }
}
