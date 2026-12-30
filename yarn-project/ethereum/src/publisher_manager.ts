import { compactArray, maxBy, pick, unique } from '@aztec-labs/foundation/collection';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type Logger, type LoggerBindings, createLogger } from '@aztec-labs/foundation/log';
import { allToCompletion } from '@aztec-labs/foundation/promise';
import { ReadWriteLock } from '@aztec-labs/foundation/queue';
import { RunningPromise } from '@aztec-labs/foundation/running-promise';
import { DateProvider } from '@aztec-labs/foundation/timer';
import { formatEther } from 'viem';

import {
  type FeesPerGas,
  INSUFFICIENT_FUNDS_BACKOFF_MS,
  L1TxUtils,
  type SendCostRequirement,
  TxUtilsState,
  computeSendCost,
} from './l1_tx_utils/index.js';
import type { PublisherFunder } from './publisher_funder.js';
import { PublisherLease } from './publisher_lease.js';

export { type PublisherLease, PublisherLeaseError, type PublisherLeaseState } from './publisher_lease.js';

/**
 * Selection rank per publisher state (lower is better). IDLE and MINED rank equally: a publisher whose sends keep
 * failing (e.g. for lack of funds) never leaves IDLE, so ranking IDLE above MINED would let it beat a working one.
 * In-flight states come next, and cancelled or not-mined states last since they represent failures to mine.
 */
const stateRank: Record<TxUtilsState, number> = {
  [TxUtilsState.IDLE]: 0,
  [TxUtilsState.MINED]: 0,
  [TxUtilsState.SPEED_UP]: 1,
  [TxUtilsState.SENT]: 1,
  [TxUtilsState.CANCELLED]: 2,
  [TxUtilsState.NOT_MINED]: 2,
};

// Which states represent a busy publisher that we should avoid if possible
const busyStates: TxUtilsState[] = [
  TxUtilsState.SENT,
  TxUtilsState.SPEED_UP,
  TxUtilsState.CANCELLED,
  TxUtilsState.NOT_MINED,
];

const LOW_BALANCE_WARNING_INTERVAL_MS = 10 * 60 * 1000;
const DEFAULT_LOW_BALANCE_WARNING_MULTIPLIER = 4;
const NO_AFFORDABLE_PUBLISHER_WARNING_KEY = 'no-affordable-publisher';

/** What a manager needs from the funder of its publishers. */
export type PublisherManagerFunder = Pick<
  PublisherFunder,
  'getSenderAddress' | 'getSenderBalance' | 'threshold' | 'sendCount' | 'request'
>;

/** An L1 publisher with its dedicated, optionally shared, funding account. */
export type Publisher<T extends L1TxUtils = L1TxUtils> = {
  readonly sender: T;
  readonly funder?: PublisherFunder;
};

export type PublisherFilter<UtilsType extends L1TxUtils> = (utils: UtilsType) => boolean;

/** Config accepted by PublisherManager. */
type PublisherManagerConfig = {
  publisherAllowInvalidStates?: boolean;
  /** Warn when a publisher balance is below this multiple of the ETH required for the reference send. */
  publisherLowBalanceWarningMultiplier?: number;
};

/** A send the periodic balance check prices at current fees, to report whether publishers can afford it. */
export type ReferenceSend = {
  /** Short name of the send for logs, such as "proposal" or "epoch proof". */
  name: string;
  requirement: SendCostRequirement;
};

/** Balances read by a periodic balance check, and how many reference sends each publisher can afford. */
export type PublisherBalanceSnapshot = {
  /** Publishers whose balance could be read. */
  publishers: {
    address: string;
    balance: bigint;
    /**
     * Number of reference sends the balance covers at current fees, 0 while backed off after an insufficient funds
     * rejection. Unset without a reference send or if fees could not be read.
     */
    sendsAffordable?: number;
  }[];
  funders: { address: string; balance: bigint }[];
  /** ETH needed for the reference send at current fees. Unset without a reference send or if fees could not be read. */
  required?: bigint;
};

/** Metrics emitted by the PublisherManager from its periodic balance check. */
export interface IPublisherManagerMetrics {
  /** Records the latest balance snapshot, replacing the previous one. Undefined clears it once the manager stops. */
  recordBalanceSnapshot(snapshot: PublisherBalanceSnapshot | undefined): void;
}

/** Balance snapshot of a publisher considered for an L1 send. */
export type PublisherBalanceInfo = {
  address: string;
  balance: bigint;
  state: string;
  /** Balance at which a previous send was rejected for insufficient funds, if the publisher is backed off. */
  insufficientFundsAtBalance?: bigint;
};

/** Thrown when publishers are available but none holds enough ETH to afford the requested L1 send. */
export class NoAffordablePublisherError extends Error {
  constructor(
    public readonly required: bigint,
    public readonly requirement: SendCostRequirement,
    public readonly fees: FeesPerGas,
    public readonly publishers: PublisherBalanceInfo[],
  ) {
    super(
      `No publisher can afford the L1 send: requires ${formatEther(required)} ETH ` +
        `(balances: ${publishers.map(p => `${p.address}=${formatEther(p.balance)}`).join(', ') || 'none'})`,
    );
    this.name = 'NoAffordablePublisherError';
  }

  /**
   * ETH the best funded publisher that is not backed off after an insufficient funds rejection is missing to afford the
   * send. Undefined if every publisher is backed off.
   */
  public shortfall(): bigint | undefined {
    const richest = this.getRichestNotBackedOff();
    return richest === undefined ? undefined : this.required - richest.balance;
  }

  /** Tells the operator which publisher to fund and with how much ETH for the send to become affordable. */
  public describeFunding(): string {
    const richest = this.getRichestNotBackedOff();
    if (richest === undefined || this.required <= richest.balance) {
      const minutes = INSUFFICIENT_FUNDS_BACKOFF_MS / 60_000;
      return (
        `every publisher is backed off after an insufficient funds rejection ` +
        `until its balance increases or ${minutes} minutes pass`
      );
    }
    const shortfall = formatEther(this.required - richest.balance);
    const others = this.publishers.filter(p => p.address !== richest.address);
    const alternative =
      others.length === 0
        ? ''
        : `, or top up any of ${others.map(p => p.address).join(', ')} to ${formatEther(this.required)} ETH`;
    return `fund ${richest.address} with ${shortfall} ETH more${alternative}`;
  }

  /** Structured context for logging. */
  public toLogContext() {
    return {
      required: this.required,
      shortfall: this.shortfall(),
      gasLimit: this.requirement.gasLimit,
      blobCount: this.requirement.blobCount,
      maxFeePerGas: this.fees.maxFeePerGas,
      maxFeePerBlobGas: this.fees.maxFeePerBlobGas,
      publishers: this.publishers,
    };
  }

  private getRichestNotBackedOff(): PublisherBalanceInfo | undefined {
    return maxBy(
      this.publishers.filter(p => p.insufficientFundsAtBalance === undefined),
      p => p.balance,
    );
  }
}

type PublisherWithBalance<UtilsType> = { publisher: UtilsType; balance: bigint };

/** A send priced at the given fees, with the ETH it requires. */
type SendCost = { requirement: SendCostRequirement; fees: FeesPerGas; required: bigint };

type SharedRead<V> = { activity: string; value: Promise<V> };

/**
 * What several calls to {@link PublisherManager.tryAcquireLease} read from L1, so that each thing is only read once. Only
 * for calls that go one right after the other. A balance is read again if its publisher did something since, and everything
 * if a read fails.
 */
export class SharedPublisherReads {
  private readonly balances = new Map<string, SharedRead<bigint>>();
  private readonly fees = new Map<string, SharedRead<FeesPerGas>>();

  /** @param activity - Changes whenever the publisher may have spent or received something. */
  public getBalance(
    publisher: Pick<L1TxUtils, 'getSenderAddress' | 'getSenderBalance'>,
    activity: string,
  ): Promise<bigint> {
    const address = publisher.getSenderAddress().toString();
    return this.share(this.balances, address, activity, () => publisher.getSenderBalance());
  }

  public getFees(hasBlobs: boolean, read: () => Promise<FeesPerGas>): Promise<FeesPerGas> {
    return this.share(this.fees, `${hasBlobs}`, '', read);
  }

  private share<V>(
    reads: Map<string, SharedRead<V>>,
    key: string,
    activity: string,
    read: () => Promise<V>,
  ): Promise<V> {
    const shared = reads.get(key);
    if (shared?.activity === activity) {
      return shared.value;
    }
    const value = read().catch(err => {
      this.balances.clear();
      this.fees.clear();
      throw err;
    });
    reads.set(key, { activity, value });
    return value;
  }
}

export class PublisherManager<UtilsType extends L1TxUtils = L1TxUtils> {
  private static readonly BALANCE_CHECK_INTERVAL_MS = 60 * 1000;
  protected log: Logger;
  private config: PublisherManagerConfig;
  public readonly publishers: readonly { sender: UtilsType; funder?: PublisherManagerFunder }[];
  private readonly funders: PublisherManagerFunder[];
  private readonly senders: UtilsType[];
  private readonly payer = new Map<UtilsType, PublisherManagerFunder>();
  private readonly canFund: (publisher: EthAddress) => boolean;
  protected readonly balanceCheckPromise: RunningPromise;
  private readonly lifecycle = new ReadWriteLock();
  private readonly metrics?: IPublisherManagerMetrics;
  private readonly referenceSend?: ReferenceSend;
  /** Whether the balance check has run since the last start, so the first one logs a summary of all balances. */
  private loggedBalanceSummary = false;
  /** Last time a balance warning was logged, per publisher address or per kind of warning. */
  private readonly lastLowBalanceWarningAt = new Map<string, number>();
  private readonly dateProvider: DateProvider;
  /** Latest lease taken on each publisher address, whether or not it has ended. */
  private readonly latestLeases = new Map<string, PublisherLease<UtilsType>>();
  private leaseCount = 0;
  /** Value of `unleasedSelectionCount` when `getAvailablePublisher` last returned each publisher address. */
  private readonly lastUnleasedSelection = new Map<string, number>();
  private unleasedSelectionCount = 0;

  constructor(
    publishers: readonly (UtilsType | Publisher<UtilsType>)[],
    config: PublisherManagerConfig,
    opts?: {
      bindings?: LoggerBindings;
      /** Tops up the publishers with a low balance. Whoever creates it has to start it before and stop it after. */
      funder?: PublisherManagerFunder;
      /** Whether a publisher with a low balance may get a top-up. All of them may by default. */
      canFund?: (publisher: EthAddress) => boolean;
      metrics?: IPublisherManagerMetrics;
      /**
       * Send the balance check prices to report whether publishers can afford it. Without one, balances are still
       * recorded, but affordability is neither recorded nor warned about.
       */
      referenceSend?: ReferenceSend;
      /** Clock for the expiry of leases. */
      dateProvider?: DateProvider;
    },
  ) {
    this.dateProvider = opts?.dateProvider ?? new DateProvider();
    this.canFund = opts?.canFund ?? (() => true);
    this.metrics = opts?.metrics;
    this.referenceSend = opts?.referenceSend;
    this.log = createLogger('publisher:manager', opts?.bindings);
    this.log.info(`PublisherManager initialized with ${publishers.length} publishers.`);
    this.publishers = publishers.map(entry => ('sender' in entry ? entry : { sender: entry, funder: opts?.funder }));
    this.senders = this.publishers.map(({ sender }) => sender);
    for (const { sender, funder } of this.publishers) {
      if (funder) {
        this.payer.set(sender, funder);
      }
    }
    this.funders = unique([...this.payer.values()]);
    this.config = pick(config, 'publisherAllowInvalidStates', 'publisherLowBalanceWarningMultiplier');

    this.balanceCheckPromise = new RunningPromise(
      () => this.checkBalances(),
      this.log,
      PublisherManager.BALANCE_CHECK_INTERVAL_MS,
    );
  }

  /** Resume publisher transactions and periodically check balances. */
  public start(): Promise<void> {
    return this.lifecycle.runExclusive(async () => {
      if (this.balanceCheckPromise.isRunning()) {
        return;
      }
      try {
        await allToCompletion(
          this.publishers.map(async ({ sender }) => {
            sender.restart();
            await sender.loadStateAndResumeMonitoring();
          }),
        );
      } catch (err) {
        await this.stopPublishers();
        throw err;
      }
      this.loggedBalanceSummary = false;
      this.lastLowBalanceWarningAt.delete(NO_AFFORDABLE_PUBLISHER_WARNING_KEY);
      this.balanceCheckPromise.start();
    });
  }

  /** Drain the balance check before shutting down publisher monitors. */
  public stop(): Promise<void> {
    return this.lifecycle.runExclusive(async () => {
      await this.balanceCheckPromise.stop();
      this.metrics?.recordBalanceSnapshot(undefined);
      await this.stopPublishers();
    });
  }

  private async stopPublishers() {
    await allToCompletion(
      this.publishers.map(async ({ sender }) => {
        sender.interrupt();
        await sender.waitMonitoringStopped();
      }),
    );
  }

  /**
   * Finds and prioritises an available publisher. Candidates must pass the filter and not be busy (unless
   * `publisherAllowInvalidStates` is set and no idle publisher remains), and are ranked by state (see `stateRank`), then
   * highest balance, then least recently used. Publishers backed off after an insufficient funds rejection are skipped
   * until their balance increases or the backoff expires.
   *
   * With a `requirement`, only publishers whose balance covers the worst-case cost of that send are eligible, and a
   * {@link NoAffordablePublisherError} is thrown if there are none. Without one, selection is lenient: it prefers funded
   * publishers but falls back to unfunded ones rather than failing, for sends that are fine to attempt and lose.
   *
   * Never returns a leased publisher, but does not reserve the one it returns: a later call to this method or to
   * {@link tryAcquireLease} can select it again. Users of a pool that needs exclusive publishers must all take leases.
   */
  public async getAvailablePublisher(
    filter: PublisherFilter<UtilsType> = () => true,
    opts?: { requirement?: SendCostRequirement },
  ): Promise<UtilsType> {
    this.log.debug(`Getting available publisher`, {
      publishers: this.senders.map(p => ({
        address: p.getSenderAddress(),
        state: p.state,
        lastMined: p.lastMinedAtBlockNumber,
      })),
      requirement: opts?.requirement,
    });

    const filtered = this.senders.filter(pub => filter(pub) && !this.isLeased(pub));
    let validPublishers = filtered.filter(pub => !busyStates.includes(pub.state));

    // If none found but we allow invalid (busy) states, try again including them. When the send has a requirement we
    // also consider busy ones, so that an idle but unaffordable publisher does not hide a busy affordable one. Busy
    // publishers still rank below idle ones.
    if (this.config.publisherAllowInvalidStates && (validPublishers.length === 0 || opts?.requirement)) {
      if (validPublishers.length === 0) {
        this.log.warn(`No valid publishers found. Trying again including invalid states.`);
      }
      validPublishers = filtered;
    }

    if (validPublishers.length === 0) {
      throw new Error(`Failed to find an available publisher.`);
    }

    const balances = await this.getBalances(validPublishers);
    const cost = opts?.requirement && (await this.getSendCost(validPublishers[0], opts.requirement));

    // Leases may have been taken during the reads above. There must be no awaits from here on.
    const withBalance = balances.filter(p => !this.isLeased(p.publisher));
    if (withBalance.length === 0) {
      return this.getAvailablePublisher(filter, opts);
    }

    const candidates = cost ? this.getAffordable(withBalance, cost) : this.getLenientCandidates(withBalance);

    const sortedPublishers = candidates.sort((a, b) => {
      const stateComparison = stateRank[a.publisher.state] - stateRank[b.publisher.state];
      if (stateComparison !== 0) {
        return stateComparison;
      }
      if (a.balance !== b.balance) {
        return b.balance > a.balance ? 1 : -1;
      }
      const lastUsedComparison = Number(
        (a.publisher.lastMinedAtBlockNumber ?? 0n) - (b.publisher.lastMinedAtBlockNumber ?? 0n),
      );
      return lastUsedComparison;
    });

    const selected = sortedPublishers[0].publisher;
    this.lastUnleasedSelection.set(selected.getSenderAddress().toString(), ++this.unleasedSelectionCount);
    return selected;
  }

  /**
   * Takes a lease on the least recently leased publisher that passes the filter, is idle, is not leased, and can afford
   * the requirement at current fees. Returns undefined if there is none, without waiting for one to become available.
   * Busy publishers are never leased, even if `publisherAllowInvalidStates` is set.
   *
   * An idle publisher can still have a transaction that may land, since its state only reflects the last one it sent
   * and is unaware of any sent by other means. Callers that track those must exclude the publisher with the filter,
   * which is evaluated again when the lease is taken.
   *
   * @param opts.requirement - Send that the publisher must be able to afford.
   * @param opts.expiresInMs - Time the holder has to start signing before the lease expires. Must be positive.
   * @param opts.reads - What other calls right before this one read, to use it here too. By default, reads everything.
   */
  public async tryAcquireLease(opts: {
    requirement: SendCostRequirement;
    expiresInMs: number;
    filter?: PublisherFilter<UtilsType>;
    reads?: SharedPublisherReads;
  }): Promise<PublisherLease<UtilsType> | undefined> {
    const { requirement, expiresInMs, filter = () => true, reads = new SharedPublisherReads() } = opts;
    if (!Number.isFinite(expiresInMs) || expiresInMs <= 0) {
      throw new RangeError(`Invalid publisher lease expiry of ${expiresInMs}ms`);
    }

    const selectionsAtStart = this.unleasedSelectionCount;
    const isEligible = (publisher: UtilsType) =>
      this.isLeasable(publisher) &&
      // Selected by a concurrent getAvailablePublisher, whose caller has not had time to send yet.
      (this.lastUnleasedSelection.get(publisher.getSenderAddress().toString()) ?? 0) <= selectionsAtStart &&
      filter(publisher);

    const eligible = this.senders.filter(isEligible);
    if (eligible.length === 0) {
      return undefined;
    }

    const balances = await this.getBalances(eligible, reads);
    const cost = await this.getSendCost(eligible[0], requirement, reads);

    // Eligibility may have changed during the reads above. There must be no awaits from here until the lease is taken.
    const candidates = balances.filter(p => isEligible(p.publisher) && this.canAfford(p, cost.required));
    const selected = maxBy(candidates, p => -this.getLastLeaseGeneration(p.publisher))?.publisher;
    if (selected === undefined) {
      return undefined;
    }

    const expiresAtMs = this.dateProvider.now() + expiresInMs;
    const lease = new PublisherLease(selected, ++this.leaseCount, expiresAtMs, this.dateProvider);
    this.latestLeases.set(selected.getSenderAddress().toString(), lease);
    this.log.debug(`Leased publisher ${lease.address}`, {
      address: lease.address,
      generation: lease.generation,
      expiresAtMs,
    });
    return lease;
  }

  /**
   * Returns whether the publisher is idle and not leased, without reading L1. {@link tryAcquireLease} can still refuse
   * it, since it also needs the publisher to afford the send.
   */
  public isLeasable(publisher: UtilsType): boolean {
    return !busyStates.includes(publisher.state) && !this.isLeased(publisher);
  }

  /** Returns the publisher with an address, whatever its state, or undefined if this manager does not have it. */
  public findPublisher(address: EthAddress): UtilsType | undefined {
    return this.senders.find(publisher => publisher.getSenderAddress().equals(address));
  }

  /** Returns the addresses of all the publishers. */
  public getAddresses(): EthAddress[] {
    return this.senders.map(publisher => publisher.getSenderAddress());
  }

  /** Returns something else each time that a publisher was used or that publishers were funded. */
  private getActivity(publisher: UtilsType): string {
    const address = publisher.getSenderAddress().toString();
    const lease = this.latestLeases.get(address)?.generation;
    return [
      publisher.state,
      lease,
      this.lastUnleasedSelection.get(address),
      this.payer.get(publisher)?.sendCount,
    ].join();
  }

  private isLeased(publisher: UtilsType): boolean {
    const lease = this.latestLeases.get(publisher.getSenderAddress().toString());
    return lease !== undefined && lease.state !== 'released';
  }

  /** Returns the generation of the last lease taken on the publisher, or 0 if it was never leased. */
  private getLastLeaseGeneration(publisher: UtilsType): number {
    return this.latestLeases.get(publisher.getSenderAddress().toString())?.generation ?? 0;
  }

  /**
   * Reads the balance of every publisher and the funder, prices the reference send at current fees, records metrics,
   * logs balances that are low or cannot afford the reference send, and asks the funder, if there is one, to top up
   * the publishers below its threshold. Runs once a minute while started.
   */
  protected async checkBalances(): Promise<void> {
    const [publisherBalances, funderBalances] = await Promise.all([
      Promise.all(this.senders.map(publisher => this.tryGetBalance(publisher))),
      Promise.all(this.funders.map(funder => this.tryGetBalance(funder))),
    ]);
    const withBalance = this.senders.flatMap((publisher, i) => {
      const balance = publisherBalances[i];
      return balance === undefined ? [] : [{ publisher, balance }];
    });
    const cost = await this.tryGetReferenceCost();
    const required = cost !== undefined && cost.required > 0n ? cost.required : undefined;

    const snapshot: PublisherBalanceSnapshot = {
      publishers: withBalance.map(({ publisher, balance }) => ({
        address: publisher.getSenderAddress().toString(),
        balance,
        sendsAffordable:
          required === undefined
            ? undefined
            : publisher.hasActiveInsufficientFundsBackoff(balance)
              ? 0
              : Number(balance / required),
      })),
      funders: compactArray(
        this.funders.map((funder, i) => {
          const balance = funderBalances[i];
          return balance === undefined ? undefined : { address: funder.getSenderAddress().toString(), balance };
        }),
      ),
      required,
    };
    this.metrics?.recordBalanceSnapshot(snapshot);

    this.logBalances(withBalance, snapshot, cost?.fees);
    if (required !== undefined) {
      this.warnOnLowBalances(withBalance, required);
    }

    for (const [funder, group] of Map.groupBy(withBalance, ({ publisher }) => this.payer.get(publisher))) {
      const threshold = funder?.threshold;
      if (funder && threshold !== undefined) {
        const low = group.filter(({ balance }) => balance < threshold);
        funder.request(low.map(({ publisher }) => publisher.getSenderAddress()).filter(this.canFund));
      }
    }
  }

  private getBalances(
    publishers: UtilsType[],
    reads = new SharedPublisherReads(),
  ): Promise<PublisherWithBalance<UtilsType>[]> {
    return Promise.all(
      publishers.map(async publisher => ({
        publisher,
        balance: await reads.getBalance(publisher, this.getActivity(publisher)),
      })),
    );
  }

  /**
   * Prices a send at current fees, read through the given publisher. All publishers share the L1 network, so fees are
   * fetched once rather than per publisher.
   */
  private async getSendCost(
    publisher: UtilsType,
    requirement: SendCostRequirement,
    reads = new SharedPublisherReads(),
  ): Promise<SendCost> {
    const hasBlobs = requirement.blobCount > 0;
    const fees = await reads.getFees(hasBlobs, () => publisher.getFeesPerGas(undefined, hasBlobs, 0));
    return { requirement, fees, required: computeSendCost(fees, requirement) };
  }

  private canAfford({ publisher, balance }: PublisherWithBalance<UtilsType>, required: bigint): boolean {
    return balance >= required && !publisher.isBackedOffForInsufficientFunds(balance);
  }

  /** Returns the publishers that can afford the send, or throws NoAffordablePublisherError if none. */
  private getAffordable(
    publishers: PublisherWithBalance<UtilsType>[],
    { requirement, fees, required }: SendCost,
  ): PublisherWithBalance<UtilsType>[] {
    const affordable = publishers.filter(p => this.canAfford(p, required));
    if (affordable.length === 0) {
      throw new NoAffordablePublisherError(required, requirement, fees, this.toBalanceInfo(publishers));
    }
    return affordable;
  }

  private toBalanceInfo(publishers: PublisherWithBalance<UtilsType>[]): PublisherBalanceInfo[] {
    return publishers.map(({ publisher, balance }) => ({
      address: publisher.getSenderAddress().toString(),
      balance,
      state: TxUtilsState[publisher.state],
      insufficientFundsAtBalance: publisher.hasActiveInsufficientFundsBackoff(balance)
        ? publisher.getInsufficientFundsAtBalance()
        : undefined,
    }));
  }

  /**
   * Prefers publishers that are funded and not backed off after an insufficient funds rejection, but never returns an
   * empty list: if every candidate is excluded, falls back to the full set so lenient sends still have something to try.
   */
  private getLenientCandidates(publishers: PublisherWithBalance<UtilsType>[]): PublisherWithBalance<UtilsType>[] {
    const usable = publishers.filter(p => p.balance > 0n && !p.publisher.isBackedOffForInsufficientFunds(p.balance));
    if (usable.length > 0) {
      return usable;
    }
    const funded = publishers.filter(p => p.balance > 0n);
    if (funded.length > 0) {
      return funded;
    }
    this.log.warn(`All candidate publishers have zero balance; selecting from unfunded publishers.`);
    return publishers;
  }

  private async tryGetBalance(
    utils: Pick<UtilsType, 'getSenderAddress' | 'getSenderBalance'>,
  ): Promise<bigint | undefined> {
    try {
      return await utils.getSenderBalance();
    } catch (err) {
      const address = utils.getSenderAddress().toString();
      if (this.shouldWarn(`balance-read:${address}`)) {
        this.log.warn(`Failed to read L1 balance of account`, { address, err });
      }
      return undefined;
    }
  }

  private async tryGetReferenceCost(): Promise<SendCost | undefined> {
    const { referenceSend } = this;
    if (referenceSend === undefined || this.senders.length === 0) {
      return undefined;
    }
    try {
      return await this.getSendCost(this.senders[0], referenceSend.requirement);
    } catch (err) {
      if (this.shouldWarn('fee-read')) {
        this.log.warn(`Failed to read L1 fees to check whether publishers can afford a ${referenceSend.name}`, { err });
      }
      return undefined;
    }
  }

  /**
   * Logs a summary of all balances on the first check after a start, and an error (at most once per interval) while no
   * publisher can afford the reference send.
   */
  private logBalances(
    publishers: PublisherWithBalance<UtilsType>[],
    snapshot: PublisherBalanceSnapshot,
    fees: FeesPerGas | undefined,
  ): void {
    const firstCheck = !this.loggedBalanceSummary;
    this.loggedBalanceSummary = true;
    const { referenceSend } = this;
    const { required } = snapshot;
    const context = {
      publishers: snapshot.publishers.map(p => ({
        address: p.address,
        balance: formatEther(p.balance),
        sendsAffordable: p.sendsAffordable,
      })),
      referenceSend: referenceSend?.name,
      required: required === undefined ? undefined : formatEther(required),
      funders: snapshot.funders.map(({ address, balance }) => ({ address, balance: formatEther(balance) })),
    };

    const allRead = publishers.length === this.senders.length;
    const noneAffordable =
      referenceSend !== undefined &&
      required !== undefined &&
      fees !== undefined &&
      allRead &&
      snapshot.publishers.length > 0 &&
      snapshot.publishers.every(p => (p.sendsAffordable ?? 0) < 1);

    if (!noneAffordable) {
      // Only a publisher seen affording the send ends an episode. A check that could not tell (failed reads) must not
      // reset the rate limit, or alternating failed and empty checks would log the error on every empty one.
      if (snapshot.publishers.some(p => (p.sendsAffordable ?? 0) >= 1)) {
        this.lastLowBalanceWarningAt.delete(NO_AFFORDABLE_PUBLISHER_WARNING_KEY);
      }
      if (firstCheck) {
        this.log.info(`Publisher balances`, context);
      }
      return;
    }

    if (this.shouldWarn(NO_AFFORDABLE_PUBLISHER_WARNING_KEY)) {
      const err = new NoAffordablePublisherError(
        required,
        referenceSend.requirement,
        fees,
        this.toBalanceInfo(publishers),
      );
      this.log.error(`No publisher can afford a ${referenceSend.name} at current L1 fees: ${err.describeFunding()}`, {
        ...context,
        shortfall: err.shortfall(),
      });
    }
  }

  /** Warns at most once per interval for every publisher below the low-balance level. */
  private warnOnLowBalances(publishers: PublisherWithBalance<UtilsType>[], required: bigint): void {
    const multiplier = this.config.publisherLowBalanceWarningMultiplier ?? DEFAULT_LOW_BALANCE_WARNING_MULTIPLIER;
    const warningLevel = (required * BigInt(Math.round(multiplier * 1000))) / 1000n;

    for (const { publisher, balance } of publishers) {
      if (balance >= warningLevel) {
        continue;
      }
      const address = publisher.getSenderAddress().toString();
      if (this.shouldWarn(address)) {
        this.log.warn(`Publisher balance is low relative to the ETH required for an L1 send`, {
          address,
          balance,
          required,
          multiplier,
          warningLevel,
        });
      }
    }

    const publisherFundingThreshold = this.funders[0]?.threshold;
    if (
      publisherFundingThreshold !== undefined &&
      publisherFundingThreshold < warningLevel &&
      this.shouldWarn('funding-threshold')
    ) {
      this.log.warn(`Publisher funding threshold is below the low-balance warning level`, {
        publisherFundingThreshold,
        warningLevel,
        required,
        multiplier,
      });
    }
  }

  private shouldWarn(key: string): boolean {
    const now = Date.now();
    const last = this.lastLowBalanceWarningAt.get(key);
    if (last !== undefined && now - last < LOW_BALANCE_WARNING_INTERVAL_MS) {
      return false;
    }
    this.lastLowBalanceWarningAt.set(key, now);
    return true;
  }
}
