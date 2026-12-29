import { minBigint } from '@aztec-labs/foundation/bigint';
import { type BlockNumber, CheckpointNumber } from '@aztec-labs/foundation/branded-types';
import { compactArray, partition, unique } from '@aztec-labs/foundation/collection';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { Logger } from '@aztec-labs/foundation/log';
import type { DateProvider } from '@aztec-labs/foundation/timer';
import { RelayCodecError, type SettlementItem, unpackRelayTerms } from '@aztec-labs/relay-lib';
import type { L2BlockSource } from '@aztec-labs/stdlib/block';
import type { CollectionWaitReason } from '@aztec-labs/stdlib/interfaces/server';

import { computeNetRelayTip, computeNetTip } from './call-assembler.js';
import { aztecToWei } from './call-price.js';
import { describeError } from './errors.js';
import type { CanonicalL1State } from './l1-state.js';
import type { MessageWitnessFinder } from './message-witnesses.js';
import { RelayRejectedError } from './rejection.js';
import type { RequestReservations } from './request-reservations.js';
import type { IncompleteBlock, RelayRequestChanges, RelayRequestStore } from './request-store.js';
import { type RelayRequest, getLastInclusionTime, isIncluded } from './request.js';
import { type ReadySettlement, sumIncome } from './settlement-batch.js';
import { evaluateSettlements } from './settlement.js';
import { VAULT_GAS } from './vault-costs.js';

/** Deferred L2 blocks to read again in each pass of a collection on request. */
const MAX_RESTORED_BLOCKS_PER_PASS = 5;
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

/** L1 blocks whose settlements are read again, since a reorg can change them. Usually, older blocks are final. */
const REORG_BLOCKS = 96n;
/** L1 blocks after which to read again what a request that waits may pay. */
const ESTIMATE_BLOCKS = 64n;
/** Most checkpoints to ask L1 about for proofs that the node does not know yet. */
const MAX_UNKNOWN_CHECKPOINTS = 100;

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
  /** The latency tip and its L2 block, if the operator can only earn that. */
  readonly tip?: { amount: bigint; blockNumber: BlockNumber };
  /** Why it cannot be settled now, if it is not ready. */
  waitsFor: CollectionWaitReason;
  /** About what it will pay, or undefined if that is not known. */
  estimate?: bigint;
  /** L1 block from which the estimate is. */
  estimatedAt?: bigint;
};

/** Something that the vault owes to the operator, or that it may owe. */
export type Claim = {
  /** Unset for the latency tips of an L2 block that the store dropped. */
  id?: Fr;
  /** Set if it can be settled now. */
  ready?: ReadySettlement;
  /** Why it cannot, if it is not ready. */
  waitsFor: CollectionWaitReason;
  /** About what it may pay, in AZTEC base units, or undefined if nothing is known. */
  estimate?: bigint;
};

/** A latency tip that nobody has won for good. */
type UndecidedTip = {
  readonly id: Fr;
  readonly checkpoint: CheckpointNumber;
  readonly blockNumber: BlockNumber;
  readonly amount: bigint;
  readonly createdAt: bigint;
  readonly latencyDeadline: bigint;
  /** The prover of the operator that the store has for it. */
  readonly tipProver: EthAddress | undefined;
  /** What the operator gets if it wins it. */
  estimate?: bigint;
};

export type SettlementTrackerDeps = {
  /** Has the store of requests that is open at each moment. */
  tracker: {
    readonly requests: Pick<
      RelayRequestStore,
      | 'getAll'
      | 'get'
      | 'getL2Tips'
      | 'getCommittedProofs'
      | 'getFinalTimestamp'
      | 'setTipProver'
      | 'getIncompleteBlocks'
      | 'dismissBlock'
      | 'markTips'
      | 'hasRoomForTips'
      | 'setMissingBlock'
      | 'getDeferredBlocks'
      | 'countDeferredBlocks'
      | 'forget'
    >;
    /** Saves again the latency tips of a block that the store dropped. Returns undefined if the node does not have it. */
    restoreTips(block: Pick<IncompleteBlock, 'blockNumber'>, prover: EthAddress): Promise<Fr[] | undefined>;
  };
  /** Says which requests have transactions of the relayer. */
  reservations: Pick<RequestReservations, 'getHistories'>;
  witnessFinder: Pick<MessageWitnessFinder, 'findPaymentWitness'>;
  /** The L2 chain of the node. */
  blockSource: Pick<L2BlockSource, 'getBlockNumber' | 'getBlockData'>;
  /** Needs a request until no L1 reorg can change whether it is proven. */
  inFlight: { has(id: Fr): boolean };
  vault: EthAddress;
  dateProvider: DateProvider;
  log: Logger;
};

/**
 * Knows which requests owe something to the operator, and what the vault would do with each. They are those that the
 * relayer marked before it executed them, and those with a latency tip that a prover of the operator won. The store
 * keeps both, and what it takes to find again the tips that it had no room for.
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
  /** Whether a prover of the operator committed to a proof since the last update. */
  private hasNewProof = false;
  private isLoaded = false;
  private beneficiaries = new Set<string>();
  private provers = new Set<string>();
  /** Tips that nobody has won for good, but a prover of the operator may have. Those of dropped requests have no ID. */
  private possibleTips: (UndecidedTip | undefined)[] = [];
  /** Requests that someone settled in the last L1 blocks. */
  private settled = new Set<string>();
  /** Why the blocks of some dropped tips could not be read again in the last update. */
  private unreadBlocks: string[] = [];
  /** Last L1 block whose settlements were read. */
  private settledUntil: bigint | undefined;

  constructor(private readonly deps: SettlementTrackerDeps) {}

  /**
   * @param payees - All the addresses that executions of this relayer have paid.
   * @param provers - All the provers that the operator has had.
   */
  public start(payees: EthAddress[], provers: EthAddress[]): void {
    this.requests.clear();
    this.tips.clear();
    this.changed.clear();
    this.possibleTips = [];
    this.settled.clear();
    this.unreadBlocks = [];
    this.hasNewProof = false;
    this.settledUntil = undefined;
    this.isLoaded = false;
    this.beneficiaries = new Set([...payees, ...provers].map(String));
    this.provers = new Set(provers.map(String));
  }

  /** Whether an address belongs to the operator. */
  public readonly isOurs = (address: EthAddress): boolean => this.beneficiaries.has(address.toString());

  /** Has to be called after each change to the store of requests. */
  public onRequestsChanged({ updated, removed, hasNewProof = false }: RelayRequestChanges): void {
    this.hasNewProof ||= hasNewProof;
    [...updated, ...removed].forEach(id => this.changed.set(id.toString(), id));
  }

  public get hasChanges(): boolean {
    return !this.isLoaded || this.hasNewProof || this.changed.size > 0;
  }

  /** Whether it still has to look at any of some requests. */
  public hasToCheckAny(ids: Iterable<string>): boolean {
    for (const id of ids) {
      const entry = this.requests.get(id);
      if (this.changed.has(id) || (entry && !entry.isClosed && !entry.ready && entry.waitsFor === 'not-checked')) {
        return true;
      }
    }
    return false;
  }

  /**
   * Returns why the L2 blocks of some won tips that the store dropped could not be read again in the last update. The next
   * ones try again.
   */
  public getUnreadBlocks(): string[] {
    return this.unreadBlocks;
  }

  /**
   * Returns the requests that could be settled the last time that they were checked.
   * @param state - Leaves out the tips that are worth less than the gas to settle them in the next block of this state.
   */
  public getReady(state?: CanonicalL1State): ReadySettlement[] {
    return this.getTracked(state).flatMap(({ ready }) => ready ?? []);
  }

  /**
   * Returns the requests that may still owe something, whether or not they can be settled now. They count until a final L1
   * block says that they do not. A latency tip only counts once a final block says that a prover of the operator won it.
   * @param state - Leaves out the same tips as in {@link getReady}.
   */
  public getOpen(state?: CanonicalL1State): { count: number; oldest: bigint | undefined } {
    const requests = this.getTracked(state).filter(({ isClosed }) => !isClosed);
    const times = compactArray(requests.map(({ createdAt }) => createdAt));
    return { count: requests.length, oldest: times.length > 0 ? minBigint(...times) : undefined };
  }

  /** Returns all that the vault owes or may owe to the operator, apart from what it already has for it, each thing once. */
  public getClaims(): Claim[] {
    const open = [...this.requests.values()].filter(({ isClosed }) => !isClosed);
    return [
      ...open.map(({ id, ready, waitsFor, estimate }) => ({ id, ready, waitsFor, estimate })),
      ...this.possibleTips.map(tip =>
        // The vault already paid it to a balance.
        tip && this.settled.has(tip.id.toString())
          ? { id: tip.id, waitsFor: 'not-final' as const }
          : { id: tip?.id, estimate: tip?.estimate, waitsFor: 'tip-undecided' as const },
      ),
    ];
  }

  private getTracked(state?: CanonicalL1State): TrackedRequest[] {
    const minWei = state ? VAULT_GAS.settle.least * state.nextBlock.baseFee : 0n;
    return [...this.requests.values()].filter(
      ({ tip }) => !state || tip === undefined || aztecToWei(tip.amount, state.ethPerFeeAsset) >= minWei,
    );
  }

  /** Checks again the requests that can be settled, because something may have settled them. */
  public recheckReady(): void {
    for (const request of this.requests.values()) {
      request.checkAtMs = request.ready ? 0 : request.checkAtMs;
    }
  }

  /** Checks again all the requests, except those that wait for a proof, also if the vault refused them not long ago. */
  public recheckAll(): void {
    for (const request of this.requests.values()) {
      request.checkAtMs = 0;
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
    // Before reading the proofs, so that another one in the meantime is not lost.
    this.hasNewProof = false;
    await this.readTips(signal);
    await this.decideTips(state, getFinalState);
    await this.recheckSettled(state);
    const due = await this.getDue(state);
    due.sort((a, b) => a.checkAtMs - b.checkAtMs);
    await this.check(due.slice(0, MAX_CHECKS_PER_PASS), state, getFinalState);
    // What it learned can change the store, such as when it finds again a tip that it had dropped.
    return due.length > MAX_CHECKS_PER_PASS || this.changed.size > 0;
  }

  /**
   * Finds out about how much the requests that cannot be settled may pay, from the receipts of their executions and their
   * terms. Only looks at some of them each time.
   */
  public async estimateWaiting(state: CanonicalL1State, signal: AbortSignal): Promise<void> {
    const { number } = state.block;
    const isOld = ({ estimate, estimatedAt }: TrackedRequest) =>
      estimatedAt === undefined ||
      estimatedAt > number ||
      number - estimatedAt >= (estimate === undefined ? 1n : ESTIMATE_BLOCKS);
    const due = [...this.requests.values()]
      .filter(entry => !entry.isClosed && !entry.ready && entry.waitsFor !== 'not-final' && isOld(entry))
      .sort((a, b) => Number((a.estimatedAt ?? -1n) - (b.estimatedAt ?? -1n)))
      .slice(0, MAX_CHECKS_PER_PASS);
    for (const entry of due) {
      signal.throwIfAborted();
      const request = await this.deps.tracker.requests.get(entry.id);
      entry.estimate = request && (await this.estimate(request, state));
      entry.estimatedAt = number;
    }
    for (const tip of compactArray(this.possibleTips)) {
      signal.throwIfAborted();
      tip.estimate ??= await computeNetTip(tip.amount, tip.latencyDeadline, state);
    }
  }

  private async estimate(
    { id, core, attempted, tipProver }: RelayRequest,
    state: CanonicalL1State,
  ): Promise<bigint | undefined> {
    const terms = unpackRelayTerms(core);
    const tip = tipProver ? await computeNetTip(terms.latencyTip, terms.latencyDeadline, state) : 0n;
    if (!attempted) {
      return tip;
    }
    const executor = await state.getExecutor(terms.executionAuthorityId);
    const receipt = executor && (await state.getReceipt(executor, id));
    if (!receipt) {
      return undefined;
    }
    return this.isOurs(receipt.payee) ? tip + receipt.gasPayment + (await computeNetRelayTip(terms, state)) : tip;
  }

  /**
   * Whether the operator may win latency tips, or have won them, in blocks that the store does not have yet, because the
   * node or the relayer are behind.
   */
  public async mayMissTips(state: CanonicalL1State): Promise<boolean> {
    if (this.provers.size === 0) {
      return false;
    }
    const { blockSource, tracker } = this.deps;
    const { proposed } = await tracker.requests.getL2Tips();
    const proofs = await tracker.requests.getCommittedProofs();
    if (proofs.length > 0) {
      const checkpoint = (await blockSource.getBlockData({ number: proposed.number }))?.checkpointNumber ?? 0;
      const hasAll = proposed.number >= (await blockSource.getBlockNumber());
      if (proofs.some(({ toCheckpoint }) => toCheckpoint > checkpoint || (toCheckpoint === checkpoint && !hasAll))) {
        return true;
      }
    }
    const provenBlock = await blockSource.getBlockNumber({ tag: 'proven' });
    if (!provenBlock) {
      // Nothing is proven for the node, so all the proofs of L1 are new.
      return this.hasOwnProof(0, state);
    }
    if (proposed.number < provenBlock) {
      return true;
    }
    const data = await blockSource.getBlockData({ number: provenBlock });
    return !data || this.hasOwnProof(data.checkpointNumber, state);
  }

  /** Whether a prover of the operator was the first to prove a checkpoint after one, or there are too many to know. */
  private async hasOwnProof(after: number, state: CanonicalL1State): Promise<boolean> {
    const last = await state.getProvenCheckpoint();
    if (last - after > MAX_UNKNOWN_CHECKPOINTS) {
      return true;
    }
    for (let checkpoint = after + 1; checkpoint <= last; checkpoint++) {
      const prover = await state.getFirstProver(CheckpointNumber(checkpoint));
      if (prover && this.provers.has(prover.toString())) {
        return true;
      }
    }
    return false;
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
      const income = request.ready?.income;
      this.retryLater(request);
      request.estimate = income ?? request.estimate;
    }
  }

  /** Takes out the requests that someone settled since the last time, so that what they paid is not counted twice. */
  private async recheckSettled(state: CanonicalL1State): Promise<void> {
    const { number } = state.block;
    const oldest = number > REORG_BLOCKS ? number - REORG_BLOCKS : 0n;
    if (this.settledUntil !== undefined && this.settledUntil < oldest) {
      // Many RPCs do not look for events in that many blocks.
      this.recheckReady();
    }
    this.settled.clear();
    if ([...this.requests.values()].some(({ ready }) => ready) || this.possibleTips.some(tip => tip)) {
      for (const id of await state.getSettledRequests(oldest)) {
        this.settled.add(id.toString());
        const request = this.requests.get(id.toString());
        if (request?.ready) {
          request.ready = undefined;
          request.waitsFor = 'not-checked';
          request.checkAtMs = 0;
        }
      }
    }
    this.settledUntil = number;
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

  /** Marks the tips that new proofs can win, and reads what changed with that and with anything else. */
  private async readTips(signal: AbortSignal): Promise<void> {
    try {
      await this.deps.tracker.requests.markTips(signal);
      await this.readChanges(signal);
    } catch (err) {
      this.hasNewProof = true;
      throw err;
    }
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
        }
      } catch (err) {
        this.changed.set(key, id);
        throw err;
      }
    }
  }

  private track(request: RelayRequest): void {
    const { id, core, attempted, tipProver, isTipDeferred } = request;
    const key = id.toString();
    const { latencyTip: amount, latencyDeadline } = unpackRelayTerms(core);
    const createdAt = isIncluded(request) ? request.inclusion.blockTimestamp : undefined;
    if (attempted) {
      this.requests.set(key, { id, createdAt, checkAtMs: 0, tries: 0, waitsFor: 'not-checked' });
    } else if (amount > 0n && isIncluded(request) && !isTipDeferred && this.provers.size > 0) {
      const { checkpointNumber: checkpoint, blockNumber, blockTimestamp: createdAt } = request.inclusion;
      this.tips.set(key, { id, amount, checkpoint, blockNumber, createdAt, latencyDeadline, tipProver });
    }
  }

  /**
   * Finds out who won the tips, also those that the store dropped. Only final blocks count, so the answer never changes.
   * What it says is saved before anything relies on it, and what is not saved is tried again. A block that cannot be read
   * again does not hold back the rest.
   */
  private async decideTips(state: CanonicalL1State, getFinalState: () => Promise<CanonicalL1State>): Promise<void> {
    const { tracker } = this.deps;
    this.possibleTips = [];
    this.unreadBlocks = [];
    const blocks = await tracker.requests.getIncompleteBlocks();
    const tips = new Map<CheckpointNumber, UndecidedTip[]>();
    for (const tip of this.tips.values()) {
      const others = tips.get(tip.checkpoint);
      others ? others.push(tip) : tips.set(tip.checkpoint, [tip]);
    }
    const checkpoints = unique([...tips.keys(), ...blocks.map(({ checkpoint }) => checkpoint)]).sort((a, b) => a - b);
    const undecided: CheckpointNumber[] = [];
    for (const checkpoint of checkpoints) {
      const finalState = undecided.length === 0 ? await getFinalState() : undefined;
      const prover = await finalState?.getFirstProver(checkpoint);
      if (!prover) {
        undecided.push(checkpoint);
        continue;
      }
      const winner = this.provers.has(prover.toString()) ? prover : undefined;
      const decided = tips.get(checkpoint) ?? [];
      const changed = decided.filter(({ tipProver }) => tipProver?.toString() !== winner?.toString());
      await tracker.requests.setTipProver(
        changed.map(({ id }) => id),
        winner,
      );
      for (const { id, amount, blockNumber, createdAt } of decided) {
        this.tips.delete(id.toString());
        if (winner) {
          const tip = { amount, blockNumber };
          const entry: TrackedRequest = { id, createdAt, checkAtMs: 0, tries: 0, tip, waitsFor: 'not-checked' };
          this.requests.set(id.toString(), entry);
        }
      }
      for (const block of blocks.filter(block => block.checkpoint === checkpoint)) {
        try {
          await (winner ? this.restore(block, winner) : tracker.requests.dismissBlock(block));
        } catch (err) {
          this.unreadBlocks.push(describeUnread(block, err));
        }
      }
    }
    this.possibleTips = await this.findPossibleTips(undecided, tips, blocks, state);
  }

  /**
   * Reads again some of the blocks of the latency tips that the store had no room for, while there is. Those that cannot be
   * read are left for another collection.
   * @param until - Last L2 block to read, and to take tips from.
   * @returns Whether it read any, how many are left, why some could not be read, and the requests to settle: those that it
   * found and, if there are blocks left without room, the tips that can be settled, since they take it.
   */
  public async restoreDeferred(
    until: BlockNumber,
    signal: AbortSignal,
  ): Promise<{ isAnyRead: boolean; left: number; errors: string[]; toSettle: Fr[] }> {
    const { requests } = this.deps.tracker;
    const toSettle: Fr[] = [];
    const errors: string[] = [];
    let isAnyRead = false;
    for (const block of await requests.getDeferredBlocks(MAX_RESTORED_BLOCKS_PER_PASS, until)) {
      signal.throwIfAborted();
      if (!requests.hasRoomForTips) {
        const tips = this.getTracked().filter(({ tip }) => tip && tip.blockNumber <= until);
        toSettle.push(...tips.flatMap(({ ready }) => ready?.id ?? []));
        break;
      }
      isAnyRead = true;
      try {
        toSettle.push(...(await this.restore(block, block.prover)));
      } catch (err) {
        signal.throwIfAborted();
        errors.push(describeUnread(block, err));
        await requests.setMissingBlock(block, block.prover);
      }
    }
    const { available: left } = await requests.countDeferredBlocks(until);
    return { isAnyRead, left, errors, toSettle };
  }

  /** Reads again a block of won tips. The store keeps those that have room, and defers the rest. */
  private async restore(block: Pick<IncompleteBlock, 'blockNumber' | 'checkpoint'>, winner: EthAddress): Promise<Fr[]> {
    const { tracker } = this.deps;
    const found = await tracker.restoreTips(block, winner);
    if (!found) {
      await tracker.requests.setMissingBlock(block, winner);
    }
    return found ?? [];
  }

  /**
   * Returns the tips of some checkpoints that a prover of the operator committed to, or won on the last L1 block. There is
   * an undefined one for each block that the store dropped tips from.
   */
  private async findPossibleTips(
    checkpoints: CheckpointNumber[],
    tips: Map<CheckpointNumber, UndecidedTip[]>,
    blocks: IncompleteBlock[],
    state: CanonicalL1State,
  ): Promise<(UndecidedTip | undefined)[]> {
    const possible: (UndecidedTip | undefined)[] = [];
    let isProven = true;
    for (const checkpoint of checkpoints) {
      const prover: EthAddress | undefined = isProven ? await state.getFirstProver(checkpoint) : undefined;
      isProven = prover !== undefined;
      const isWon = prover !== undefined && this.provers.has(prover.toString());
      possible.push(...(tips.get(checkpoint) ?? []).filter(({ tipProver }) => isWon || tipProver));
      const own = blocks.filter(block => block.checkpoint === checkpoint && (isWon || block.committedProver));
      possible.push(...own.map(() => undefined));
    }
    return possible;
  }

  private async check(
    tracked: TrackedRequest[],
    state: CanonicalL1State,
    getFinalState: () => Promise<CanonicalL1State>,
  ): Promise<void> {
    const { tracker, reservations, inFlight, vault, dateProvider, log } = this.deps;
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
        this.retryLater(entry, request, 'not-in-chain');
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
          entry.waitsFor = 'execution-pending';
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
        entry.waitsFor = 'not-final';
        entry.checkAtMs = dateProvider.now() + RECHECK_DONE_MS;
        done.push(item);
        continue;
      }
      entry.ready = { ...item, payments, income, gasUsed, createdAt };
      entry.checkAtMs = dateProvider.now() + RECHECK_READY_MS;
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
    const forgotten = forgettable.filter(id => !recent.has(id.toString()) && !inFlight.has(id));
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
        entry.waitsFor = 'not-proven';
        entry.oldStateBlock = state.block.number;
        entry.checkAtMs = this.deps.dateProvider.now();
      } else {
        this.retryLater(entry, request, 'no-witness');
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
    entry.waitsFor = 'not-proven';
    entry.awaitedBlock = blockNumber;
    entry.checkAtMs = this.deps.dateProvider.now();
    entry.tries = 0;
    entry.oldStateBlock = undefined;
  }

  /** Waits longer after each try, but not past the next deadline of the request, since that can change the answer. */
  private retryLater(entry: TrackedRequest, request?: RelayRequest, waitsFor: CollectionWaitReason = 'refused'): void {
    const now = this.deps.dateProvider.now();
    const { deadline = 0n, latencyDeadline = 0n } = request ? unpackRelayTerms(request.core) : {};
    const deadlines = [deadline, latencyDeadline]
      .map(time => Number(time + DEADLINE_MARGIN_S) * 1000)
      .filter(time => time > now);
    const delay = Math.min(MIN_RETRY_MS * 2 ** Math.min(entry.tries, 10), MAX_RETRY_MS);
    entry.ready = undefined;
    entry.waitsFor = waitsFor;
    entry.tries++;
    entry.checkAtMs = Math.min(now + delay, ...deadlines);
  }
}

function describeUnread({ blockNumber }: Pick<IncompleteBlock, 'blockNumber'>, err: unknown): string {
  return `Could not read again L2 block ${blockNumber}, with latency tips: ${describeError(err)}`;
}
