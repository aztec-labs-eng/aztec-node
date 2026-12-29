import { type L1Attempt, isIrreversibleAttempt } from '@aztec-labs/ethereum/l1-attempts';
import { minBigint, sumBigint } from '@aztec-labs/foundation/bigint';
import { compactArray, unique, uniqueBy } from '@aztec-labs/foundation/collection';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { Logger } from '@aztec-labs/foundation/log';
import { RunningPromise } from '@aztec-labs/foundation/running-promise';
import type { DateProvider } from '@aztec-labs/foundation/timer';
import { RELAY_VAULT_ABI, type RelayDeployment } from '@aztec-labs/relay-lib';
import type {
  CollectPendingResult,
  CollectionWaitReason,
  PendingCollection,
} from '@aztec-labs/stdlib/interfaces/server';
import { type Hex, encodeFunctionData, isAddressEqual, maxUint256, parseEventLogs } from 'viem';

import type { BaseFeeHistory } from './base-fee-history.js';
import { aztecToWei } from './call-price.js';
import { ManualCollection } from './collection-run.js';
import {
  type CollectionFacts,
  type CollectionSummary,
  type VaultBalance,
  makeUnknownCollection,
  summarizeCollection,
} from './collection-summary.js';
import { describeError } from './errors.js';
import type { CanonicalL1State } from './l1-state.js';
import type { OwedSummary, SettlementMetrics, VaultTransactionOutcome } from './metrics.js';
import type { PayeeScreener, PayeeStatus } from './payee-screener.js';
import type { RelayPublisherPool } from './publisher-pool.js';
import type { RelayerComponent, RelayerComponentHealth } from './relayer-service.js';
import type { RelayRequestChanges, RelayRequestStore } from './request-store.js';
import {
  type ReadySettlement,
  buildSettlementBatch,
  findOtherPayee,
  getWorthwhile,
  selectBatch,
} from './settlement-batch.js';
import type { RelaySettlementConfig } from './settlement-config.js';
import type { SettlementTracker } from './settlement-tracker.js';
import { getPayments } from './settlement.js';
import { VAULT_GAS } from './vault-costs.js';
import type { VaultSender } from './vault-sender.js';
import { SETTLEMENT_TASK, getCollectionTask, getVaultAction, isExecutionWorkKey } from './work-keys.js';

/** Short enough to find a new L1 block with time to send a transaction for the next one. */
const DEFAULT_POLL_INTERVAL_MS = 4000;
/** How long to wait after a batch that does not work or does not pay for its cost, in L1 blocks. */
const FAILED_BATCH_WAIT_BLOCKS = 25n;
/** How old what the relayer read of L1 can be to still say what is owed. */
const MAX_FACTS_AGE_MS = 5 * 60_000;
/** How long ago the relayer can have seen that an L1 block is the last one to still go by it. */
const MAX_HEAD_AGE_MS = 60_000;

/** For a collection that the operator asked for. The limit of the node on what any transaction pays still applies. */
const MANUAL_SLOT = {
  maxGasPrice: maxUint256,
  maxBaseFee: maxUint256,
  priority: 'overdue',
  canFollowMined: true,
} as const;

/** The part of what is owed that is calculated in the middle of a pass. */
type OwedNow = Pick<OwedSummary, 'openRequests' | 'readyRequests' | 'amount' | 'oldestAge'>;

export type SettlementWorkerDeps = {
  /** Has the store of requests that is open at each moment. */
  tracker: { readonly requests: RelayRequestStore };
  settlements: SettlementTracker;
  sender: VaultSender;
  baseFees: Pick<BaseFeeHistory, 'getLowBaseFee' | 'peekLowBaseFee'>;
  /** Says who else can be paid. Unset if the operator does not screen anything. */
  payeeScreener?: PayeeScreener;
  pool: Pick<RelayPublisherPool, 'attempts'>;
  /** Takes the state of the last L1 block, and of the last final one. */
  getL1State: () => Promise<CanonicalL1State>;
  getFinalL1State: () => Promise<CanonicalL1State>;
  vault: EthAddress;
  config: RelaySettlementConfig;
  metrics: Pick<SettlementMetrics, 'recordOutcome' | 'recordDeferred'>;
  dateProvider: DateProvider;
  log: Logger;
  pollIntervalMs?: number;
  /** Most requests to settle in a transaction. */
  maxBatchItems?: number;
};

/**
 * Gets the operator paid: settles the requests that owe it something, and collects its balances in the vault. Waits until
 * there is enough or it is old, and until gas is cheap in any case. It never gives up on what it is owed, however long
 * that takes. The operator can also ask for all that there is now, once, and then none of those conditions apply.
 *
 * What it needs is in the store of requests, the journal of L1 attempts and L1, so it goes on after a restart. It does not
 * use the payloads, nor whoever executes the requests.
 */
export class SettlementWorker implements RelayerComponent {
  public readonly name = 'settlement-worker';

  private running: RunningPromise | undefined;
  private stopping = new AbortController();
  private beneficiaries: EthAddress[] = [];

  /** State of the last L1 block that was seen, and whether there is nothing else to do on it. */
  private l1:
    | { state: CanonicalL1State; isDone: boolean; getObstacle: () => Promise<CollectionFacts['obstacle']> }
    | undefined;
  /** When that block was the last one, in milliseconds. */
  private l1SeenAt = 0;
  /** What the vault owes to each beneficiary, apart from what is not settled. */
  private balances: VaultBalance[] = [];
  /** Since when the vault has the oldest of them, in seconds. */
  private collectibleSince: bigint | undefined;
  private owed: OwedNow | undefined;
  /** What the last pass found out about what is owed, and what follows from it. */
  private facts: CollectionFacts | undefined;
  private summary: CollectionSummary | undefined;
  /** Changes to the store, and how many of them the summary has. */
  private changeCount = 0;
  private summarizedChanges = 0;
  /** Why the last pass could not find out. */
  private problems: string[] = [];
  /** The last collection that the operator asked for, and the one that is being saved. */
  private manual: ManualCollection | undefined;
  private startingManual: Promise<void> | undefined;
  /** Requests in the last settlement that was sent. */
  private sentIds = new Set<string>();
  /** First L1 block on which to build a batch again. */
  private nextBatchBlock = 0n;
  /** Transactions that were seen in a block, whose requests were checked again. */
  private readonly seenMined = new Set<Hex>();

  private hasWarnedGasPrice = false;
  private hasLoggedBaseFee = false;
  private errors = new Map<string, string>();
  private lastError: RelayerComponentHealth['lastError'];

  constructor(private readonly deps: SettlementWorkerDeps) {}

  public async start(deployment: RelayDeployment): Promise<void> {
    const { tracker, settlements, sender, payeeScreener, log, pollIntervalMs } = this.deps;
    this.stopping = new AbortController();
    this.l1 = undefined;
    this.balances = [];
    this.collectibleSince = undefined;
    this.owed = undefined;
    this.facts = undefined;
    this.summary = undefined;
    this.problems = [];
    this.sentIds.clear();
    this.nextBatchBlock = 0n;
    this.seenMined.clear();
    this.errors.clear();
    const payees = await tracker.requests.getPayees();
    const provers = await tracker.requests.getProvers();
    this.beneficiaries = uniqueBy([...payees, ...provers], String);
    settlements.start(payees, provers);
    await this.loadManual();
    payeeScreener?.start();
    sender.start(deployment);
    this.running = new RunningPromise(() => this.runPass(), log, pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
    this.running.start();
  }

  public async stop(): Promise<void> {
    this.stopping.abort();
    await this.running?.stop();
    await this.deps.payeeScreener?.stop();
    this.deps.sender.stop();
    this.manual?.interrupt();
    this.owed = undefined;
    this.running = undefined;
  }

  public getHealth(): RelayerComponentHealth {
    return { isWorking: this.errors.size === 0, lastError: this.lastError };
  }

  /** Returns what the vault owes on the last L1 block, or undefined if the last try to find out failed. */
  public getOwed(): OwedSummary | undefined {
    const { l1, owed, collectibleSince } = this;
    if (!owed || !l1) {
      return undefined;
    }
    const { completion, beneficiaries = [], waiting = [] } = this.getSummary();
    const getCount = (reason: CollectionWaitReason) => waiting.find(item => item.reason === reason)?.count ?? 0;
    return {
      ...owed,
      isDone: completion === 'done',
      isComplete: completion !== 'unknown',
      ready: sumBigint(beneficiaries.map(({ settlements }) => settlements)),
      claimable: sumBigint(beneficiaries.map(({ balance }) => balance)),
      collectibleAge: collectibleSince === undefined ? 0 : Math.max(0, getAge(collectibleSince, l1.state)),
      tips: {
        ['awaiting_finality']: getCount('tip-undecided'),
        ['won_deferred']: getCount('deferred'),
        ['won_missing']: getCount('block-missing'),
      },
    };
  }

  /** Returns the last L1 block, or undefined if the relayer has not seen for a while that it still is. */
  public getHead(): CanonicalL1State | undefined {
    const isRecent = this.deps.dateProvider.now() - this.l1SeenAt < MAX_HEAD_AGE_MS;
    return this.running && isRecent ? this.l1?.state : undefined;
  }

  /** Returns what the operator is owed and how its last collection goes, as of the last pass. */
  public getPendingCollection(): PendingCollection {
    return { ...this.getSummary(), run: this.manual?.toStatus() };
  }

  /**
   * Starts to settle and collect all that can be now, whatever it is worth and whatever gas costs, unless it already is.
   * It goes on in the background, and gives up after a while.
   * @throws If the relayer is not running, or cannot save that it started.
   */
  public async collectPending(): Promise<CollectPendingResult> {
    if (!this.running) {
      throw new Error('The relayer is not running');
    }
    if (this.startingManual) {
      await this.startingManual;
      return { status: 'already-running' };
    }
    if (this.manual?.isRunning) {
      return { status: 'already-running' };
    }
    if (!this.hasWork()) {
      return { status: 'nothing-to-collect' };
    }
    this.startingManual = this.startManual().finally(() => {
      this.startingManual = undefined;
    });
    await this.startingManual;
    return { status: 'accepted' };
  }

  private async startManual(): Promise<void> {
    const { tracker, settlements, pool, dateProvider, log } = this.deps;
    const { proposed } = await tracker.requests.getL2Tips();
    const manual = ManualCollection.start(dateProvider.now(), pool.attempts.getAttempts(), proposed.number);
    await tracker.requests.retryMissingBlocks();
    // Saved first, so that a restart can tell the operator that it was interrupted.
    await tracker.requests.setCollectionRun(manual.toSaved());
    if (!this.running) {
      throw new Error('The relayer stopped');
    }
    this.manual = manual;
    settlements.recheckAll();
    if (this.l1) {
      this.l1.isDone = false;
    }
    log.info('Collecting all that the vault owes, also what is worth less than its gas');
    // Only fails if the relayer stops before, which interrupts the collection.
    this.running.trigger().catch(() => {});
  }

  /** Has to be called after each change to the store of requests. */
  public onRequestsChanged(changes: RelayRequestChanges): void {
    this.changeCount++;
    this.deps.settlements.onRequestsChanged(changes);
  }

  /** Does the work that is due now, without waiting for the next poll. */
  public async sync(): Promise<void> {
    await this.running?.trigger();
  }

  /** Whether there may be something that a collection can get. What is not known counts. */
  private hasWork(): boolean {
    const { isComplete, collectible, waiting = [] } = this.getSummary();
    const canChange: CollectionWaitReason[] = [
      'refused',
      'no-witness',
      'screening',
      'transaction-pending',
      'gas-price-limit',
      'no-funds',
      'deferred',
      'block-missing',
    ];
    return (
      !isComplete || !collectible || collectible.amount > 0n || waiting.some(({ reason }) => canChange.includes(reason))
    );
  }

  private getSummary(): CollectionSummary {
    const { summary, problems, facts } = this;
    const { dateProvider } = this.deps;
    if (!this.running || !summary || !facts) {
      return makeUnknownCollection(problems.length > 0 ? problems : ['The relayer has not read L1 yet']);
    }
    const isOld = dateProvider.now() - facts.readAt > MAX_FACTS_AGE_MS;
    // Something new makes no difference to what is already pending.
    const isOutdated = summary.completion === 'done' && this.changeCount !== this.summarizedChanges;
    const all = [
      ...problems,
      ...summary.problems,
      ...(isOld ? ['The relayer has not read L1 for some minutes'] : []),
      ...(isOutdated ? ['The relayer has more requests to check'] : []),
    ];
    return all.length > 0 ? { ...summary, completion: 'unknown', isComplete: false, problems: all } : summary;
  }

  /** Finds out how the last collection ended. One that did not end is not resumed. */
  private async loadManual(): Promise<void> {
    const { tracker, pool } = this.deps;
    this.manual = undefined;
    const saved = await tracker.requests.getCollectionRun();
    this.manual = saved && ManualCollection.load(saved, pool.attempts.getAttempts());
    if (saved?.state === 'running') {
      await tracker.requests.setCollectionRun(this.manual!.toSaved());
    }
  }

  /** Runs each part on its own, so that one that fails does not hold the others back. */
  private async runPass(): Promise<void> {
    await this.runStep('follow the transactions to the vault', () => this.followAttempts());
    this.endManualIfOverdue();
    // Does not need L1, which can be why it ended.
    await this.runStep('save how a collection ended', () => this.saveManualEnd());
    const hasState = await this.runStep('read L1', () => this.updateState());
    const { l1 } = this;
    const { settlements, sender } = this.deps;
    if (!hasState) {
      this.owed = undefined;
      this.problems = this.getErrors(['read L1']);
    }
    if (!hasState || !l1 || (l1.isDone && !settlements.hasChanges)) {
      return;
    }

    const { state } = l1;
    const { signal } = this.stopping;
    const { changeCount } = this;
    const getFinalState = once(this.deps.getFinalL1State);
    let hasMore = false;
    /** Runs a step that returns whether there is more to do on the same L1 block. */
    const run = async (name: string, step: () => Promise<boolean>) => {
      const isOk = await this.runStep(name, async () => {
        hasMore = (await step()) || hasMore;
      });
      hasMore ||= !isOk;
      return isOk;
    };
    const manual = this.manual?.isRunning ? this.manual : undefined;
    let hasMoreToCheck = false;
    const isChecked = await run(
      'check what to settle',
      async () => (hasMoreToCheck = await settlements.update(state, getFinalState, signal)),
    );
    if (isChecked) {
      await run('read again the L2 blocks of dropped latency tips', () => {
        const [error] = settlements.getUnreadBlocks();
        return error ? Promise.reject(new Error(error)) : Promise.resolve(false);
      });
    }
    const hasBalances = await run('read the balances in the vault', () => this.readBalances(state));
    await run('estimate what cannot be settled yet', async () => {
      await settlements.estimateWaiting(state, signal);
      return false;
    });
    const isKnown =
      isChecked &&
      hasBalances &&
      (await run('find out if anything is owed', async () => {
        this.facts = await this.readFacts(l1, getFinalState, hasMoreToCheck);
        this.owed = this.summarizeOwed(state);
        return false;
      }));
    this.problems = this.getErrors([
      'read L1',
      'check what to settle',
      'read again the L2 blocks of dropped latency tips',
      'read the balances in the vault',
      'find out if anything is owed',
    ]);
    if (!isKnown) {
      this.owed = undefined;
    }
    manual?.blockers.clear();
    if (manual && !manual.isReady && isChecked && !hasMoreToCheck) {
      manual.setScope(settlements.getReady());
    }
    let hasRestored = true;
    if (manual?.isReady && !manual.hasStoppedSettling) {
      await run('read again the L2 blocks of deferred latency tips', async () => {
        const { isAnyRead, left, errors, toSettle } = await settlements.restoreDeferred(manual.untilBlock, signal);
        manual.addToScope(toSettle);
        manual.recordDeferred(left, this.deps.dateProvider.now());
        errors.forEach(error => manual.recordFailure(error));
        hasRestored = isAnyRead || left > 0;
        return isAnyRead;
      });
    }
    let hasMoreToSettle = true;
    await run('settle requests', async () => (hasMoreToSettle = await this.settle(state, getFinalState)));
    // The settlements of a collection add to the balances, and it only collects them once.
    const isSettling =
      manual && !manual.hasStoppedSettling && (hasRestored || hasMoreToSettle || this.hasMoreToSettle(manual));
    if (!isSettling) {
      await run('collect from the vault', () => this.collect(state));
    }
    await run('find out how old the balances in the vault are', () => this.updateBalanceAge());
    this.updateSummary();
    if (isKnown) {
      this.summarizedChanges = changeCount;
    }
    if (manual) {
      this.addErrorsTo(manual);
    }
    if (manual && !isSettling && hasBalances) {
      await run('see if a collection ended', async () => {
        await this.endManualIfDone(manual);
        return false;
      });
    }
    await run('save how a collection ended', async () => {
      await this.saveManualEnd();
      return false;
    });
    sender.endPass();
    // The operator may have asked to collect in the middle of the pass.
    const hasNewManual = this.manual?.isRunning && !this.manual.isReady;
    l1.isDone = !hasMore && !hasNewManual;
  }

  private getErrors(steps: string[]): string[] {
    return compactArray(steps.map(step => this.errors.get(step)));
  }

  /** Returns the requests of a collection that can be settled, or could be once the screening answers. */
  private getManualCandidates(manual: ManualCollection): ReadySettlement[] {
    const { settlements } = this.deps;
    return settlements
      .getReady()
      .filter(item => (!manual.isReady || manual.includes(item)) && this.getPayeeStatus(item) !== 'held-back');
  }

  /** Whether a collection has something to settle, or could have it once it is checked or its transaction is in a block. */
  private hasMoreToSettle(manual: ManualCollection): boolean {
    const { settlements, sender } = this.deps;
    return (
      !manual.isReady ||
      settlements.hasToCheckAny(manual.requestIds) ||
      this.getManualCandidates(manual).length > 0 ||
      sender.isAwaitingBlock(SETTLEMENT_TASK)
    );
  }

  /**
   * Ends a collection that takes too long or that fails too much, or only its settlements. Has to go before anything that
   * sends a transaction.
   */
  private endManualIfOverdue(): void {
    const { manual } = this;
    if (!manual?.isRunning) {
      return;
    }
    const now = this.deps.dateProvider.now();
    const reason = manual.getEndReason(now);
    if (reason) {
      manual.blockers.add(reason);
      this.endManual(manual, 'incomplete');
    } else {
      manual.stopSettlingIfOverdue(now);
    }
  }

  /** Takes into account what the pool learned in the middle of a pass. Has to go right before it sends something else. */
  private followManual(manual: ManualCollection): void {
    const now = this.deps.dateProvider.now();
    manual.follow(this.deps.pool.attempts.getAttempts(), now);
    manual.stopSettlingIfOverdue(now);
  }

  /** Says what failed in this pass for a collection. */
  private addErrorsTo(manual: ManualCollection): void {
    const steps = [
      'check what to settle',
      'read again the L2 blocks of dropped latency tips',
      'read again the L2 blocks of deferred latency tips',
      'read the balances in the vault',
      'settle requests',
      'collect from the vault',
    ];
    this.getErrors(steps).forEach(error => manual.blockers.add(error));
  }

  private endManual(manual: ManualCollection, state: 'finished' | 'incomplete'): void {
    manual.end(state, this.deps.dateProvider.now());
    const { startedAt: _, ...status } = manual.toStatus();
    this.deps.log.info(
      state === 'finished' ? 'Collected all that the vault owed' : 'Could not collect all that the vault owes',
      status,
    );
  }

  /** Ends a collection that has nothing else to do. Only for one that does not settle any more. */
  private async endManualIfDone(manual: ManualCollection): Promise<void> {
    const { settlements, sender, tracker } = this.deps;
    const claims = settlements.getClaims().filter(claim => claim.id && manual.includes({ id: claim.id }));
    const owed = claims.filter(({ waitsFor, ready }) => ready || waitsFor !== 'not-final');
    manual.setLeft(owed.length);
    // What arrived after it collected is for the next time.
    const balances = this.balances.filter(
      ({ beneficiary, amount }) => amount > 0n && !manual.hasCollected(beneficiary),
    );
    if (
      !balances.every(({ beneficiary }) => manual.isRefused(beneficiary)) ||
      this.beneficiaries.some(beneficiary => sender.isAwaitingBlock(getCollectionTask(beneficiary)))
    ) {
      return;
    }
    const { available, missing } = await tracker.requests.countDeferredBlocks(manual.untilBlock);
    const unread = settlements.getUnreadBlocks().length;
    if (owed.length > 0) {
      const reasons = compactArray(
        unique(owed.map(({ ready, waitsFor }) => (ready ? this.getObstacle(ready) : waitsFor))),
      );
      manual.blockers.add(
        `${owed.length} requests are not settled${reasons.length > 0 ? `: ${reasons.join(', ')}` : ''}`,
      );
    }
    if (balances.length > 0) {
      manual.blockers.add(`The vault still has a balance for ${balances.map(b => b.beneficiary).join(', ')}`);
    }
    if (available > 0) {
      manual.blockers.add(`There are ${available} more L2 blocks with latency tips`);
    }
    if (missing > 0) {
      manual.blockers.add(`The node did not return ${missing} L2 blocks with latency tips`);
    }
    const left = owed.length + balances.length + available + missing + unread;
    this.endManual(manual, manual.isReady && left === 0 && !manual.hasFailures ? 'finished' : 'incomplete');
  }

  private async saveManualEnd(): Promise<void> {
    const { manual } = this;
    if (manual && !manual.isRunning && !manual.isEndSaved) {
      await this.deps.tracker.requests.setCollectionRun(manual.toSaved());
      manual.isEndSaved = true;
    }
  }

  private async runStep(name: string, step: () => Promise<void>): Promise<boolean> {
    if (this.stopping.signal.aborted) {
      return false;
    }
    try {
      await step();
      if (this.errors.delete(name) && this.errors.size === 0) {
        this.deps.log.info('Settling relay requests again after an error');
      }
      return true;
    } catch (err) {
      if (this.stopping.signal.aborted) {
        return false;
      }
      const message = `Could not ${name}: ${describeError(err)}`;
      if (this.errors.get(name) !== message) {
        this.deps.log.warn(`Will keep trying. ${message}`);
      }
      this.errors.set(name, message);
      this.lastError = { message, timestamp: this.deps.dateProvider.now() };
      return false;
    }
  }

  private async updateState(): Promise<void> {
    if (!this.l1 || !(await this.l1.state.isLatest())) {
      const state = await this.deps.getL1State();
      this.l1 = { state, isDone: false, getObstacle: once(() => this.deps.sender.getObstacle(state)) };
      // Keeps the sample recent, since the prices of executions and proofs use it and do not wait for it.
      this.deps.baseFees.peekLowBaseFee();
    }
    this.l1SeenAt = this.deps.dateProvider.now();
  }

  /** Reports the transactions to the vault with a final outcome, which nobody needs any more. */
  private async followAttempts(): Promise<void> {
    const { pool, settlements, metrics, log } = this.deps;
    // Includes those of earlier versions for actions that do not exist any more, which nothing else would forget.
    const attempts = pool.attempts.getAttempts().filter(({ work }) => !work.some(({ key }) => isExecutionWorkKey(key)));

    for (const attempt of attempts) {
      if (attempt.state.type === 'mined' && !this.seenMined.has(attempt.hash)) {
        this.seenMined.add(attempt.hash);
        settlements.recheckReady();
      } else if (attempt.state.type !== 'mined' && this.seenMined.delete(attempt.hash)) {
        // An L1 reorg undid it, so what it settled is owed again.
        settlements.recheckAll();
      }
    }

    this.manual?.follow(attempts, this.deps.dateProvider.now());

    const final = attempts.filter(isIrreversibleAttempt);
    await pool.attempts.forget(final.map(({ hash }) => hash));
    for (const attempt of final) {
      const { hash } = attempt;
      const action = compactArray(attempt.work.map(({ key }) => getVaultAction(key))).at(0);
      const outcome = getOutcome(attempt);
      const cost = attempt.state.type === 'mined' ? attempt.state.cost : 0n;
      if (action) {
        metrics.recordOutcome(action, outcome, cost);
      }
      this.seenMined.delete(hash);
      const message = `L1 transaction ${hash} to the vault is final`;
      if (outcome === 'reverted') {
        log.warn(`${message}, and it failed`, { hash, action, cost });
      } else {
        log.info(message, { hash, action, outcome, cost });
      }
    }
  }

  private async readBalances(state: CanonicalL1State): Promise<boolean> {
    // If this fails, what they were before says nothing.
    this.balances = [];
    this.balances = await this.readBalancesOf(state);
    return false;
  }

  private async updateBalanceAge(): Promise<boolean> {
    const { requests } = this.deps.tracker;
    const owed = this.balances.filter(({ amount }) => amount > 0n);
    const times = await Promise.all(owed.map(({ beneficiary }) => requests.getCollectibleSince(beneficiary)));
    const known = compactArray(times);
    this.collectibleSince = known.length > 0 ? minBigint(...known) : undefined;
    return false;
  }

  private readBalancesOf(state: CanonicalL1State): Promise<VaultBalance[]> {
    return Promise.all(
      this.beneficiaries.map(async beneficiary => ({ beneficiary, amount: await state.getClaimable(beneficiary) })),
    );
  }

  /** Finds out all that it takes to say what is owed, and if nothing is. */
  private async readFacts(
    { state, getObstacle }: NonNullable<SettlementWorker['l1']>,
    getFinalState: () => Promise<CanonicalL1State>,
    hasMoreToCheck: boolean,
  ): Promise<CollectionFacts> {
    const { settlements, tracker, dateProvider } = this.deps;
    const claims = settlements.getClaims();
    const isOwed = this.balances.some(({ amount }) => amount > 0n);
    const deferredBlocks = await tracker.requests.countDeferredBlocks();
    let finalBalances: VaultBalance[] | undefined;
    if (claims.length === 0 && !isOwed) {
      const finalState = await getFinalState();
      finalBalances = await this.readBalancesOf(finalState);
    }
    const problems: string[] = [];
    if (hasMoreToCheck) {
      problems.push('The relayer has more requests to check');
    }
    if (await settlements.mayMissTips(state)) {
      problems.push('The node or the relayer do not have all the L2 blocks that L1 has proofs of');
    }
    const obstacle = isOwed || claims.some(({ ready }) => ready) ? await getObstacle() : undefined;
    const readAt = dateProvider.now();
    return { state, readAt, claims, balances: this.balances, finalBalances, deferredBlocks, problems, obstacle };
  }

  /** Decides again what can be collected, since the relayer may have sent something. */
  private updateSummary(): void {
    const { facts } = this;
    const { settlements, sender } = this.deps;
    this.summary =
      facts &&
      summarizeCollection(facts, {
        getSettlementObstacle: item => this.getObstacle(item),
        getCollectionObstacle: beneficiary =>
          sender.isAwaitingBlock(getCollectionTask(beneficiary)) ? 'transaction-pending' : undefined,
        isOurs: settlements.isOurs,
      });
  }

  /** Returns why a request that is ready cannot be settled now, apart from the accounts and the price of gas. */
  private getObstacle(item: ReadySettlement): CollectionWaitReason | undefined {
    if (this.sentIds.has(item.id.toString()) && this.deps.sender.isAwaitingBlock(SETTLEMENT_TASK)) {
      return 'transaction-pending';
    }
    return this.getPayeeStatus(item) === 'accepted' ? undefined : 'screening';
  }

  private summarizeOwed(state: CanonicalL1State): OwedNow {
    const { settlements } = this.deps;
    const ready = settlements.getReady(state);
    const open = settlements.getOpen(state);
    return {
      openRequests: open.count,
      readyRequests: ready.length,
      amount: this.getOwedWei(ready, state),
      oldestAge: open.oldest === undefined ? 0 : Math.max(0, getAge(open.oldest, state)),
    };
  }

  /** Returns everything that the vault owes, in wei, as if it were settled together. */
  private getOwedWei(ready: ReadySettlement[], { ethPerFeeAsset }: CanonicalL1State): bigint {
    const amounts = [...ready.map(({ income }) => income), ...this.balances.map(({ amount }) => amount)];
    return aztecToWei(sumBigint(amounts), ethPerFeeAsset);
  }

  /** Whether what the vault owes for some requests and as balances is enough to not wait any longer. */
  private isEnough(ready: ReadySettlement[], state: CanonicalL1State): boolean {
    return this.getOwedWei(ready, state) >= this.deps.config.minAmountWei;
  }

  /** Whether it is time to settle some requests, whatever that costs. */
  private isTimeToSettle(ready: ReadySettlement[], state: CanonicalL1State): boolean {
    const { maxAgeS } = this.deps.config;
    return (
      ready.length > 0 &&
      (this.isEnough(ready, state) || ready.some(({ createdAt }) => getAge(createdAt, state) >= maxAgeS))
    );
  }

  /** Whether some requests waited for too long, and can be settled and pay for that at the current base fee. */
  private isOverdue(ready: ReadySettlement[], state: CanonicalL1State): boolean {
    const { maxAgeS } = this.deps.config;
    return getWorthwhile(ready, state.nextBlock.baseFee, state.ethPerFeeAsset).some(
      item => getAge(item.createdAt, state) >= maxAgeS && this.getPayeeStatus(item) === 'accepted',
    );
  }

  /** Returns whether a request can be settled, by who else gets its payment. */
  private getPayeeStatus({ payments }: ReadySettlement): PayeeStatus {
    const { settlements, payeeScreener } = this.deps;
    const payee = findOtherPayee(payments, settlements.isOurs);
    return payee && payeeScreener ? payeeScreener.getStatus(payee) : 'accepted';
  }

  /** Returns whether to try again on the same L1 block. */
  private async settle(state: CanonicalL1State, getFinalState: () => Promise<CanonicalL1State>): Promise<boolean> {
    const { settlements, sender, baseFees, payeeScreener, vault, config, log, maxBatchItems } = this.deps;
    const manual = this.manual?.isRunning ? this.manual : undefined;
    if (manual && (!manual.isReady || manual.hasStoppedSettling)) {
      return false;
    }
    const isTimeFor = (ready: ReadySettlement[]) => (manual ? ready.length > 0 : this.isTimeToSettle(ready, state));
    // Those that are held back must not make it time to settle the others.
    const getPossible = () =>
      manual
        ? this.getManualCandidates(manual)
        : settlements.getReady(state).filter(item => this.getPayeeStatus(item) !== 'held-back');
    if ((!manual && state.block.number < this.nextBatchBlock) || !isTimeFor(getPossible())) {
      return false;
    }
    const limits = manual
      ? MANUAL_SLOT
      : {
          maxGasPrice: config.maxGasPrice,
          maxBaseFee: await baseFees.getLowBaseFee(),
          priority: this.isOverdue(getPossible(), state) ? ('overdue' as const) : ('normal' as const),
        };
    const opened = await sender.openSlot(SETTLEMENT_TASK, state, limits);
    if (typeof opened === 'string') {
      this.deps.metrics.recordDeferred('settle', opened);
      if (manual) {
        manual.blockers.add(describeWait(opened));
      } else if (opened === 'expensive') {
        this.warnGasPrice(state);
      } else if (opened === 'not-low') {
        this.logBaseFee(state, limits.maxBaseFee);
      }
      return opened === 'busy';
    }
    using slot = opened;
    if (manual) {
      this.followManual(manual);
      if (manual.hasStoppedSettling) {
        return true;
      }
    }

    const getWorthIt = () =>
      manual ? getPossible() : getWorthwhile(getPossible(), slot.gasPrice, state.ethPerFeeAsset);
    if (!isTimeFor(getWorthIt())) {
      return false;
    }
    const { isOurs } = settlements;
    const unknown = getWorthIt().filter(item => this.getPayeeStatus(item) === 'unknown');
    payeeScreener?.check(
      compactArray(selectBatch(unknown, maxBatchItems).map(({ payments }) => findOtherPayee(payments, isOurs))),
    );
    const isChecking = payeeScreener?.isChecking ?? false;

    // What is owed to the operator does not wait for the answers about others.
    const getCandidates = () => getWorthIt().filter(item => this.getPayeeStatus(item) === 'accepted');
    if (!isTimeFor(getCandidates())) {
      return isChecking;
    }
    // Others may have settled some of them since they were checked.
    const selected = await settlements.refresh(selectBatch(getCandidates(), maxBatchItems), state, getFinalState);
    if (!isTimeFor(getCandidates())) {
      return isChecking;
    }
    const canStillPay = (address: EthAddress) => !payeeScreener || payeeScreener.canStillPay(address);
    let hasLeftOut = false;
    const canPay = (address: EthAddress) => {
      const isAccepted = canStillPay(address);
      hasLeftOut ||= !isAccepted;
      return isAccepted;
    };
    const onRefused = ({ id }: ReadySettlement) => settlements.postpone(id);
    const batch = await buildSettlementBatch(selected, {
      simulate: data => sender.simulate(slot, data),
      ethPerFeeAsset: state.ethPerFeeAsset,
      vault,
      isOurs,
      canPay,
      hasToPayGas: !manual,
      onRefused,
    });
    if (hasLeftOut && !(batch && isTimeFor(batch.items))) {
      // It can be time for others, which did not fit.
      return true;
    }
    if (!batch && manual) {
      // It left out all of them, so the next ones are others.
      return true;
    }
    if (!batch) {
      this.nextBatchBlock = state.block.number + FAILED_BATCH_WAIT_BLOCKS;
      return false;
    }

    await this.saveCollectionTimes(batch.items);
    const payees = getPayments(batch.call.logs, batch.items, vault).filter(
      ({ role, beneficiary }) => role === 'payee' && !isOurs(beneficiary),
    );
    const canSign = () => payees.every(({ beneficiary }) => canStillPay(beneficiary));
    const isSigned = await sender.send(slot, batch.call, this.stopping.signal, canSign);
    if (isSigned) {
      this.hasWarnedGasPrice = false;
      this.hasLoggedBaseFee = false;
      const { items, income, call } = batch;
      this.sentIds = new Set(items.map(({ id }) => id.toString()));
      log.info(`Settling ${items.length} relay requests`, { ids: items.map(({ id }) => id), income, cost: call.cost });
    }
    return !isSigned || isChecking;
  }

  /** Makes the tips of a batch as old as their requests, so that they do not wait again once the vault has them. */
  private async saveCollectionTimes(items: ReadySettlement[]): Promise<void> {
    const { requests } = this.deps.tracker;
    for (const { payments, createdAt } of items) {
      for (const { role, beneficiary } of payments) {
        const since = await requests.getCollectibleSince(beneficiary);
        const isOwn = role === 'prover' && this.deps.settlements.isOurs(beneficiary);
        if (isOwn && (since === undefined || createdAt < since)) {
          await requests.setCollectibleSince(beneficiary, createdAt);
        }
      }
    }
  }

  /**
   * Collects the balances for which it is time. A collection that the operator asked for only does it once for each, and it
   * has to settle before. Returns whether to try again on the same L1 block.
   */
  private async collect(state: CanonicalL1State): Promise<boolean> {
    let hasMore = false;
    for (const { beneficiary, amount } of this.balances) {
      hasMore = (await this.collectFor(beneficiary, amount, state)) || hasMore;
    }
    return hasMore;
  }

  private async collectFor(beneficiary: EthAddress, amount: bigint, state: CanonicalL1State): Promise<boolean> {
    const { tracker, sender, baseFees, vault, config, log } = this.deps;
    let since = await tracker.requests.getCollectibleSince(beneficiary);
    if (amount === 0n) {
      // A settlement that is not final can still add something, or have it taken away and added again by a reorg.
      if (since !== undefined && !this.hasPendingAttempts()) {
        await tracker.requests.setCollectibleSince(beneficiary, undefined);
      }
      return false;
    }
    if (since === undefined) {
      since = state.nextBlock.timestamp;
      await tracker.requests.setCollectibleSince(beneficiary, since);
    }
    const manual = this.manual?.isRunning ? this.manual : undefined;
    if (manual && !manual.isReady && !manual.hasStoppedSettling) {
      // It started in the middle of the pass.
      return false;
    }
    const isOld = getAge(since, state) >= config.maxAgeS;
    if (
      manual ? manual.isRefused(beneficiary) || manual.hasCollected(beneficiary) : !isOld && !this.isEnough([], state)
    ) {
      return false;
    }

    const value = aztecToWei(amount, state.ethPerFeeAsset);
    const isWorthALook = value > VAULT_GAS.collect.least * state.nextBlock.baseFee;
    const limits = manual
      ? MANUAL_SLOT
      : {
          maxGasPrice: config.maxGasPrice,
          maxBaseFee: await baseFees.getLowBaseFee(),
          priority: isOld && isWorthALook ? ('overdue' as const) : ('normal' as const),
        };
    const opened = await sender.openSlot(getCollectionTask(beneficiary), state, limits);
    if (typeof opened === 'string') {
      this.deps.metrics.recordDeferred('collect', opened);
      manual?.blockers.add(describeWait(opened));
      return opened === 'busy';
    }
    using slot = opened;
    if (manual) {
      this.followManual(manual);
      if (manual.hasCollected(beneficiary) || manual.getEndReason(this.deps.dateProvider.now())) {
        return true;
      }
    }
    if (!manual && value <= VAULT_GAS.collect.least * slot.gasPrice) {
      return false;
    }
    const args = [beneficiary.toString()] as const;
    const call = await sender.simulate(
      slot,
      encodeFunctionData({ abi: RELAY_VAULT_ABI, functionName: 'collect', args }),
    );
    const isCollected = parseEventLogs({
      abi: RELAY_VAULT_ABI,
      eventName: 'Collected',
      logs: call?.logs ?? [],
    }).some(
      ({ address, args }) =>
        isAddressEqual(address, vault.toString()) &&
        isAddressEqual(args.beneficiary, beneficiary.toString()) &&
        args.amount >= amount,
    );
    if (!call || !isCollected) {
      log.warn(`The vault does not let ${beneficiary} collect`, { beneficiary, amount });
      manual?.refuse(beneficiary);
      return false;
    }
    if (!manual && value <= call.cost) {
      return false;
    }
    const isSigned = await sender.send(slot, call, this.stopping.signal);
    if (isSigned) {
      log.info(`Collecting from the vault for ${beneficiary}`, { beneficiary, amount, cost: call.cost });
    }
    return !isSigned;
  }

  private hasPendingAttempts(): boolean {
    const { attempts } = this.deps.pool;
    return attempts.getAttempts().some(({ work }) => work.some(({ key }) => getVaultAction(key) !== undefined));
  }

  /** Tells the operator that the relayer waits for cheaper gas, once until it settles something. */
  private warnGasPrice({ nextBlock: { baseFee } }: CanonicalL1State): void {
    if (this.hasWarnedGasPrice) {
      return;
    }
    this.hasWarnedGasPrice = true;
    const { log, config } = this.deps;
    log.warn('It is time to settle relay requests, but gas costs more than RELAYER_SETTLEMENT_MAX_GAS_PRICE_GWEI', {
      maxGasPrice: config.maxGasPrice,
      baseFee,
    });
  }

  /** Tells the operator that the relayer waits for a lower base fee, which is usual, once until it settles something. */
  private logBaseFee({ nextBlock: { baseFee } }: CanonicalL1State, maxBaseFee: bigint): void {
    if (!this.hasLoggedBaseFee) {
      this.hasLoggedBaseFee = true;
      this.deps.log.info(
        'It is time to settle relay requests, once the L1 base fee is as low as in the cheapest blocks',
        {
          maxBaseFee,
          baseFee,
        },
      );
    }
  }
}

/** Returns the time from a moment to the next L1 block, in seconds. */
function getAge(since: bigint, { nextBlock }: CanonicalL1State): number {
  return Number(nextBlock.timestamp - since);
}

function describeWait(reason: 'busy' | 'expensive' | 'not-low'): string {
  return reason === 'busy'
    ? 'Waiting for an account, or for the last transaction'
    : 'Gas costs more than the node pays for any transaction';
}

function getOutcome({ state }: L1Attempt): VaultTransactionOutcome {
  if (state.type !== 'mined') {
    return 'missed';
  }
  return state.status === 'success' ? 'included' : 'reverted';
}

/** Shares the result of a read among the steps of a pass. One that fails is tried again. */
function once<T>(read: () => Promise<T>): () => Promise<T> {
  let value: Promise<T> | undefined;
  return () =>
    (value ??= read().catch(err => {
      value = undefined;
      throw err;
    }));
}
