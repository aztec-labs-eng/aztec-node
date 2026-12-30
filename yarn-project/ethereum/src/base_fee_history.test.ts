import { times } from '@aztec-labs/foundation/collection';
import { createLogger } from '@aztec-labs/foundation/log';
import { promiseWithResolvers } from '@aztec-labs/foundation/promise';
import { ManualDateProvider } from '@aztec-labs/foundation/timer';
import type { FeeHistory } from 'viem';

import { BaseFeeHistory, type BaseFeeHistoryDeps } from './base_fee_history.js';

const DAY_BLOCKS = 7168;
const MINUTE_MS = 60_000;

describe('BaseFeeHistory', () => {
  /** The base fee of each block, from the first one. */
  let chain: bigint[];
  let requests: { blockCount: number; blockNumber: bigint }[];
  /** Changes what the RPC answers. */
  let answer: (history: FeeHistory) => FeeHistory | Promise<FeeHistory>;
  let dateProvider: ManualDateProvider;
  let history: BaseFeeHistory;

  beforeEach(() => {
    chain = [];
    requests = [];
    answer = result => result;
    dateProvider = new ManualDateProvider();
    dateProvider.setTime(1_000_000);
    const client: BaseFeeHistoryDeps['client'] = {
      getBlockNumber: () => Promise.resolve(BigInt(chain.length - 1)),
      getFeeHistory: ({ blockCount, blockNumber = BigInt(chain.length - 1) }) => {
        requests.push({ blockCount, blockNumber });
        const end = Number(blockNumber);
        const start = Math.max(0, end + 1 - blockCount);
        // The base fee of the next block goes last, and is never one that the others have.
        const baseFeePerGas = [...chain.slice(start, end + 1), chain[end + 1] ?? 0n];
        return Promise.resolve(answer({ oldestBlock: BigInt(start), baseFeePerGas, gasUsedRatio: [] }));
      },
    };
    history = new BaseFeeHistory({ client, dateProvider, log: createLogger('ethereum:test:base-fees') });
  });

  /** Counts each block of the last day exactly once: a repeated or missing one moves the percentile. */
  it.each([
    ['one block', 1],
    ['a few blocks', 25],
    ['a full range', 1024],
    ['a range and a block', 1025],
    ['a day without a block', DAY_BLOCKS - 1],
    ['a day', DAY_BLOCKS],
  ])('uses all the blocks of a chain with %s', async (_, length) => {
    chain = times(length, i => BigInt(1 + ((i * 7919) % length)));
    await expect(history.getLowBaseFee()).resolves.toBe(BigInt(1 + Math.floor(length / 10)));
  });

  it('only uses the last day of a longer chain', async () => {
    chain = [...times(5000, () => 1n), ...times(DAY_BLOCKS, i => BigInt(1000 + ((i * 7919) % DAY_BLOCKS)))];
    await expect(history.getLowBaseFee()).resolves.toBe(1000n + 716n);
    expect(requests.every(({ blockCount }) => blockCount <= 1024)).toBe(true);
    const blocks = requests.flatMap(({ blockCount, blockNumber }) => times(blockCount, i => Number(blockNumber) - i));
    expect(blocks.sort((a, b) => a - b)).toEqual(times(DAY_BLOCKS, i => 5000 + i));
  });

  it('shares a sample for five minutes, also while it is read', async () => {
    chain = [5n];
    const results = await Promise.all([history.getLowBaseFee(), history.getLowBaseFee()]);
    expect(results).toEqual([5n, 5n]);
    chain = [9n];
    dateProvider.advanceTimeMs(2 * MINUTE_MS);
    await expect(history.getLowBaseFee()).resolves.toBe(5n);
    expect(history.peekLowBaseFee()).toBe(5n);
    expect(requests).toHaveLength(1);
    dateProvider.advanceTimeMs(3 * MINUTE_MS);
    await expect(history.getLowBaseFee()).resolves.toBe(9n);
    expect(requests).toHaveLength(2);
  });

  it('answers at once if asked not to wait, and reads the next sample before the last one expires', async () => {
    chain = [5n];
    expect(history.peekLowBaseFee()).toBeUndefined();
    await history.getLowBaseFee();
    chain = [9n];
    const { promise, resolve } = promiseWithResolvers<void>();
    answer = async result => {
      await promise;
      return result;
    };
    dateProvider.advanceTimeMs(4.5 * MINUTE_MS);
    expect(history.peekLowBaseFee()).toBe(5n);
    await expect(history.getLowBaseFee()).resolves.toBe(5n);
    dateProvider.advanceTimeMs(MINUTE_MS);
    expect(history.peekLowBaseFee()).toBeUndefined();
    const next = history.getLowBaseFee();
    resolve();
    await expect(next).resolves.toBe(9n);
  });

  it.each([
    ['fails', () => Promise.reject(new Error('the method does not exist'))],
    ['has fewer blocks per answer', shorten],
    ['leaves out the oldest block', (h: FeeHistory) => ({ ...h, baseFeePerGas: h.baseFeePerGas.slice(1) })],
    ['is for other blocks', (h: FeeHistory) => ({ ...h, oldestBlock: h.oldestBlock + 1n })],
    ['is empty', (h: FeeHistory) => ({ ...h, baseFeePerGas: [] })],
  ])('has no sample if an answer %s, and tries again a minute later', async (_, change) => {
    chain = times(1500, () => 5n);
    answer = change;
    await expect(history.getLowBaseFee()).rejects.toThrow();
    const count = requests.length;
    for (let i = 0; i < 5; i++) {
      dateProvider.advanceTimeMs(10_000);
      await expect(history.getLowBaseFee()).rejects.toThrow();
      expect(history.peekLowBaseFee()).toBeUndefined();
    }
    expect(requests).toHaveLength(count);
    answer = result => result;
    dateProvider.advanceTimeMs(10_000);
    await expect(history.getLowBaseFee()).resolves.toBe(5n);
  });

  it('always has a sample if a single read fails', async () => {
    chain = [5n];
    await history.getLowBaseFee();
    chain = [9n];
    answer = () => {
      answer = result => result;
      return Promise.reject(new Error('down'));
    };
    // Asks once per L1 block, as the relayer does.
    for (let i = 0; i < 40; i++) {
      dateProvider.advanceTimeMs(12_000);
      expect(history.peekLowBaseFee()).toBeDefined();
      await new Promise(resolve => setImmediate(resolve));
    }
    expect(history.peekLowBaseFee()).toBe(9n);
  });

  it('keeps a sample that is still good if the next one fails, but not for longer', async () => {
    chain = [5n];
    await history.getLowBaseFee();
    answer = () => Promise.reject(new Error('down'));
    dateProvider.advanceTimeMs(4.5 * MINUTE_MS);
    await expect(history.getLowBaseFee()).resolves.toBe(5n);
    dateProvider.advanceTimeMs(MINUTE_MS);
    await expect(history.getLowBaseFee()).rejects.toThrow('down');
  });
});

/** What an RPC with a limit of 100 blocks answers. */
function shorten({ oldestBlock, baseFeePerGas, gasUsedRatio }: FeeHistory): FeeHistory {
  const removed = Math.max(0, baseFeePerGas.length - 101);
  return { oldestBlock: oldestBlock + BigInt(removed), baseFeePerGas: baseFeePerGas.slice(removed), gasUsedRatio };
}
