import { partition } from '@aztec-labs/foundation/collection';
import { type Logger, createLogger } from '@aztec-labs/foundation/log';
import { RunningPromise } from '@aztec-labs/foundation/promise';
import { executeTimeout } from '@aztec-labs/foundation/timer';

import type { L1RpcGraderConfig } from './l1_reader.js';

/** Queries the grader sends to a single L1 RPC URL, identified by its index in the configured list. */
export type L1RpcProbes = {
  /** Returns the latest block number the URL reports. The signal aborts the request when the probe times out. */
  getBlockNumber(index: number, signal: AbortSignal): Promise<bigint>;
  /** Returns the chain id the URL reports. The signal aborts the request when the probe times out. */
  getChainId(index: number, signal: AbortSignal): Promise<number>;
};

/** Options for {@link L1RpcGrader}. */
export type L1RpcGraderOptions = {
  /** Grader settings. */
  config: L1RpcGraderConfig;
  /** Chain id every URL must report. A URL on another chain is never used. */
  chainId: number;
  /** Duration of an L1 slot in seconds. The active URL is suspect once its head has not moved for two slots. */
  ethereumSlotDuration: number;
  /** Called with the new order, as indices into the configured URLs, whenever it changes. */
  onOrderChange?: (order: readonly number[]) => void;
  /** Logger for demotions, restorations, chain mismatches and changes in how often URLs are probed. */
  logger?: Logger;
};

/**
 * Tracks whether a URL's recent samples were good or bad. The URL is demoted once `threshold` of its last `window`
 * samples are bad, so a URL that alternates between good and bad answers is still demoted when `threshold` is below
 * `window`. It is restored once `threshold` samples in a row are good.
 */
class SampleWindow {
  private samples: boolean[] = [];
  private goodStreak = 0;
  private demoted = false;

  constructor(
    private readonly threshold: number,
    private readonly window: number,
  ) {}

  public isDemoted(): boolean {
    return this.demoted;
  }

  public record(bad: boolean): void {
    this.samples.push(bad);
    if (this.samples.length > this.window) {
      this.samples.shift();
    }
    this.goodStreak = bad ? 0 : this.goodStreak + 1;

    if (!this.demoted && this.samples.filter(sample => sample).length >= this.threshold) {
      this.demoted = true;
    } else if (this.demoted && this.goodStreak >= this.threshold) {
      this.demoted = false;
      // The bad samples that caused the demotion are still in the window and would demote the URL again at once.
      this.samples = [];
    }
  }
}

type UrlState = {
  /** Whether the URL reported the expected chain id. Checked until a probe succeeds, then never again. */
  chain: 'unchecked' | 'ok' | 'wrong-chain';
  /** Recent samples, where both lagging and failed probes count as bad. */
  samples: SampleWindow;
  /** Blocks behind the head in the URL's last successful probe. A failed probe leaves it as it was. */
  blocksBehind?: bigint;
  /** Whether the URL's last probe failed or timed out. */
  unreachable: boolean;
  /** Block number of the URL's last successful probe. */
  lastBlockNumber?: bigint;
  /**
   * The highest block number the URL reported while probed in every round, and when it first reported it. Cleared by
   * a round that skips the URL, so the time it spent on the sparse schedule never makes it look stalled.
   */
  progress?: { blockNumber: bigint; at: number };
};

type ProbeResult = { type: 'ok'; blockNumber: bigint } | { type: 'unreachable' } | { type: 'wrong-chain' };

/** Why the active URL is suspect, which makes the grader check every URL on each round. */
type SuspectReason = 'unreachable' | 'wrong-chain' | 'regressed' | 'lagging' | 'stalled';

/** Frequent full checks while the active URL is suspect, until enough good rounds in a row clear it. */
type Suspicion = { index: number; reason: SuspectReason; goodRounds: number };

/**
 * Full checks run to confirm that a backup after the active URL went bad, or that a demoted one recovered, for at
 * most a sample window's worth of rounds. Maps each backup awaiting confirmation to what is being confirmed.
 */
type Confirmation = { pending: Map<number, 'demotion' | 'recovery'>; roundsLeft: number };

/** Why every round checks every URL, apart from the round on start and the rounds on the fallback interval. */
type FrequentReason = 'all-demoted' | 'suspect' | 'confirming';

/** The last schedule logged as checking every URL on each round, and since when it has. */
type FrequentChecks = { reason: FrequentReason; url?: string; since: number };

/** What decides which URLs a round probes. Replaced whole on each start, so the schedule always starts afresh. */
type Schedule = {
  /** Whether the next round must check every URL, as the first round after a start does. */
  fullCheckDue: boolean;
  lastFullCheckAt: number;
  suspicion: Suspicion | undefined;
  confirmation: Confirmation | undefined;
  frequent: FrequentChecks | undefined;
};

function newSchedule(): Schedule {
  return {
    fullCheckDue: true,
    lastFullCheckAt: -Infinity,
    suspicion: undefined,
    confirmation: undefined,
    frequent: undefined,
  };
}

/**
 * Probes L1 RPC URLs for their latest block number, and orders the URLs so that requests go to the ones that keep up
 * with the chain. The head is the highest block number any URL has reported so far, so losing the URL that is furthest
 * ahead does not make a lagging one look caught up. A sample is bad when the URL trails the head by more than
 * `l1RpcGraderMaxBlocksBehind` blocks, which also absorbs a shallow reorg, or when its probe fails or times out. Only a
 * probe that answers within that many blocks is good, so a failed probe never counts towards restoring a URL that was
 * demoted for lagging: it stays out until it shows that it caught up.
 *
 * The order is the healthy URLs in the configured order. Demoted URLs are left out, unless `l1RpcGraderKeepDemoted`
 * is set, which puts them after the healthy ones in the configured order. When every URL is demoted, the grader falls
 * back to the configured order. A URL that reports a chain id other than the expected one is never used again, not
 * even in that fallback, so the order is empty when every URL is on the wrong chain.
 *
 * Each round, on `l1RpcGraderIntervalMS`, probes the active URL, which is the first one in the configured order that
 * is not demoted, and every URL ahead of it, which are the demoted ones waiting to recover. The backups after it are
 * checked along with them every `l1RpcGraderFallbackIntervalMS`, so that a URL that answers but falls behind is still
 * compared with the others. A round checks every URL instead when the grader starts, when every URL is demoted, when
 * the active URL is suspect (its probe fails, it reports a lower block number than before or lags the head, or its
 * head has not moved for two L1 slots), and for a few rounds to confirm that a backup went bad or recovered. A round
 * whose active URL looks suspect probes the rest of the URLs right away and grades them all together.
 */
export class L1RpcGrader {
  private readonly states: UrlState[];
  private order: readonly number[];
  private readonly loop: RunningPromise;
  private wasNoneEligible = false;
  private head = -1n;
  private readonly log: Logger;

  private schedule = newSchedule();

  constructor(
    private readonly urls: readonly string[],
    private readonly probes: L1RpcProbes,
    private readonly opts: L1RpcGraderOptions,
  ) {
    const {
      l1RpcGraderThreshold: threshold,
      l1RpcGraderWindow: window,
      l1RpcGraderFallbackIntervalMS: fallbackInterval,
    } = opts.config;
    if (!Number.isInteger(threshold) || threshold < 1 || !Number.isInteger(window) || window < threshold) {
      throw new Error(`Invalid L1 RPC grader settings: need 1 <= threshold (${threshold}) <= window (${window})`);
    }
    if (!Number.isSafeInteger(fallbackInterval) || fallbackInterval <= 0) {
      throw new Error(`Invalid L1 RPC grader fallback interval ${fallbackInterval}: need a positive integer`);
    }
    if (!(opts.ethereumSlotDuration > 0)) {
      throw new Error(`Invalid L1 slot duration ${opts.ethereumSlotDuration} for the L1 RPC grader`);
    }
    this.log = opts.logger ?? createLogger('ethereum:l1-rpc-grader');
    this.states = urls.map(() => ({
      chain: 'unchecked',
      samples: new SampleWindow(threshold, window),
      unreachable: false,
    }));
    this.order = urls.map((_, index) => index);
    this.loop = new RunningPromise(
      () => this.runRound(),
      this.log,
      opts.config.l1RpcGraderIntervalMS,
      err => this.log.warn('Failed to grade L1 RPC URLs', { err }),
    );
  }

  /**
   * Starts probing, with a round that checks every URL right away. It can be started again after {@link stop},
   * keeping what it has learnt about each URL.
   */
  public start(): void {
    // The round on start checks every URL and starts the schedule afresh. Time spent stopped is not time a URL stalled.
    this.schedule = newSchedule();
    for (const state of this.states) {
      state.progress = undefined;
    }
    this.loop.start();
  }

  public stop(): Promise<void> {
    return this.loop.stop();
  }

  /**
   * Returns the order in which requests should try the URLs, as indices into the configured URLs. It is empty only when
   * every URL is on the wrong chain.
   */
  public getOrder(): readonly number[] {
    return this.order;
  }

  /** Probes every URL once and updates the order. */
  public async probeAll(): Promise<void> {
    const now = this.now();
    const activeBefore = this.activeIndex();
    const results = await this.probeEach(this.usable(), []);
    this.grade(results, true, now, activeBefore);
  }

  /** Runs one round on the grader's interval, probing the URLs the schedule calls for. */
  private async runRound(): Promise<void> {
    const now = this.now();
    const active = this.activeIndex();
    if (active === undefined || this.isFullCheckDue(now)) {
      return this.probeAll();
    }

    const usable = this.usable();
    let results = await this.probeEach(
      usable.filter(index => index <= active),
      [],
    );
    if (this.assess(active, results[active], this.headWith(results), now) !== undefined) {
      results = await this.probeEach(
        usable.filter(index => index > active),
        results,
      );
    }
    this.grade(
      results,
      usable.every(index => results[index] !== undefined),
      now,
      active,
    );
  }

  /**
   * Whether this round must check every URL: on start, while the active URL is suspect, while confirming a backup's
   * state, and once the fallback interval has passed since the last round that checked every URL.
   */
  private isFullCheckDue(now: number): boolean {
    return (
      this.schedule.fullCheckDue ||
      this.frequentReason() !== undefined ||
      now - this.schedule.lastFullCheckAt >= this.opts.config.l1RpcGraderFallbackIntervalMS
    );
  }

  /** Probes the given URLs in parallel, adding their results to those already collected this round. */
  private async probeEach(
    indices: number[],
    results: (ProbeResult | undefined)[],
  ): Promise<(ProbeResult | undefined)[]> {
    const probed = await Promise.all(indices.map(index => this.probe(index)));
    const merged = [...results];
    indices.forEach((index, i) => (merged[index] = probed[i]));
    return merged;
  }

  /**
   * Records a round's results, which leave out the URLs it skipped, and updates the order and the schedule. A skipped
   * URL keeps its samples, lag and reachability as they were. `activeBefore` is the active URL before the round's
   * probes ran, since a probe that finds a URL on the wrong chain changes the active URL on its own.
   */
  private grade(
    results: (ProbeResult | undefined)[],
    full: boolean,
    now: number,
    activeBefore: number | undefined,
  ): void {
    const head = this.headWith(results);
    this.head = head;
    const wasDemoted = this.states.map((_, index) => this.isDemoted(index));
    const suspectReasons = this.states.map((_, index) => this.assess(index, results[index], head, now));

    const bad: (boolean | undefined)[] = [];
    for (const [index, state] of this.states.entries()) {
      const result = results[index];
      if (result === undefined) {
        state.progress = undefined;
        continue;
      }
      if (result.type === 'wrong-chain') {
        continue;
      }
      state.unreachable = result.type === 'unreachable';
      if (result.type === 'ok') {
        state.blocksBehind = head - result.blockNumber;
        state.lastBlockNumber = result.blockNumber;
        if (state.progress === undefined || result.blockNumber > state.progress.blockNumber) {
          state.progress = { blockNumber: result.blockNumber, at: now };
        }
      }
      bad[index] = result.type === 'unreachable' || this.isLagging(head, result.blockNumber);
      state.samples.record(bad[index]);
    }

    this.states.forEach((state, index) => {
      const demoted = this.isDemoted(index);
      if (demoted && !wasDemoted[index]) {
        this.log.info(`Demoted L1 RPC URL ${this.describe(index)}`, {
          url: this.describe(index),
          unreachable: state.unreachable,
          blocksBehind: state.blocksBehind,
          head,
        });
      } else if (!demoted && wasDemoted[index]) {
        this.log.info(`Restored L1 RPC URL ${this.describe(index)}`, { url: this.describe(index), head });
      }
    });

    this.updateOrder();
    if (full) {
      this.schedule.fullCheckDue = false;
      this.schedule.lastFullCheckAt = now;
    }
    this.updateSchedule(activeBefore, suspectReasons, bad, wasDemoted, full);
    this.logScheduleChange(now);
  }

  /** Decides from a round's results whether the next rounds must check every URL. */
  private updateSchedule(
    activeBefore: number | undefined,
    suspectReasons: (SuspectReason | undefined)[],
    bad: (boolean | undefined)[],
    wasDemoted: boolean[],
    full: boolean,
  ): void {
    const active = this.activeIndex();
    const activeChanged = active !== activeBefore;
    if (activeChanged) {
      this.schedule.suspicion = undefined;
      this.schedule.confirmation = undefined;
    }
    if (active === undefined) {
      return;
    }

    // A URL that takes over is judged on its own result in this round, so a healthy one returns to the sparse schedule
    // at once, even when the URL it replaced is still down.
    const reason = suspectReasons[active];
    if (this.schedule.suspicion) {
      this.schedule.suspicion.goodRounds = reason === undefined ? this.schedule.suspicion.goodRounds + 1 : 0;
      if (this.schedule.suspicion.goodRounds >= this.opts.config.l1RpcGraderThreshold) {
        this.schedule.suspicion = undefined;
      }
    } else if (reason !== undefined) {
      this.schedule.suspicion = { index: active, reason, goodRounds: 0 };
    }

    // An anomaly in the round the active URL changes is left for the new schedule's next full check to find again.
    if (full && !activeChanged) {
      this.updateConfirmation(active, bad, wasDemoted);
    }
  }

  /**
   * Tracks the backups after the active URL that went bad or recovered in a round that checked them, and keeps checking
   * every URL until each is confirmed or a sample window's worth of rounds has passed since the first one.
   */
  private updateConfirmation(active: number, bad: (boolean | undefined)[], wasDemoted: boolean[]): void {
    if (this.schedule.confirmation) {
      this.schedule.confirmation.roundsLeft--;
      for (const [index, kind] of this.schedule.confirmation.pending) {
        if (this.isConfirmed(index, kind, bad[index])) {
          this.schedule.confirmation.pending.delete(index);
        }
      }
    }

    for (const index of this.usable().filter(index => index > active)) {
      const kind = wasDemoted[index]
        ? bad[index] === false
          ? 'recovery'
          : undefined
        : bad[index]
          ? 'demotion'
          : undefined;
      if (
        kind === undefined ||
        this.isConfirmed(index, kind, bad[index]) ||
        this.schedule.confirmation?.pending.has(index)
      ) {
        continue;
      }
      this.schedule.confirmation ??= { pending: new Map(), roundsLeft: this.opts.config.l1RpcGraderWindow - 1 };
      this.schedule.confirmation.pending.set(index, kind);
    }

    if (
      this.schedule.confirmation &&
      (this.schedule.confirmation.pending.size === 0 || this.schedule.confirmation.roundsLeft <= 0)
    ) {
      this.schedule.confirmation = undefined;
    }
  }

  private isConfirmed(index: number, kind: 'demotion' | 'recovery', bad: boolean | undefined): boolean {
    return kind === 'demotion' ? this.isDemoted(index) : !this.isDemoted(index) || bad === true;
  }

  /** Why every round now checks every URL, or undefined when the backups wait for the fallback interval. */
  private frequentReason(): FrequentReason | undefined {
    if (this.activeIndex() === undefined) {
      return this.usable().length > 0 ? 'all-demoted' : undefined;
    }
    if (this.schedule.suspicion) {
      return 'suspect';
    }
    return this.schedule.confirmation ? 'confirming' : undefined;
  }

  /** Logs when every round starts checking every URL, why, and when the backups go back to the fallback interval. */
  private logScheduleChange(now: number): void {
    const reason = this.frequentReason();
    const suspicion = reason === 'suspect' ? this.schedule.suspicion : undefined;
    const url = suspicion && this.describe(suspicion.index);
    const logged = this.schedule.frequent;
    if (reason === undefined && logged) {
      // With every URL on the wrong chain nothing is probed again, as the error logged then says.
      if (this.usable().length > 0) {
        this.log.info('Back to checking backup L1 RPC URLs every fallback interval', {
          probing: 'fallback-interval',
          durationMs: Math.round(now - logged.since),
        });
      }
      this.schedule.frequent = undefined;
    } else if (reason !== undefined && (reason !== logged?.reason || url !== logged.url)) {
      this.log.info('Checking every L1 RPC URL on each round', {
        probing: 'every-round',
        reason,
        url,
        suspectReason: suspicion?.reason,
      });
      this.schedule.frequent = { reason, url, since: logged?.since ?? now };
    }
  }

  /** Returns why a URL looks suspect given its result in a round, or undefined when it looks healthy. */
  private assess(index: number, result: ProbeResult | undefined, head: bigint, now: number): SuspectReason | undefined {
    if (result === undefined) {
      return undefined;
    }
    if (result.type !== 'ok') {
      return result.type;
    }
    const state = this.states[index];
    if (state.lastBlockNumber !== undefined && result.blockNumber < state.lastBlockNumber) {
      return 'regressed';
    }
    if (this.isLagging(head, result.blockNumber)) {
      return 'lagging';
    }
    const progress = state.progress;
    const stallMs = 2 * this.opts.ethereumSlotDuration * 1000;
    if (progress && result.blockNumber <= progress.blockNumber && now - progress.at >= stallMs) {
      return 'stalled';
    }
    return undefined;
  }

  /** Whether a URL that reports this block number trails the head by more than the allowed number of blocks. */
  private isLagging(head: bigint, blockNumber: bigint): boolean {
    return head - blockNumber > BigInt(this.opts.config.l1RpcGraderMaxBlocksBehind);
  }

  private headWith(results: (ProbeResult | undefined)[]): bigint {
    return results.reduce(
      (max, result) => (result?.type === 'ok' && result.blockNumber > max ? result.blockNumber : max),
      this.head,
    );
  }

  /** The first URL in the configured order that is neither demoted nor on the wrong chain, if any. */
  private activeIndex(): number | undefined {
    const index = this.states.findIndex((state, index) => state.chain !== 'wrong-chain' && !this.isDemoted(index));
    return index === -1 ? undefined : index;
  }

  private usable(): number[] {
    return this.urls.map((_, index) => index).filter(index => this.states[index].chain !== 'wrong-chain');
  }

  private now(): number {
    return performance.now();
  }

  private async probe(index: number): Promise<ProbeResult> {
    const state = this.states[index];
    if (state.chain === 'wrong-chain') {
      return { type: 'wrong-chain' };
    }
    const timeout = this.opts.config.l1RpcGraderProbeTimeoutMS;
    try {
      if (state.chain === 'unchecked') {
        const chainId = await executeTimeout(signal => this.probes.getChainId(index, signal), timeout);
        if (chainId !== this.opts.chainId) {
          state.chain = 'wrong-chain';
          this.log.error(`L1 RPC URL ${this.describe(index)} is on the wrong chain and will not be used`, {
            url: this.describe(index),
            chainId,
            expectedChainId: this.opts.chainId,
          });
          return { type: 'wrong-chain' };
        }
        state.chain = 'ok';
      }
      return {
        type: 'ok',
        blockNumber: await executeTimeout(signal => this.probes.getBlockNumber(index, signal), timeout),
      };
    } catch {
      // Probe errors are not logged: viem includes the full URL, API key and all, in its error messages.
      return { type: 'unreachable' };
    }
  }

  private isDemoted(index: number): boolean {
    return this.states[index].samples.isDemoted();
  }

  private updateOrder(): void {
    const all = this.urls.map((_, index) => index);
    const usable = all.filter(index => this.states[index].chain !== 'wrong-chain');
    const [demoted, healthy] = partition(usable, index => this.isDemoted(index));
    const eligible = this.opts.config.l1RpcGraderKeepDemoted ? [...healthy, ...demoted] : healthy;

    const noneEligible = eligible.length === 0;
    const order = noneEligible ? usable : eligible;
    if (noneEligible && !this.wasNoneEligible) {
      if (usable.length === 0) {
        this.log.error('Every L1 RPC URL is on the wrong chain, so L1 requests will fail', {
          expectedChainId: this.opts.chainId,
        });
      } else {
        this.log.warn('Every L1 RPC URL is demoted, so all of them are used in the configured order', {
          urls: order.map(index => this.describe(index)),
        });
      }
    }
    this.wasNoneEligible = noneEligible;

    if (order.length === this.order.length && order.every((index, i) => index === this.order[i])) {
      return;
    }
    this.order = order;
    this.opts.onOrderChange?.(order);
  }

  /** Names a URL by its 1-based position and host only, since API keys usually sit in the path or query string. */
  private describe(index: number): string {
    return `#${index + 1} ${describeHost(this.urls[index])}`;
  }
}

function describeHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return '(invalid URL)';
  }
}
