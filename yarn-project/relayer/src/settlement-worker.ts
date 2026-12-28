import { type L1Attempt, isIrreversibleAttempt } from '@aztec-labs/ethereum/l1-attempts';
import { sumBigint } from '@aztec-labs/foundation/bigint';
import { compactArray } from '@aztec-labs/foundation/collection';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { Logger } from '@aztec-labs/foundation/log';
import { RunningPromise } from '@aztec-labs/foundation/running-promise';
import type { DateProvider } from '@aztec-labs/foundation/timer';
import { RELAY_VAULT_ABI, type RelayDeployment } from '@aztec-labs/relay-lib';
import { type Hex, encodeFunctionData, isAddressEqual, parseEventLogs } from 'viem';

import type { BaseFeeHistory } from './base-fee-history.js';
import { aztecToWei } from './call-price.js';
import { describeError } from './errors.js';
import type { ExposureTracker } from './exposure-tracker.js';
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
  sumTips,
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

export type SettlementWorkerDeps = {
  /** Has the store of requests that is open at each moment. */
  tracker: { readonly requests: RelayRequestStore };
  settlements: SettlementTracker;
  sender: VaultSender;
  baseFees: Pick<BaseFeeHistory, 'getLowBaseFee' | 'peekLowBaseFee'>;
  /** Says who else can be paid. Unset if the operator does not screen anything. */
  payeeScreener?: PayeeScreener;
  pool: Pick<RelayPublisherPool, 'attempts'>;
  /** Has to know what used a nonce before the journal forgets it. Unset if nothing limits what the relayer can lose. */
  exposure?: Pick<ExposureTracker, 'recordOutcomes'>;
  /** Takes the state of the last L1 block, and of the last final one. */
  getL1State: () => Promise<CanonicalL1State>;
  getFinalL1State: () => Promise<CanonicalL1State>;
  vault: EthAddress;
  payee: EthAddress;
  config: RelaySettlementConfig;
  metrics: Pick<SettlementMetrics, 'recordOutcome'>;
  dateProvider: DateProvider;
  log: Logger;
  pollIntervalMs?: number;
};

/**
 * Gets the operator paid: settles the requests that owe it something, and collects its balances in the vault. Waits until
 * there is enough or it is old, and until gas is cheap in any case. It never gives up on what it is owed, however long
 * that takes.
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
  private l1: { state: CanonicalL1State; isDone: boolean } | undefined;
  /** What the vault owes to each beneficiary, apart from what is not settled. */
  private balances: { beneficiary: EthAddress; amount: bigint }[] = [];
  private owed: OwedSummary | undefined;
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
    const { tracker, settlements, sender, payeeScreener, payee, config, log, pollIntervalMs } = this.deps;
    this.stopping = new AbortController();
    this.l1 = undefined;
    this.balances = [];
    this.owed = undefined;
    this.nextBatchBlock = 0n;
    this.seenMined.clear();
    this.errors.clear();
    await tracker.requests.addPayee(payee);
    const payees = await tracker.requests.getPayees();
    this.beneficiaries = [...payees, ...config.proverIds.filter(id => !payees.some(other => other.equals(id)))];
    settlements.start(payees);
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
    this.owed = undefined;
  }

  public getHealth(): RelayerComponentHealth {
    return { isWorking: this.errors.size === 0, lastError: this.lastError };
  }

  /** Returns what the vault owes on the last L1 block, or undefined if the last try to find out failed. */
  public getOwed(): OwedSummary | undefined {
    return this.owed;
  }

  /** Has to be called after each change to the store of requests. */
  public onRequestsChanged(changes: RelayRequestChanges): void {
    this.deps.settlements.onRequestsChanged(changes);
  }

  /** Does the work that is due now, without waiting for the next poll. */
  public async sync(): Promise<void> {
    await this.running?.trigger();
  }

  /** Runs each part on its own, so that one that fails does not hold the others back. */
  private async runPass(): Promise<void> {
    await this.runStep('follow the transactions to the vault', () => this.followAttempts());
    const hasState = await this.runStep('read L1', () => this.updateState());
    const { l1 } = this;
    const { settlements, sender } = this.deps;
    if (!hasState) {
      this.owed = undefined;
    }
    if (!hasState || !l1 || (l1.isDone && !settlements.hasChanges)) {
      return;
    }

    const { state } = l1;
    const { signal } = this.stopping;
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
    const isChecked = await run('check what to settle', () => settlements.update(state, getFinalState, signal));
    const hasBalances = await run('read the balances in the vault', () => this.readBalances(state));
    const isKnown =
      isChecked &&
      hasBalances &&
      (await run('find out if anything is owed', async () => {
        this.owed = await this.summarizeOwed(state, getFinalState);
        return false;
      }));
    if (!isKnown) {
      this.owed = undefined;
    }
    await run('settle requests', () => this.settle(state, getFinalState));
    await run('collect from the vault', () => this.collect(state));
    sender.endPass();
    l1.isDone = !hasMore;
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
      this.l1 = { state: await this.deps.getL1State(), isDone: false };
      // Keeps the sample recent, since the prices of executions and proofs use it and do not wait for it.
      this.deps.baseFees.peekLowBaseFee();
    }
  }

  /** Reports the transactions to the vault with a final outcome, which nobody needs any more. */
  private async followAttempts(): Promise<void> {
    const { pool, exposure, settlements, metrics, log } = this.deps;
    // Includes those of earlier versions for actions that do not exist any more, which nothing else would forget.
    const attempts = pool.attempts.getAttempts().filter(({ work }) => !work.some(({ key }) => isExecutionWorkKey(key)));

    for (const attempt of attempts) {
      if (attempt.state.type === 'mined' && !this.seenMined.has(attempt.hash)) {
        this.seenMined.add(attempt.hash);
        settlements.recheckReady();
      } else if (attempt.state.type !== 'mined') {
        this.seenMined.delete(attempt.hash);
      }
    }

    const final = attempts.filter(isIrreversibleAttempt);
    await exposure?.recordOutcomes(undefined, final);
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
    this.balances = await Promise.all(
      this.beneficiaries.map(async beneficiary => ({ beneficiary, amount: await state.getClaimable(beneficiary) })),
    );
    return false;
  }

  private async summarizeOwed(
    state: CanonicalL1State,
    getFinalState: () => Promise<CanonicalL1State>,
  ): Promise<OwedSummary> {
    const { settlements } = this.deps;
    const ready = settlements.getReady();
    const open = settlements.getOpen();
    const amount = this.getOwedWei(ready, state);
    let isDone = open.count === 0 && amount === 0n;
    if (isDone) {
      // A reorg can undo a collection, whoever sent it, and then the vault owes the balance again.
      const finalState = await getFinalState();
      const balances = await Promise.all(this.beneficiaries.map(beneficiary => finalState.getClaimable(beneficiary)));
      isDone = aztecToWei(sumBigint(balances), state.ethPerFeeAsset) === 0n;
    }
    return {
      openRequests: open.count,
      readyRequests: ready.length,
      amount,
      oldestAge: open.oldest === undefined ? 0 : Math.max(0, getAge(open.oldest, state)),
      isDone,
    };
  }

  /** Returns everything that the vault owes, in wei, as if it were settled together. */
  private getOwedWei(ready: ReadySettlement[], { ethPerFeeAsset }: CanonicalL1State): bigint {
    const amounts = [...ready.map(({ income }) => income), ...this.balances.map(({ amount }) => amount)];
    return aztecToWei(sumBigint(amounts), ethPerFeeAsset);
  }

  /** Whether the tips of some requests and those that are already in the vault are enough to not wait any longer. */
  private hasEnoughTips(ready: ReadySettlement[], { ethPerFeeAsset }: CanonicalL1State): boolean {
    const { config, settlements } = this.deps;
    // The vault only holds tips for the operator, since it sends what pays for an execution.
    const tips = sumTips(
      ready.flatMap(({ payments }) => payments),
      settlements.isOurs,
    );
    const total = tips + sumBigint(this.balances.map(({ amount }) => amount));
    return aztecToWei(total, ethPerFeeAsset) >= config.minAmountWei;
  }

  /** Whether it is time to settle some requests, whatever that costs. */
  private isTimeToSettle(ready: ReadySettlement[], state: CanonicalL1State): boolean {
    const { maxAgeS } = this.deps.config;
    return (
      ready.length > 0 &&
      (this.hasEnoughTips(ready, state) || ready.some(({ createdAt }) => getAge(createdAt, state) >= maxAgeS))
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
    const { settlements, sender, baseFees, payeeScreener, vault, config, log } = this.deps;
    const isTimeFor = (ready: ReadySettlement[]) => this.isTimeToSettle(ready, state);
    // Those that are held back must not make it time to settle the others.
    const getPossible = () => settlements.getReady().filter(item => this.getPayeeStatus(item) !== 'held-back');
    if (state.block.number < this.nextBatchBlock || !isTimeFor(getPossible())) {
      return false;
    }
    const { maxGasPrice } = config;
    const priority = this.isOverdue(getPossible(), state) ? 'overdue' : 'normal';
    const maxBaseFee = await baseFees.getLowBaseFee();
    const opened = await sender.openSlot(SETTLEMENT_TASK, state, { maxGasPrice, maxBaseFee, priority });
    if (typeof opened === 'string') {
      if (opened === 'expensive') {
        this.warnGasPrice(state);
      } else if (opened === 'not-low') {
        this.logBaseFee(state, maxBaseFee);
      }
      return opened === 'busy';
    }
    using slot = opened;

    const getWorthIt = () => getWorthwhile(getPossible(), slot.gasPrice, state.ethPerFeeAsset);
    if (!isTimeFor(getWorthIt())) {
      return false;
    }
    const { isOurs } = settlements;
    const unknown = getWorthIt().filter(item => this.getPayeeStatus(item) === 'unknown');
    payeeScreener?.check(compactArray(selectBatch(unknown).map(({ payments }) => findOtherPayee(payments, isOurs))));
    const isChecking = payeeScreener?.isChecking ?? false;

    // What is owed to the operator does not wait for the answers about others.
    const getCandidates = () => getWorthIt().filter(item => this.getPayeeStatus(item) === 'accepted');
    if (!isTimeFor(getCandidates())) {
      return isChecking;
    }
    // Others may have settled some of them since they were checked.
    const selected = await settlements.refresh(selectBatch(getCandidates()), state, getFinalState);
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
      onRefused,
    });
    if (hasLeftOut && !(batch && isTimeFor(batch.items))) {
      // It can be time for others, which did not fit.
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

  /** Collects the balances for which it is time. Returns whether to try again on the same L1 block. */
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
    const isOld = getAge(since, state) >= config.maxAgeS;
    if (!isOld && !this.hasEnoughTips([], state)) {
      return false;
    }

    const value = aztecToWei(amount, state.ethPerFeeAsset);
    const isWorthALook = value > VAULT_GAS.collect.least * state.nextBlock.baseFee;
    const opened = await sender.openSlot(getCollectionTask(beneficiary), state, {
      maxGasPrice: config.maxGasPrice,
      maxBaseFee: await baseFees.getLowBaseFee(),
      priority: isOld && isWorthALook ? 'overdue' : 'normal',
    });
    if (typeof opened === 'string') {
      return opened === 'busy';
    }
    using slot = opened;
    if (value <= VAULT_GAS.collect.least * slot.gasPrice) {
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
      return false;
    }
    if (value <= call.cost) {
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
