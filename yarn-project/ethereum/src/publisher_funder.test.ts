import { times } from '@aztec-labs/foundation/collection';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { promiseWithResolvers } from '@aztec-labs/foundation/promise';
import { retryFastUntil } from '@aztec-labs/foundation/retry';
import { ManualDateProvider } from '@aztec-labs/foundation/timer';
import { jest } from '@jest/globals';
import { type Hex, decodeFunctionData } from 'viem';

import { aggregate3ValueAbi } from './contracts/multicall.js';
import type { L1TxConfig, L1TxRequest, L1TxUtils, SendAndMonitorOpts } from './l1_tx_utils/index.js';
import {
  type IPublisherFunderMetrics,
  PublisherFunder,
  type PublisherFundingAmounts,
  type PublisherFundingStatus,
} from './publisher_funder.js';

const GAS = 100n;
const FEE = 2n;
const GAS_COST = GAS * FEE;

describe('PublisherFunder', () => {
  const amounts = { threshold: 1000n, amount: 5000n };

  let l1: FakeFundingAccount;
  let statuses: PublisherFundingStatus[];
  let dateProvider: ManualDateProvider;
  let funder: TestPublisherFunder;
  let accounts: EthAddress[];

  beforeEach(async () => {
    l1 = new FakeFundingAccount(1_000_000n);
    statuses = [];
    dateProvider = new ManualDateProvider();
    accounts = times(3, () => EthAddress.random());
    await create(amounts);
  });

  afterEach(async () => {
    l1.finishSend();
    await funder.stop();
  });

  const create = async (amounts: PublisherFundingAmounts | undefined) => {
    const metrics: IPublisherFunderMetrics = { recordFunding: status => statuses.push(status) };
    funder = new TestPublisherFunder(l1 as unknown as L1TxUtils, amounts, { metrics, dateProvider });
    await funder.start();
  };

  const setBalances = (...balances: bigint[]) => balances.forEach((balance, i) => l1.setBalance(accounts[i], balance));
  const getBalances = () => accounts.map(account => l1.getBalance(account));

  it('tops up those strictly below the threshold, in one transaction', async () => {
    setBalances(999n, 1000n, 0n);
    funder.request(accounts);
    await funder.waitUntilIdle();
    expect(getBalances()).toEqual([5999n, 1000n, 5000n]);
    expect(l1.nonce).toBe(1);
    expect(funder.sendCount).toBe(1);
    expect(statuses).toEqual(['success']);
  });

  it('tops up again an account that is low later', async () => {
    funder.request([accounts[0]]);
    await funder.waitUntilIdle();
    setBalances(10n);
    funder.request([accounts[0]]);
    await funder.waitUntilIdle();
    expect(l1.getBalance(accounts[0])).toBe(5010n);
  });

  it('gives an account one top-up if several roles ask for it, also while the first one is on its way', async () => {
    setBalances(0n, 0n, 2000n);
    l1.holdSend();
    funder.request([accounts[0]]);
    await retryFastUntil(() => l1.isSending, 'the first top-up is sent');
    funder.request([accounts[0], accounts[1]]);
    funder.request([accounts[1], accounts[2]]);
    l1.finishSend();
    await funder.waitUntilIdle();
    expect(getBalances()).toEqual([5000n, 5000n, 2000n]);
    expect(l1.nonce).toBe(2);
  });

  it('sends nothing without amounts, before it starts or after it stops', async () => {
    await funder.stop();
    funder.request(accounts);
    await funder.waitUntilIdle();
    await create(undefined);
    funder.request(accounts);
    await funder.waitUntilIdle();
    expect(funder.threshold).toBeUndefined();
    expect(getBalances()).toEqual([0n, 0n, 0n]);
  });

  describe('with little ETH', () => {
    it('leaves the gas in the funding account, and pays for the accounts with the lowest balances', async () => {
      l1.setBalance(l1.getSenderAddress(), 15_000n + GAS_COST - 1n);
      setBalances(30n, 10n, 20n);
      funder.request(accounts);
      await funder.waitUntilIdle();
      expect(getBalances()).toEqual([30n, 5010n, 5020n]);
      expect(statuses).toEqual(['unaffordable', 'success']);
    });

    it('pays for all the accounts with exactly enough', async () => {
      l1.setBalance(l1.getSenderAddress(), 15_000n + GAS_COST);
      funder.request(accounts);
      await funder.waitUntilIdle();
      expect(getBalances()).toEqual([5000n, 5000n, 5000n]);
      expect(statuses).toEqual(['success']);
    });

    it('sends nothing if it cannot pay for one, and says so once every 10 minutes', async () => {
      l1.setBalance(l1.getSenderAddress(), 5000n + GAS_COST - 1n);
      const error = jest.spyOn(funder.getLogger(), 'error');
      const requestAt = async (seconds: number) => {
        dateProvider.advanceTime(seconds);
        funder.request(accounts);
        await funder.waitUntilIdle();
      };
      await requestAt(0);
      await requestAt(599);
      expect(error).toHaveBeenCalledTimes(1);
      await requestAt(1);
      expect(error).toHaveBeenCalledTimes(2);
      expect(l1.nonce).toBe(0);
      expect(statuses).toEqual(['unaffordable', 'unaffordable', 'unaffordable']);
    });
  });

  describe('when it cannot tell if a top-up is on its way', () => {
    it.each(['getBlock', 'getTransactionCount', 'getBalance', 'getFeesPerGas', 'estimateGas'] as const)(
      'sends nothing if %s fails, and does it once it works',
      async method => {
        l1.failing = method;
        funder.request(accounts);
        await funder.waitUntilIdle();
        expect(getBalances()).toEqual([0n, 0n, 0n]);
        expect(statuses).toEqual(['failed']);

        l1.failing = undefined;
        funder.request(accounts);
        await funder.waitUntilIdle();
        expect(getBalances()).toEqual([5000n, 5000n, 5000n]);
      },
    );

    it.each<[string, Partial<FakeFundingAccount>]>([
      ['it monitors one', { isMonitoring: true }],
      ['L1 has one that it does not know', { pendingCount: 1 }],
      ['it sent one with a later nonce', { highestSentNonce: 1 }],
      ['L1 has another one after its own', { highestSentNonce: 0, pendingCount: 2 }],
    ])('sends nothing if %s', async (_, state) => {
      Object.assign(l1, state);
      funder.request(accounts);
      await funder.waitUntilIdle();
      expect(getBalances()).toEqual([0n, 0n, 0n]);
      expect(statuses).toEqual([]);
    });
  });

  it('counts a transaction that reverts as failed, without its URLs in the log, and goes on', async () => {
    const warn = jest.spyOn(funder.getLogger(), 'warn');
    l1.sendError = new Error('no answer from https://user:secret@l1.example.org/key');
    funder.request([accounts[0]]);
    await funder.waitUntilIdle();
    l1.sendError = undefined;
    l1.reverts = true;
    funder.request([accounts[0]]);
    await funder.waitUntilIdle();
    l1.reverts = false;
    funder.request([accounts[0]]);
    await funder.waitUntilIdle();
    expect(statuses).toEqual(['failed', 'failed', 'success']);
    expect(l1.getBalance(accounts[0])).toBe(5000n);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret');
  });
});

/** Lets a test wait for what was asked for. */
class TestPublisherFunder extends PublisherFunder {
  public async waitUntilIdle(): Promise<void> {
    await this.funding;
  }

  public getLogger() {
    return this.log;
  }
}

type FailingMethod = 'getBlock' | 'getTransactionCount' | 'getBalance' | 'getFeesPerGas' | 'estimateGas';

/** The funding account on an L1 that mines each transaction as soon as it is sent. */
class FakeFundingAccount {
  public nonce = 0;
  public failing: FailingMethod | undefined;
  public sendError: Error | undefined;
  public reverts = false;
  public isMonitoring = false;
  public isSending = false;
  /** Set by a test, and otherwise the same as `nonce`. */
  public pendingCount: number | undefined;
  public highestSentNonce: number | undefined;
  private readonly address = EthAddress.random();
  private readonly balances = new Map<string, bigint>();
  private sendAllowed = promiseWithResolvers<void>();

  public readonly client = {
    getBlock: () => this.answer('getBlock', { number: 1n }),
    getTransactionCount: ({ blockTag }: { blockTag?: string }) =>
      this.answer('getTransactionCount', blockTag === 'pending' ? (this.pendingCount ?? this.nonce) : this.nonce),
    getBalance: ({ address }: { address: Hex }) => this.answer('getBalance', this.balances.get(address) ?? 0n),
  };

  constructor(balance: bigint) {
    this.setBalance(this.address, balance);
    this.sendAllowed.resolve();
  }

  public getBalance(account: EthAddress): bigint {
    return this.balances.get(account.toString()) ?? 0n;
  }

  public setBalance(account: EthAddress, balance: bigint): void {
    this.balances.set(account.toString(), balance);
  }

  public holdSend(): void {
    this.sendAllowed = promiseWithResolvers<void>();
  }

  public finishSend(): void {
    this.sendAllowed.resolve();
  }

  public getSenderAddress(): EthAddress {
    return this.address;
  }

  public getHighestSentNonce(): number | undefined {
    return this.highestSentNonce;
  }

  public getFeesPerGas() {
    return this.answer('getFeesPerGas', { maxFeePerGas: FEE, maxPriorityFeePerGas: 1n });
  }

  public estimateGas() {
    return this.answer('estimateGas', GAS);
  }

  public async sendAndMonitorTransaction(
    { data, value }: L1TxRequest,
    _config: L1TxConfig,
    _blobs: undefined,
    { nonce }: SendAndMonitorOpts,
  ) {
    this.isSending = true;
    await this.sendAllowed.promise;
    this.isSending = false;
    if (this.sendError) {
      throw this.sendError;
    }
    if (nonce !== this.nonce) {
      throw new Error('Wrong nonce');
    }
    this.highestSentNonce = nonce;
    this.nonce++;
    if (!this.reverts) {
      const { args } = decodeFunctionData({ abi: aggregate3ValueAbi, data: data! });
      for (const call of args[0]) {
        const account = EthAddress.fromString(call.target);
        this.setBalance(account, this.getBalance(account) + call.value);
      }
      this.setBalance(this.address, this.getBalance(this.address) - value!);
    }
    return { receipt: { transactionHash: '0x', status: this.reverts ? 'reverted' : 'success' } };
  }

  public restart(): void {}
  public interrupt(): void {}

  public loadStateAndResumeMonitoring(): Promise<void> {
    return Promise.resolve();
  }

  public waitMonitoringStopped(): Promise<void> {
    return Promise.resolve();
  }

  private answer<T>(method: FailingMethod, result: T): Promise<T> {
    return this.failing === method ? Promise.reject(new Error(`${method} failed`)) : Promise.resolve(result);
  }
}
