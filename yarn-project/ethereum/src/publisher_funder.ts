import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type Logger, type LoggerBindings, createLogger } from '@aztec-labs/foundation/log';
import { DateProvider } from '@aztec-labs/foundation/timer';
import { type Hex, formatEther } from 'viem';

import { Multicall3 } from './contracts/multicall.js';
import type { L1TxRequest, L1TxUtils } from './l1_tx_utils/index.js';
import { describeErrorWithoutUrls } from './utils.js';

const LOG_INTERVAL_MS = 10 * 60 * 1000;

/** When to top up an account, and with how much, in wei. */
export type PublisherFundingAmounts = {
  /** Accounts with less than this get a top-up. */
  threshold: bigint;
  amount: bigint;
};

/**
 * What became of an attempt to top up accounts:
 * - `success`: the transaction was mined and did not revert.
 * - `failed`: it could not check the accounts or send the transaction, or it does not know that one of its own was mined.
 * - `unaffordable`: the funding account does not have enough for all the accounts that need it.
 */
export const PUBLISHER_FUNDING_STATUSES = ['success', 'failed', 'unaffordable'] as const;
export type PublisherFundingStatus = (typeof PUBLISHER_FUNDING_STATUSES)[number];

export interface IPublisherFunderMetrics {
  recordFunding(status: PublisherFundingStatus): void;
}

type AccountWithBalance = { account: EthAddress; balance: bigint };

/**
 * The only sender of the funding account of a node. It tops up the publishers of all the roles, one transaction at a time.
 *
 * Every top-up has the first nonce that L1 did not use yet when the balances were read, in the same block. So it can only
 * be mined if no other transaction of the funding account was mined since then, whatever the L1 node says about pending ones.
 */
export class PublisherFunder {
  protected readonly log: Logger;
  private readonly metrics?: IPublisherFunderMetrics;
  private readonly dateProvider: DateProvider;
  /** Accounts that a role asked for since the last transaction. */
  private readonly requested = new Map<string, EthAddress>();
  protected funding: Promise<void> | undefined;
  private isRunning = false;
  private _sendCount = 0;
  private readonly lastLoggedAt = new Map<string, number>();

  /** @param amounts - Without them, it never sends anything. */
  constructor(
    private readonly l1TxUtils: L1TxUtils,
    private readonly amounts: PublisherFundingAmounts | undefined,
    opts: { bindings?: LoggerBindings; metrics?: IPublisherFunderMetrics; dateProvider?: DateProvider } = {},
  ) {
    this.log = createLogger('publisher:funder', opts.bindings);
    this.metrics = opts.metrics;
    this.dateProvider = opts.dateProvider ?? new DateProvider();
  }

  public getSenderAddress(): EthAddress {
    return this.l1TxUtils.getSenderAddress();
  }

  /** Balance below which an account gets a top-up, or undefined if none does. */
  public get threshold(): bigint | undefined {
    return this.amounts?.threshold;
  }

  /** How many of its transactions ended, whatever their result. Balances that were read before that can be old. */
  public get sendCount(): number {
    return this._sendCount;
  }

  public getSenderBalance(): Promise<bigint> {
    return this.l1TxUtils.getSenderBalance();
  }

  /** Has to be called before the roles start, and goes on with the transaction of an earlier run, if there is one. */
  public async start(): Promise<void> {
    if (this.isRunning) {
      return;
    }
    this.l1TxUtils.restart();
    await this.l1TxUtils.loadStateAndResumeMonitoring();
    this.isRunning = true;
  }

  /** Has to be called after the roles stop. A transaction on its way can still be mined. */
  public async stop(): Promise<void> {
    this.isRunning = false;
    this.requested.clear();
    this.l1TxUtils.interrupt();
    await this.funding;
    await this.l1TxUtils.waitMonitoringStopped();
  }

  /**
   * Asks for a top-up of accounts that seem to need one. Returns at once: it reads their balances again when their turn
   * comes, and does not repeat what cannot be done then. Whoever asks does it again while the balances are low.
   */
  public request(accounts: EthAddress[]): void {
    if (!this.isRunning || !this.amounts || accounts.length === 0) {
      return;
    }
    accounts.forEach(account => this.requested.set(account.toString(), account));
    this.funding ??= this.fundRequested(this.amounts);
  }

  private async fundRequested(amounts: PublisherFundingAmounts): Promise<void> {
    while (this.isRunning && this.requested.size > 0) {
      const accounts = [...this.requested.values()];
      this.requested.clear();
      try {
        await this.fund(accounts, amounts);
      } catch (err) {
        if (this.isRunning) {
          this.metrics?.recordFunding('failed');
          this.log.warn(`Could not top up L1 accounts, will try again if they still need it`, {
            accounts: accounts.map(String),
            reason: describeErrorWithoutUrls(err),
          });
        }
      }
    }
    this.funding = undefined;
  }

  private async fund(accounts: EthAddress[], amounts: PublisherFundingAmounts): Promise<void> {
    const { l1TxUtils } = this;
    const { client } = l1TxUtils;
    const funder = l1TxUtils.getSenderAddress();
    if (l1TxUtils.isMonitoring) {
      this.logPending();
      return;
    }

    const { number: blockNumber } = await client.getBlock({ blockTag: 'latest', includeTransactions: false });
    const getBalance = (account: EthAddress) => client.getBalance({ address: account.toString(), blockNumber });
    const [nonce, pendingCount, funderBalance, balances] = await Promise.all([
      client.getTransactionCount({ address: funder.toString(), blockNumber }),
      client.getTransactionCount({ address: funder.toString(), blockTag: 'pending' }),
      getBalance(funder),
      Promise.all(accounts.map(async account => ({ account, balance: await getBalance(account) }))),
    ]);

    const low = balances.filter(({ balance }) => balance < amounts.threshold).sort(compareBalances);
    if (low.length === 0) {
      return;
    }
    const lastNonce = l1TxUtils.getHighestSentNonce() ?? -1;
    if (lastNonce > nonce || pendingCount > (lastNonce === nonce ? nonce + 1 : nonce)) {
      this.logPending();
      return;
    }

    const topUp = await this.buildTopUp(low, funderBalance, amounts.amount);
    this.checkFunderBalance(low, topUp?.count ?? 0, funderBalance, amounts.amount);
    if (!topUp) {
      return;
    }
    const funded = low.slice(0, topUp.count).map(({ account }) => account.toString());
    this.log.info(`Topping up ${funded.length} L1 accounts`, { funded, amount: formatEther(amounts.amount), nonce });
    const { receipt } = await l1TxUtils
      .sendAndMonitorTransaction(topUp.request, { gasLimit: topUp.gasLimit }, undefined, {
        nonce,
        followUnansweredSend: true,
        purpose: 'publisher_funding',
      })
      .finally(() => this._sendCount++);
    if (receipt.status !== 'success') {
      throw new Error(`Top-up transaction reverted: ${receipt.transactionHash}`);
    }
    this.metrics?.recordFunding('success');
    this.log.info(`Topped up ${funded.length} L1 accounts`, { funded, txHash: receipt.transactionHash });
  }

  /** Returns the transaction for as many accounts as the funding account can pay for with its gas, if for any. */
  private async buildTopUp(
    low: AccountWithBalance[],
    funderBalance: bigint,
    amount: bigint,
  ): Promise<{ request: L1TxRequest; gasLimit: bigint; count: number } | undefined> {
    const { l1TxUtils } = this;
    const { maxFeePerGas } = await l1TxUtils.getFeesPerGas();
    const affordable = funderBalance / amount;
    for (let count = affordable < low.length ? Number(affordable) : low.length; count > 0; count--) {
      const calls = low.slice(0, count).map(({ account }) => ({ to: account.toString() as Hex, value: amount }));
      const request = Multicall3.encodeForwardValue(calls);
      const gasLimit = await l1TxUtils.estimateGas(l1TxUtils.getSenderAddress().toString(), request);
      if (funderBalance >= request.value + gasLimit * maxFeePerGas) {
        return { request, gasLimit, count };
      }
    }
    return undefined;
  }

  private checkFunderBalance(low: AccountWithBalance[], count: number, funderBalance: bigint, amount: bigint): void {
    const context = {
      funder: this.getSenderAddress(),
      balance: formatEther(funderBalance),
      amount: formatEther(amount),
    };
    if (count < low.length) {
      this.metrics?.recordFunding('unaffordable');
      if (this.shouldLog('unaffordable')) {
        const notFunded = low.slice(count).map(({ account }) => account.toString());
        this.log.error(`The funding account cannot pay for ${notFunded.length} top-ups and their gas, add ETH to it`, {
          ...context,
          notFunded,
        });
      }
    } else if (funderBalance < 10n * amount && this.shouldLog('low')) {
      this.log.warn(`The funding account has less than 10 top-ups left`, context);
    }
  }

  private logPending(): void {
    if (this.shouldLog('pending')) {
      this.log.warn(`No top-ups until an earlier transaction of the funding account is mined or dropped`, {
        funder: this.getSenderAddress(),
      });
    }
  }

  private shouldLog(key: string): boolean {
    const now = this.dateProvider.now();
    const last = this.lastLoggedAt.get(key);
    if (last !== undefined && now - last < LOG_INTERVAL_MS) {
      return false;
    }
    this.lastLoggedAt.set(key, now);
    return true;
  }
}

/** The accounts with the lowest balances go first, for when there is not enough for all. */
function compareBalances(a: AccountWithBalance, b: AccountWithBalance): number {
  return a.balance < b.balance ? -1 : a.balance > b.balance ? 1 : 0;
}
