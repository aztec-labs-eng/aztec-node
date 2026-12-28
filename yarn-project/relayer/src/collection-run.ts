import { type L1Attempt, isIrreversibleAttempt } from '@aztec-labs/ethereum/l1-attempts';
import { compactArray } from '@aztec-labs/foundation/collection';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { CollectionRun } from '@aztec-labs/stdlib/interfaces/server';
import type { Hex } from 'viem';

import type { SavedCollectionRun } from './request-store.js';
import type { ReadySettlement } from './settlement-batch.js';
import { getVaultAction } from './work-keys.js';

const MINUTE_MS = 60_000;
/** How long a run goes on without a transaction that works, such as while gas costs more than the node pays. */
const MAX_IDLE_MS = 30 * MINUTE_MS;
/** How long a run goes on in any case, so that others cannot make it spend gas forever. */
const MAX_RUN_MS = 6 * 60 * MINUTE_MS;

/** Transactions of a run that can revert, each of which costs gas. Others may settle the same requests right before. */
const MAX_REVERTED = 5;

type RunTransaction = CollectionRun['transactions'][number];

/**
 * A collection that the operator asked for: what it includes, what it sent, and when it ends. It only settles the requests
 * that could be settled when it started and the tips that the store had no room for, so that new ones do not prolong it.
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
  private readonly refused = new Set<string>();
  private readonly transactions = new Map<Hex, RunTransaction>();

  private constructor(
    saved: SavedCollectionRun,
    /** Transactions from before the run. */
    private readonly earlier: ReadonlySet<Hex>,
  ) {
    this.startedAt = saved.startedAt;
    this.endedAt = saved.endedAt;
    this.state = saved.state;
    this.isEndSaved = saved.state !== 'running';
    this.lastProgressMs = saved.startedAt;
  }

  public static start(now: number, attempts: L1Attempt[]): ManualCollection {
    return new ManualCollection({ startedAt: now, state: 'running' }, new Set(attempts.map(({ hash }) => hash)));
  }

  /** Takes one from the store. If it did not end, it was interrupted, and it does not go on. */
  public static load(saved: SavedCollectionRun, attempts: L1Attempt[]): ManualCollection {
    const run = new ManualCollection(saved, new Set(attempts.map(({ hash }) => hash)));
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

  /** Gives it more time, because it did something other than a transaction. */
  public recordProgress(now: number): void {
    this.lastProgressMs = now;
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

  /** Follows the transactions that were sent since it started, also after it ends. */
  public follow(attempts: L1Attempt[], now: number): void {
    for (const attempt of attempts) {
      const { hash, work, state } = attempt;
      const known = this.transactions.get(hash);
      const action = compactArray(work.map(({ key }) => getVaultAction(key))).at(0);
      if (!action || this.earlier.has(hash) || (!known && !this.isRunning)) {
        continue;
      }
      const current = { hash, action, state: getState(state), isFinal: isIrreversibleAttempt(attempt) };
      if (current.state === 'included' && known?.state !== 'included') {
        this.lastProgressMs = now;
      }
      this.transactions.set(hash, current);
    }
  }

  /** Returns why it has to give up, whatever is left, or undefined if it does not. */
  public getEndReason(now: number): string | undefined {
    if (now - this.lastProgressMs >= MAX_IDLE_MS || now - this.startedAt >= MAX_RUN_MS) {
      return 'It took too long';
    }
    const reverted = [...this.transactions.values()].filter(({ state }) => state === 'reverted');
    return reverted.length >= MAX_REVERTED ? `${reverted.length} transactions reverted` : undefined;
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
      transactions: [...this.transactions.values()],
      blockers: [...this.blockers],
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
