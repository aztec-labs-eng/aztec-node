import type { L1Attempt } from '@aztec-labs/ethereum/l1-attempts';
import { compactArray, sum } from '@aztec-labs/foundation/collection';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';

import type { RelayAttempts } from './publisher-pool.js';
import type { CapturedPendingRequest, RelayRequestStore } from './request-store.js';
import type { RelayRequest } from './request.js';
import { getExecutedRequestId } from './work-keys.js';

export { getExecutionWorkKey } from './work-keys.js';

/** What the journal knows about the transactions that were signed to execute a request. */
export type ExecutionHistory = {
  /** Times that a transaction was recorded, which goes up each time that something is signed. */
  attempts: number;
  /**
   * The part of the attempts that were public. The rest say nothing about the request: a private endpoint may not reach
   * the builder of a block, and the journal does not know what it answered.
   */
  publicAttempts: number;
  /** Whether one can land in its target block, or has an outcome that an L1 reorg can undo. Nothing else can be signed. */
  isPending: boolean;
  /** Whether one that was not a cancellation was mined for good. If the executor has no receipt then, it failed. */
  wasMined: boolean;
  /** The only account that can try again, since a transaction of it can still be mined after its target. */
  account?: EthAddress;
};

/**
 * Decides which part of the relayer can execute a request, so that no two do. Every part has to reserve a request here
 * before it executes it, whatever the route.
 *
 * Within the process, there is one reservation per request at most. Across restarts, the mark in the store says that the
 * relayer may have signed something, and the journal what it signed.
 */
export class RequestReservations {
  private readonly reserved = new Set<string>();

  constructor(
    private readonly tracker: { readonly requests: Pick<RelayRequestStore, 'retain' | 'retainPending' | 'release'> },
    private readonly pool: { readonly attempts: Pick<RelayAttempts, 'getAttempts'> },
  ) {}

  public isReserved(id: Fr): boolean {
    return this.reserved.has(id.toString());
  }

  /** Reserves a request, or returns undefined if another part of the relayer has it. */
  public tryReserve(id: Fr): RequestReservation | undefined {
    const key = id.toString();
    if (this.reserved.has(key)) {
      return undefined;
    }
    this.reserved.add(key);
    return new RequestReservation(
      id,
      this.tracker,
      () => this.getHistories().get(key),
      () => this.reserved.delete(key),
    );
  }

  /** Returns what is known about each request with recorded transactions, by its ID. */
  public getHistories(): Map<string, ExecutionHistory> {
    return new Map([...this.getAttemptsById()].map(([id, attempts]) => [id, toHistory(id, attempts)]));
  }

  /** Returns the recorded transactions that execute requests, by the ID of the request. */
  public getAttemptsById(): Map<string, L1Attempt[]> {
    const attemptsById = new Map<string, L1Attempt[]>();
    for (const attempt of this.pool.attempts.getAttempts()) {
      for (const id of compactArray(attempt.work.map(({ key }) => getExecutedRequestId(key)))) {
        attemptsById.set(id, [...(attemptsById.get(id) ?? []), attempt]);
      }
    }
    return attemptsById;
  }
}

/** Exclusive right to execute a request. Has to be ended. */
export class RequestReservation {
  private isMarked = false;

  constructor(
    public readonly id: Fr,
    private readonly tracker: { readonly requests: Pick<RelayRequestStore, 'retain' | 'retainPending' | 'release'> },
    /** Returns what the journal knows about the request now. */
    public readonly getHistory: () => ExecutionHistory | undefined,
    private readonly onEnd: () => void,
  ) {}

  /**
   * Marks in the store that the relayer may sign a transaction for the request. Call it right before that.
   * @param pending - The request, if its transaction is still in the mempool, since the store does not have it then.
   * @returns The request as it is now, or undefined if it is no longer there, if the store has no room to keep it, or
   * if an earlier transaction is pending or was mined for good.
   */
  public async mark(pending?: CapturedPendingRequest): Promise<RelayRequest | undefined> {
    const { requests } = this.tracker;
    this.isMarked = true;
    const request = await (pending ? requests.retainPending(pending) : requests.retain(this.id, { needsRoom: true }));
    const history = this.getHistory();
    return history?.isPending || history?.wasMined ? undefined : request;
  }

  /**
   * Lets others reserve the request. Takes the mark away only if the journal has no transaction for it. If the journal
   * cannot be read, the mark stays, and whoever takes the request later finds out.
   * @param wasRecorded - Keeps the mark in any case.
   */
  public async end({ wasRecorded = false } = {}): Promise<void> {
    try {
      if (this.isMarked && !wasRecorded && !this.getHistory()) {
        await this.tracker.requests.release(this.id);
      }
    } finally {
      this.onEnd();
    }
  }
}

function toHistory(id: string, attempts: L1Attempt[]): ExecutionHistory {
  const missed = attempts.filter(({ state }) => state.type === 'missed');
  const isRetired = missed.some(({ work }) => work.some(({ key, retired }) => retired && key.endsWith(id)));
  return {
    attempts: countAttempts(attempts),
    publicAttempts: countAttempts(attempts.filter(({ route }) => route.type === 'ordinary')),
    isPending:
      isRetired ||
      attempts.some(({ state }) => state.type === 'live' || ('irreversible' in state && !state.irreversible)),
    wasMined: attempts.some(
      ({ state, route }) =>
        state.type === 'mined' && state.irreversible && !(route.type === 'ordinary' && route.kind === 'cancellation'),
    ),
    account: missed.at(0)?.sender,
  };
}

function countAttempts(attempts: L1Attempt[]): number {
  return sum(attempts.map(({ generation }) => generation));
}
