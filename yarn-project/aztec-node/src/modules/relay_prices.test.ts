import { inspect } from '@aztec-labs/foundation/inspect';
import { createLogger } from '@aztec-labs/foundation/log';
import { promiseWithResolvers } from '@aztec-labs/foundation/promise';
import { ManualDateProvider } from '@aztec-labs/foundation/timer';
import { jest } from '@jest/globals';
import { mock } from 'jest-mock-extended';
import { HttpRequestError } from 'viem';

import { RelayPricesProvider, type RelayPricesProviderDeps } from './relay_prices.js';

const GWEI = 10n ** 9n;
const SLOT_MS = 12_000;

function makeFeeHistory(rewards: bigint[]) {
  return {
    oldestBlock: 1n,
    baseFeePerGas: rewards.map(() => 5n * GWEI),
    gasUsedRatio: rewards.map(() => 0.5),
    reward: rewards.map(value => [value]),
  };
}

describe('RelayPricesProvider', () => {
  let dateProvider: ManualDateProvider;
  let block: { number: bigint; hash: `0x${string}`; timestamp: bigint; baseFeePerGas: bigint | null };
  /** The price of AZTEC on each block. */
  let rates: Record<string, bigint>;
  let blockReads: number;
  let getLowBaseFee: () => Promise<bigint>;
  /** Runs before each read of the block. */
  let onRead: () => Promise<void>;
  let client: ReturnType<typeof mock<RelayPricesProviderDeps['client']>>;
  let provider: RelayPricesProvider;

  const makeProvider = (priorityFee?: RelayPricesProviderDeps['priorityFee']) =>
    new RelayPricesProvider({
      client,
      rollup: { getEthPerFeeAsset: options => Promise.resolve(rates[options!.blockHash!]) },
      baseFees: { getLowBaseFee: () => getLowBaseFee() },
      priorityFee,
      minIntervalMs: SLOT_MS,
      dateProvider,
      log: createLogger('node:test:relay-prices'),
    });

  beforeEach(() => {
    dateProvider = new ManualDateProvider(1_000_000_500);
    block = { number: 7n, hash: '0x07', timestamp: 999_990n, baseFeePerGas: 5n * GWEI };
    rates = { '0x07': 10n ** 9n, '0x08': 2n * 10n ** 9n };
    blockReads = 0;
    getLowBaseFee = () => Promise.resolve(2n * GWEI);
    onRead = () => Promise.resolve();
    client = mock<RelayPricesProviderDeps['client']>();
    client.estimateMaxPriorityFeePerGas.mockResolvedValue(2n);
    client.getFeeHistory.mockResolvedValue(
      makeFeeHistory([1_000_000n, 2_000_000n, 2_500_000n, 2_500_000n, 3_000_000n, 4_000_000n, 5_000_000n, 6_000_000n]),
    );
    client.getBlock.mockImplementation((async () => {
      blockReads++;
      const found = block;
      await onRead();
      return found;
    }) as never);
    provider = makeProvider();
  });

  it('returns the execution and settlement priority fees, settings, and block of the last L1 block', async () => {
    await expect(provider.getPrices()).resolves.toEqual({
      l1Block: { number: 7n, hash: '0x07', timestamp: 999_990n },
      readAt: 1_000_000n,
      baseFee: 5n * GWEI,
      priorityFee: 2_750_000n,
      settlementPriorityFee: 2n,
      priorityFeeSettings: { percentile: 25, blockCount: 8 },
      historicalBaseFee: 2n * GWEI,
      ethPerFeeAsset: 10n ** 9n,
    });
  });

  it('includes zero rewards and supports custom priority fee settings', async () => {
    client.getFeeHistory.mockResolvedValue(makeFeeHistory([0n, 0n, 100n, 200n, 300n, 400n]));
    provider = makeProvider({ percentile: 50, blockCount: 6 });
    await expect(provider.getPrices()).resolves.toMatchObject({
      priorityFee: 150n,
      settlementPriorityFee: 2n,
      priorityFeeSettings: { percentile: 50, blockCount: 6 },
    });
  });

  it('falls back to the RPC priority fee if getFeeHistory fails or returns unusable data', async () => {
    client.estimateMaxPriorityFeePerGas.mockResolvedValue(GWEI);
    client.getFeeHistory.mockRejectedValue(new Error('unsupported'));
    await expect(provider.getPrices()).resolves.toMatchObject({
      priorityFee: GWEI,
      settlementPriorityFee: GWEI,
      priorityFeeSettings: { percentile: 25, blockCount: 8 },
      historicalBaseFee: 2n * GWEI,
    });

    dateProvider.advanceTimeMs(SLOT_MS);
    client.getFeeHistory.mockResolvedValue({ oldestBlock: 1n, baseFeePerGas: [5n * GWEI], gasUsedRatio: [0.5] });
    await expect(provider.getPrices()).resolves.toMatchObject({
      priorityFee: GWEI,
      settlementPriorityFee: GWEI,
    });
  });

  it('reads L1 once per slot, however many ask', async () => {
    const first = await Promise.all([provider.getPrices(), provider.getPrices()]);
    block = { ...block, number: 8n, hash: '0x08', baseFeePerGas: 6n * GWEI };
    dateProvider.advanceTimeMs(SLOT_MS - 1);
    const later = await provider.getPrices();
    expect([...first, later].map(({ l1Block }) => l1Block.number)).toEqual([7n, 7n, 7n]);
    expect(later.readAt).toBe(1_000_000n);
    expect(blockReads).toBe(1);

    dateProvider.advanceTimeMs(1);
    await expect(provider.getPrices()).resolves.toMatchObject({
      l1Block: { number: 8n },
      readAt: 1_000_012n,
      baseFee: 6n * GWEI,
      ethPerFeeAsset: 2n * 10n ** 9n,
    });
    expect(blockReads).toBe(2);
  });

  it('starts no other read while a slow one runs', async () => {
    const { promise, resolve } = promiseWithResolvers<void>();
    onRead = () => promise;
    const first = provider.getPrices();
    dateProvider.advanceTimeMs(3 * SLOT_MS);
    const second = provider.getPrices();
    resolve();
    await Promise.all([first, second]);
    expect(blockReads).toBe(1);
  });

  it('returns the rest if the history is not available', async () => {
    getLowBaseFee = () => Promise.reject(new Error('the method does not exist'));
    await expect(provider.getPrices()).resolves.toMatchObject({ baseFee: 5n * GWEI, historicalBaseFee: null });
  });

  it('returns the rest if the history takes long, and has it once it is there', async () => {
    jest.useFakeTimers();
    try {
      const { promise, resolve } = promiseWithResolvers<bigint>();
      getLowBaseFee = () => promise;
      const prices = provider.getPrices();
      await jest.advanceTimersByTimeAsync(SLOT_MS);
      await expect(prices).resolves.toMatchObject({ baseFee: 5n * GWEI, historicalBaseFee: null });
      resolve(3n * GWEI);
      await expect(provider.getPrices()).resolves.toMatchObject({ historicalBaseFee: 3n * GWEI });
    } finally {
      jest.useRealTimers();
    }
  });

  it('shares a failure too, without the URL of the RPC, and reads again in the next slot', async () => {
    const url = 'https://rpc.example/secret-key';
    onRead = () => Promise.reject(new HttpRequestError({ url, cause: new Error(`Could not reach ${url}`) }));
    for (let i = 0; i < 3; i++) {
      const error = await provider.getPrices().catch(err => err);
      expect(error).toBeInstanceOf(Error);
      expect(inspect(error)).not.toContain('secret-key');
    }
    expect(blockReads).toBe(1);

    onRead = () => Promise.resolve();
    dateProvider.advanceTimeMs(SLOT_MS);
    await expect(provider.getPrices()).resolves.toMatchObject({ baseFee: 5n * GWEI });
  });

  it('returns the last good prices while L1 fails, with their own time, until they are two minutes old', async () => {
    const good = await provider.getPrices();
    block = { ...block, number: 8n, hash: '0x08', baseFeePerGas: 6n * GWEI };
    onRead = () => Promise.reject(new Error('no answer'));
    dateProvider.advanceTimeMs(SLOT_MS);
    await expect(provider.getPrices()).resolves.toEqual(good);
    expect(blockReads).toBe(2);

    // The first read was half a second after `readAt`, which has no fractions.
    dateProvider.advanceTimeMs(120_000 - SLOT_MS - 500);
    await expect(provider.getPrices()).resolves.toEqual(good);
    dateProvider.advanceTimeMs(1);
    await expect(provider.getPrices()).rejects.toThrow('no answer');

    onRead = () => Promise.resolve();
    dateProvider.advanceTimeMs(SLOT_MS);
    await expect(provider.getPrices()).resolves.toMatchObject({ l1Block: { number: 8n }, baseFee: 6n * GWEI });
  });
});
