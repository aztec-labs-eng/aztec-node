import { type L1Attempt, isIrreversibleAttempt } from '@aztec-labs/ethereum/l1-attempts';
import { BlockNumber } from '@aztec-labs/foundation/branded-types';
import { unique } from '@aztec-labs/foundation/collection';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { CollectionRun } from '@aztec-labs/stdlib/interfaces/server';
import type { Hex } from 'viem';

import type { SavedCollectionRun } from './request-store.js';
import type { ReadySettlement } from './settlement-batch.js';
import { getCollectionTask, getVaultAction, getVaultTask } from './work-keys.js';

const MINUTE_MS = 60_000;
/** How long a run tries to settle without any progress, such as while gas costs more than the node pays. */
const MAX_SETTLING_IDLE_MS = 30 * MINUTE_MS;
/** How long a run goes on without any progress. What is after the settlements has the difference for itself. */
const MAX_IDLE_MS = 60 * MINUTE_MS;

/**
 * Settlements of a run that can revert, and the same for its other transactions. Each one costs gas. Others may settle the
 * same requests right before.
 */
const MAX_REVERTED = 5;

type RunTransaction = CollectionRun['transactions'][number];

/**
 * A collection that the operator asked for: what it includes, what it sent, and when it ends. First it settles the requests
 * that could be settled when it started, and the tips of the L2 blocks until then that the store had no room for. Once that
 * is done, or it gives up on it, it collects once from each beneficiary. All of that is limited when it starts, and it only
 * goes on while there is less of it left, so nobody can prolong it.
 */
export class ManualCollection {
  public state: CollectionRun['state'];
  /** Whether the store knows how it ended. */
  public isEndSaved: boolean;
  /** What keeps it from going on, as of the last pass. */
  public blockers = new Set<string>();

  private readonly startedAt: number;
  private endedAt: number | undefined;
  private lastProgressMs: number;
  /** Requests to settle. Unset until all of them were checked. */
  private scope: Set<string> | undefined;
  private left = 0;
  /** The least deferred L2 blocks that there were left. */
  private leastDeferred = Infinity;
  /** What it could not do, and does not try again. */
  private readonly failures = new Set<string>();
  private isSettlingOver = false;
  private readonly refused = new Set<string>();
  private readonly transactions = new Map<Hex, { task: string; status: RunTransaction }>();

  private constructor(
    saved: SavedCollectionRun,
    /** Transactions from before the run. */
    private readonly earlier: ReadonlySet<Hex>,
    /** Last L2 block whose deferred tips it settles. */
    public readonly untilBlock: BlockNumber,
  ) {
    this.startedAt = saved.startedAt;
    this.endedAt = saved.endedAt;
    this.state = saved.state;
    this.isEndSaved = saved.state !== 'running';
    this.lastProgressMs = saved.startedAt;
  }

  public static start(now: number, attempts: L1Attempt[], untilBlock: BlockNumber): ManualCollection {
    const saved: SavedCollectionRun = { startedAt: now, state: 'running' };
    return new ManualCollection(saved, new Set(attempts.map(({ hash }) => hash)), untilBlock);
  }

  /** Takes one from the store. If it did not end, it was interrupted, and it does not go on. */
  public static load(saved: SavedCollectionRun, attempts: L1Attempt[]): ManualCollection {
    const run = new ManualCollection(saved, new Set(attempts.map(({ hash }) => hash)), BlockNumber.ZERO);
    run.interrupt();
    return run;
  }

  public get isRunning(): boolean {
    return this.state === 'running';
  }

  /** Whether it knows what to settle. */
  public get isReady(): boolean {
    return this.scope !== undefined;
  }

  public setScope(ready: ReadySettlement[]): void {
    this.scope = new Set(ready.map(({ id }) => id.toString()));
    this.left = this.scope.size;
  }

  /** Adds requests that could not be settled when it started. */
  public addToScope(ids: Fr[]): void {
    ids.forEach(id => this.scope?.add(id.toString()));
  }

  /** IDs of the requests to settle. */
  public get requestIds(): Iterable<string> {
    return this.scope ?? [];
  }

  /** Says how many deferred L2 blocks are left. It has more time if there were never so few. */
  public recordDeferred(count: number, now: number): void {
    if (count < this.leastDeferred) {
      this.leastDeferred = count;
      this.lastProgressMs = now;
    }
  }

  /** Remembers something that it could not do, so that it says so when it ends. */
  public recordFailure(reason: string): void {
    this.failures.add(reason);
  }

  public get hasFailures(): boolean {
    return this.failures.size > 0;
  }

  /** Whether it does not settle anything else, although there may be more. */
  public get hasStoppedSettling(): boolean {
    return this.isSettlingOver;
  }

  public includes({ id }: Pick<ReadySettlement, 'id'>): boolean {
    return this.scope?.has(id.toString()) ?? false;
  }

  /** @param left - How many of its requests still owe something. */
  public setLeft(left: number): void {
    this.left = left;
  }

  /** Leaves out a balance that the vault does not pay. */
  public refuse(beneficiary: EthAddress): void {
    this.refused.add(beneficiary.toString());
  }

  public isRefused(beneficiary: EthAddress): boolean {
    return this.refused.has(beneficiary.toString());
  }

  /** Whether it has already collected from a beneficiary. An L1 reorg can undo that. */
  public hasCollected(beneficiary: EthAddress): boolean {
    const ownTask = getCollectionTask(beneficiary);
    return [...this.transactions.values()].some(({ task, status }) => task === ownTask && status.state === 'included');
  }

  /** Follows the transactions that were sent since it started, also after it ends. */
  public follow(attempts: L1Attempt[], now: number): void {
    for (const attempt of attempts) {
      const { hash, work, state } = attempt;
      const known = this.transactions.get(hash);
      const [key] = work.map(({ key }) => key).filter(getVaultAction);
      const action = key && getVaultAction(key);
      const task = key && getVaultTask(key);
      if (!action || !task || this.earlier.has(hash) || (!known && !this.isRunning)) {
        continue;
      }
      const current = { hash, action, state: getState(state), isFinal: isIrreversibleAttempt(attempt) };
      if (current.state === 'included' && known?.status.state !== 'included') {
        this.lastProgressMs = now;
      }
      this.transactions.set(hash, { task, status: current });
    }
  }

  /** Returns why it has to end, whatever is left, or undefined if it does not. */
  public getEndReason(now: number): string | undefined {
    if (now - this.lastProgressMs >= MAX_IDLE_MS) {
      return 'It took too long';
    }
    const reverted = this.countReverted('collect');
    return reverted >= MAX_REVERTED ? `${reverted} transactions to collect reverted` : undefined;
  }

  /** Stops settling if that takes too long or fails too much, and remembers what kept it from going on. */
  public stopSettlingIfOverdue(now: number): void {
    const reverted = this.countReverted('settle');
    const isLate = now - this.lastProgressMs >= MAX_SETTLING_IDLE_MS;
    if (!this.isSettlingOver && (isLate || reverted >= MAX_REVERTED)) {
      this.isSettlingOver = true;
      if (isLate) {
        this.blockers.forEach(blocker => this.failures.add(blocker));
      }
      this.failures.add(isLate ? 'It took too long to settle' : `${reverted} settlements reverted`);
    }
  }

  private countReverted(action: RunTransaction['action']): number {
    return [...this.transactions.values()].filter(
      ({ status }) => status.action === action && status.state === 'reverted',
    ).length;
  }

  /** Ends it if it runs, because the relayer stops or stopped. */
  public interrupt(): void {
    if (this.isRunning) {
      this.state = 'interrupted';
    }
  }

  public end(state: 'finished' | 'incomplete', now: number): void {
    this.state = state;
    this.endedAt = now;
  }

  public toSaved(): SavedCollectionRun {
    const { startedAt, endedAt, state } = this;
    return { startedAt, endedAt, state };
  }

  public toStatus(): CollectionRun {
    return {
      ...this.toSaved(),
      requests: this.scope && { found: this.scope.size, left: this.left },
      transactions: [...this.transactions.values()].map(({ status }) => status),
      blockers: unique([...this.failures, ...this.blockers]),
    };
  }
}

function getState(state: L1Attempt['state']): RunTransaction['state'] {
  switch (state.type) {
    case 'live':
      return 'pending';
    case 'missed':
      return 'missed';
    case 'displaced':
      return 'replaced';
    case 'mined':
      return state.status === 'success' ? 'included' : 'reverted';
  }
}
