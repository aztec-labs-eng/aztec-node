import type { BlockNumber } from '@aztec-labs/foundation/branded-types';
import { partition } from '@aztec-labs/foundation/collection';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import { unpackRelayTerms } from '@aztec-labs/relay-lib';
import type { TxHash } from '@aztec-labs/stdlib/tx';

import type { ExecutionPolicy } from './execution-policy.js';
import { type IncludedRelayRequest, type PendingRelayRequest, getInclusionKey } from './request.js';
import type { RelayWorkerConfig } from './worker-config.js';

/** Most L1 blocks between two tries of a request that L1 rejects. */
const MAX_BLOCKS_BETWEEN_TRIES = 50n;

/** How long to keep a request after its time has passed on L1, in seconds, since a reorg can take the time back. */
const EXPIRY_MARGIN_S = 900n;

/** What has to happen before a request is tried again. */
type Wait =
  | { until: 'proof'; blockNumber: BlockNumber }
  /** Or an earlier block, if its base fee is not above the one given. */
  | { until: 'l1-block'; number: bigint; maxBaseFee?: bigint }
  /** The last block that can have its transaction, which a private endpoint accepted. */
  | { until: 'end-of-window'; lastBlock: bigint }
  | { until: 'time'; ms: number }
  /** The end of the lookup of its arguments. */
  | { until: 'lookup' }
  /** Only another L2 block with the request can change the result. */
  | { until: 'new-inclusion' };

/** A request that the relayer can execute, and when to try it. */
export type WorkItem = {
  readonly id: Fr;
  /** Changes if another transaction or block includes the request. */
  readonly inclusionKey: string;
  /** Unset if its transaction is still in the mempool. */
  readonly blockNumber?: BlockNumber;
  /** The transaction with the request, if no block has it. */
  readonly pendingTx?: TxHash;
  /** Whether it can only be executed once its block is in a checkpoint on L1. */
  readonly waitsForCheckpoint: boolean;
  readonly relayTip: bigint;
  /** What makes the store keep it already, so that executing it takes less room. */
  attempted: boolean;
  isTipSelected: boolean;
  /** Last time at which it can be executed, in seconds. */
  readonly endsAt: bigint;
  wait?: Wait;
  /** Times that it was tried without executing it, unless it was because of an error. */
  tries: number;
  /** Transactions that a private endpoint accepted and that no block had, which are not the fault of the request. */
  misses: number;
  /** Errors in a row. */
  errors: number;
  /** Whether it had to be tried again through no fault of its own. Only counts as a try from the second time on. */
  wasUnlucky: boolean;
  /** Whether its arguments were found since it was last looked at. */
  hasNewArgs: boolean;
  /** Whether it had to wait for a proof, until something counts it. */
  waitedForProof: boolean;
  /** Whether the operator was told that it costs more than the limit of what is in flight. */
  warnedOfLimit: boolean;
  /** Order in which the requests were last looked at. */
  turn: number;
};

/** The subset of a queued item needed by consumers that act on requests waiting for a proof. */
export type ProofWaitingItem = Readonly<
  Pick<WorkItem, 'id' | 'inclusionKey' | 'blockNumber' | 'waitsForCheckpoint' | 'relayTip'>
>;

/** Compares two items in descending order of their relay tip. */
export function compareByRelayTipDesc(
  a: Pick<ProofWaitingItem, 'relayTip'>,
  b: Pick<ProofWaitingItem, 'relayTip'>,
): number {
  return a.relayTip === b.relayTip ? 0 : a.relayTip > b.relayTip ? -1 : 1;
}

/** What the L2 chain and the clock say about which requests are ready. */
export type L2View = {
  nowMs: number;
  provenBlock: BlockNumber;
  /** Last L2 block that is in a checkpoint on L1. */
  checkpointedBlock: BlockNumber;
};

/** The last L1 block, and the time and base fee of the next one, in seconds and in wei. */
export type L1View = { blockNumber: bigint; nextTimestamp: bigint; nextBaseFee: bigint };

/**
 * The requests that can be executed, with when to try each and in which order. It is only in memory, because after a
 * restart it is right to try them all again. The store of requests limits how many there can be.
 */
export class WorkQueue {
  private readonly items = new Map<string, WorkItem>();
  private lastTurn = 0;
  private nextOrder = 0;

  constructor(
    private readonly config: Pick<RelayWorkerConfig, 'monitoringWindowS' | 'initialRetryDelayMs' | 'maxRetryDelayMs'>,
    private readonly policy: Pick<ExecutionPolicy, 'getTiming'>,
  ) {}

  /**
   * Adds a request. If it is already there, it only starts over if its transaction or its block are others.
   * @param tries - Times that it was tried before the queue existed.
   */
  public put(request: IncludedRelayRequest | PendingRelayRequest, tries = 0): void {
    const key = request.id.toString();
    const inclusionKey = getInclusionKey(request);
    const { attempted, isTipSelected } = 'attempted' in request ? request : { attempted: false, isTipSelected: false };
    const current = this.items.get(key);
    if (current?.inclusionKey === inclusionKey) {
      Object.assign(current, { attempted, isTipSelected });
      return;
    }
    const { relayTip, deadline } = unpackRelayTerms(request.core);
    const { inclusion, txHash } = request;
    const startsAt = inclusion ? (request.anchorTimestamp ?? inclusion.blockTimestamp) : request.anchorTimestamp;
    const windowEnd = startsAt + BigInt(this.config.monitoringWindowS);
    // Read the live policy without retaining the rest of the request or resetting retry state.
    const { app } = request.core;
    const { policy } = this;
    this.items.set(key, {
      id: request.id,
      inclusionKey,
      ...(inclusion ? { blockNumber: inclusion.blockNumber } : { pendingTx: txHash }),
      get waitsForCheckpoint() {
        return policy.getTiming(app) === 'l1-checkpoint';
      },
      relayTip,
      attempted,
      isTipSelected,
      endsAt: deadline < windowEnd ? deadline : windowEnd,
      tries,
      misses: 0,
      errors: 0,
      wasUnlucky: false,
      hasNewArgs: false,
      waitedForProof: false,
      warnedOfLimit: false,
      turn: ++this.lastTurn,
    });
  }

  /**
   * Replaces the requests whose transactions are in the mempool. Those that are already there go on as they were, and a
   * request that is in a block does not change.
   * @param getTries - Returns the times that a request was tried before the queue existed.
   */
  public setPending(requests: PendingRelayRequest[], getTries: (id: Fr) => number | undefined): void {
    const keys = new Set(requests.map(getInclusionKey));
    [...this.items.values()]
      .filter(({ pendingTx, inclusionKey }) => pendingTx && !keys.has(inclusionKey))
      .forEach(({ id }) => this.delete(id));
    for (const request of requests) {
      if (!this.items.has(request.id.toString())) {
        this.put(request, getTries(request.id));
      }
    }
  }

  /** Number of requests in the queue. */
  public get size(): number {
    return this.items.size;
  }

  public delete(id: Fr): void {
    this.items.delete(id.toString());
  }

  /** Removes a request that is not in a block any more, unless it is there because of its transaction in the mempool. */
  public deleteIncluded(id: Fr): void {
    if (!this.items.get(id.toString())?.pendingTx) {
      this.delete(id);
    }
  }

  /** Returns whether a request may be tried again, in an L1 block with some timestamp or later. */
  public canRetry(id: string, nextTimestamp: bigint): boolean {
    const item = this.items.get(id);
    return item !== undefined && nextTimestamp <= item.endsAt && item.wait?.until !== 'new-inclusion';
  }

  /**
   * Returns whether a request missed all the blocks of a transaction that a private endpoint accepted. It is tried again
   * without any delay, so it gives way to the calls to the vault that cannot wait, as those that were never tried do.
   */
  public hasMissed(id: string): boolean {
    return (this.items.get(id)?.misses ?? 0) > 0;
  }

  /** Returns whether nothing that is known now keeps a request from being tried, on L2 or on an L1 block. */
  public canTry(id: string, view: L2View & L1View): boolean {
    const item = this.items.get(id);
    return item !== undefined && isReady(item, view) && isDue(item, view);
  }

  /** Returns the requests that nothing on L2 holds back. L1 can still do. */
  public getReady(view: L2View): WorkItem[] {
    return [...this.items.values()].filter(item => isReady(item, view));
  }

  /**
   * Returns the requests in blocks that wait for a proof, which L1 can still take after it.
   * @param opts.withNextCheckpoint - Whether to add those that nobody has tried yet because they wait for their checkpoint.
   *   They may need a proof or not.
   */
  public getWaitingForProof(
    { nowMs, provenBlock, checkpointedBlock }: L2View,
    { withNextCheckpoint = false } = {},
  ): WorkItem[] {
    const isWaiting = (item: WorkItem) =>
      item.wait
        ? item.wait.until === 'proof' && item.wait.blockNumber > provenBlock
        : withNextCheckpoint && isBeforeCheckpoint(item, checkpointedBlock);
    return [...this.items.values()].filter(
      item => !item.pendingTx && isWaiting(item) && nowMs <= Number(item.endsAt) * 1000,
    );
  }

  /** Returns which of the ready requests to try on an L1 block, and drops those whose time has passed. */
  public getDue(ready: WorkItem[], view: L1View): WorkItem[] {
    ready.filter(({ endsAt }) => view.nextTimestamp > endsAt + EXPIRY_MARGIN_S).forEach(({ id }) => this.delete(id));
    return ready.filter(item => isDue(item, view));
  }

  /** Returns whether there is any of the ready requests to try on an L1 block. */
  public isAnyDue(ready: WorkItem[], view: L1View): boolean {
    return ready.some(item => isDue(item, view));
  }

  /**
   * Iterates over the requests to try first. Takes turns between five orders, so that no kind of request can keep the
   * others waiting, however many there are: highest tip, earliest deadline and longest without a look, for those that
   * never failed nor missed a block, and longest without a look for the rest. Those with new arguments have an order of
   * their own, since their arguments get old. The turns go on where the last iteration ended.
   */
  public *take(items: WorkItem[], limit: number): Generator<WorkItem> {
    const [withNewArgs, others] = partition(items, ({ hasNewArgs }) => hasNewArgs);
    const [failed, fresh] = partition(others, ({ tries, misses, errors }) => tries > 0 || misses > 0 || errors > 0);
    const orders = [
      firstBy(fresh, limit, (a, b) => a.relayTip > b.relayTip),
      firstBy(fresh, limit, (a, b) => a.endsAt < b.endsAt),
      firstBy(fresh, limit, (a, b) => a.turn < b.turn),
      firstBy(failed, limit, (a, b) => a.turn < b.turn),
      firstBy(withNewArgs, limit, (a, b) => a.turn < b.turn),
    ];
    const taken = new Set<WorkItem>();
    let emptyOrders = 0;
    while (taken.size < limit && emptyOrders < orders.length) {
      const item = orders[this.nextOrder].find(item => !taken.has(item));
      this.nextOrder = (this.nextOrder + 1) % orders.length;
      if (!item) {
        emptyOrders++;
        continue;
      }
      emptyOrders = 0;
      taken.add(item);
      item.turn = ++this.lastTurn;
      item.hasNewArgs = false;
      yield item;
    }
  }

  /** Waits for the proof of an L2 block. */
  public waitForProof(item: WorkItem, blockNumber: BlockNumber): void {
    item.errors = 0;
    item.wait = { until: 'proof', blockNumber };
    item.waitedForProof = true;
  }

  /** Tries again the requests that wait for a proof, since their messages may be in earlier blocks now. */
  public recheckProofs(): void {
    for (const item of this.items.values()) {
      if (item.wait?.until === 'proof') {
        item.wait = undefined;
      }
    }
  }

  /**
   * Waits for a later L1 block. Each time takes one block more than the last, because the author of a request does not
   * pay for the tries that fail.
   * @param opts.isUnlucky - Whether the request may not be to blame, such as when a new L1 block came in the middle.
   * @param opts.maxBaseFee - Does not wait for longer once the base fee is this or less, if it was too expensive.
   */
  public waitForL1Block(
    item: WorkItem,
    currentBlock: bigint,
    { isUnlucky = false, maxBaseFee }: { isUnlucky?: boolean; maxBaseFee?: bigint } = {},
  ): void {
    if (isUnlucky && !item.wasUnlucky) {
      item.wasUnlucky = true;
    } else {
      item.tries++;
    }
    const blocks = BigInt(Math.max(item.tries, 1));
    item.errors = 0;
    item.wait = {
      until: 'l1-block',
      number: currentBlock + (blocks < MAX_BLOCKS_BETWEEN_TRIES ? blocks : MAX_BLOCKS_BETWEEN_TRIES),
      maxBaseFee,
    };
  }

  /**
   * Waits for the last L1 block that can have a transaction which a private endpoint accepted, and not any longer. Does not
   * count as a try, so that a request which misses many blocks is still tried for each of them.
   */
  public waitForEndOfWindow(item: WorkItem, lastBlock: bigint): void {
    item.misses++;
    item.errors = 0;
    item.wait = { until: 'end-of-window', lastBlock };
  }

  /**
   * Waits for some time after an error, twice as long as after the previous one.
   * @param minDelayMs - Least time to wait, whatever the configuration says.
   */
  public waitAfterError(item: WorkItem, nowMs: number, minDelayMs = 0): void {
    const { initialRetryDelayMs, maxRetryDelayMs } = this.config;
    const delayMs = Math.max(Math.min(initialRetryDelayMs * 2 ** item.errors, maxRetryDelayMs), minDelayMs);
    item.errors++;
    this.waitUntil(item, nowMs + delayMs);
  }

  /** Waits until some time, through no fault of the request. */
  public waitUntil(item: WorkItem, ms: number): void {
    item.wait = { until: 'time', ms };
  }

  /** Waits until {@link endLookup} says that its arguments were found, or something else changes its wait. */
  public waitForLookup(item: WorkItem): void {
    item.wait = { until: 'lookup' };
  }

  /** Tries a request again now that its arguments were found. */
  public endLookup(item: WorkItem): void {
    item.wait = undefined;
    item.hasNewArgs = true;
  }

  /** Does not try a request again unless another transaction or block includes it. */
  public stop(item: WorkItem): void {
    item.wait = { until: 'new-inclusion' };
  }
}

/** Returns whether a request still waits for its block to be in a checkpoint on L1. */
function isBeforeCheckpoint({ waitsForCheckpoint, blockNumber }: WorkItem, checkpointedBlock: BlockNumber): boolean {
  return waitsForCheckpoint && (blockNumber === undefined || blockNumber > checkpointedBlock);
}

function isReady(item: WorkItem, { nowMs, provenBlock, checkpointedBlock }: L2View): boolean {
  const { wait } = item;
  if (isBeforeCheckpoint(item, checkpointedBlock)) {
    return false;
  }
  switch (wait?.until) {
    case 'proof':
      return wait.blockNumber <= provenBlock;
    case 'time':
      return wait.ms <= nowMs;
    case 'lookup':
    case 'new-inclusion':
      return false;
    default:
      return true;
  }
}

function isDue({ endsAt, wait }: WorkItem, { blockNumber, nextTimestamp, nextBaseFee }: L1View): boolean {
  const isWaiting =
    (wait?.until === 'l1-block' &&
      wait.number > blockNumber &&
      !(wait.maxBaseFee !== undefined && nextBaseFee <= wait.maxBaseFee)) ||
    (wait?.until === 'end-of-window' && wait.lastBlock > blockNumber);
  return nextTimestamp <= endsAt && !isWaiting;
}

/** Returns the first items in an order, without sorting all of them. */
function firstBy<T>(items: T[], count: number, isBefore: (a: T, b: T) => boolean): T[] {
  const first: T[] = [];
  for (const item of items) {
    if (first.length === count && !isBefore(item, first[count - 1])) {
      continue;
    }
    const index = first.findIndex(other => isBefore(item, other));
    first.splice(index === -1 ? first.length : index, 0, item);
    if (first.length > count) {
      first.pop();
    }
  }
  return first;
}
