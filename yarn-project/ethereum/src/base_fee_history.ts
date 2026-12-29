import { times } from '@aztec-labs/foundation/collection';
import type { Logger } from '@aztec-labs/foundation/log';
import type { DateProvider } from '@aztec-labs/foundation/timer';

import type { ViemPublicClient } from './types.js';
import { describeErrorWithoutUrls } from './utils.js';

/** Most blocks that L1 nodes return in an answer to `eth_feeHistory`. */
const BLOCKS_PER_REQUEST = 1024n;
/** With slots of 12 seconds, this many answers are about 24 hours. */
const MAX_REQUESTS = 7;
const LOW_PERCENTILE = 10;

/** How long a sample is good for. A new one is read earlier, with time for another try if that fails. */
const MAX_AGE_MS = 5 * 60_000;
const REFRESH_AGE_MS = 3 * 60_000;
/** How long to wait after a read that fails. */
const RETRY_MS = 60_000;

export type BaseFeeHistoryDeps = {
  client: Pick<ViemPublicClient, 'getBlockNumber' | 'getFeeHistory'>;
  dateProvider: DateProvider;
  log: Logger;
};

/**
 * Knows which base fees are low for L1, by those of the last 7,168 blocks, or of all of them if the chain is shorter.
 * Everyone who asks shares the same sample.
 */
export class BaseFeeHistory {
  private sample: { lowBaseFee: bigint; readAtMs: number } | undefined;
  private failure: { error: Error; failedAtMs: number } | undefined;
  private reading: Promise<void> | undefined;

  constructor(private readonly deps: BaseFeeHistoryDeps) {}

  /**
   * Returns the 10th percentile of the base fees, in wei. Waits for the L1 RPC if there is no sample.
   * @throws If the RPC does not have the history. It is not asked again until a minute later.
   */
  public async getLowBaseFee(): Promise<bigint> {
    if (this.peekLowBaseFee() === undefined) {
      await this.reading;
    }
    const lowBaseFee = this.getRecent();
    if (lowBaseFee === undefined) {
      throw this.failure?.error ?? new Error('There is no history of the L1 base fee');
    }
    return lowBaseFee;
  }

  /** Returns the same without waiting, or undefined if there is no sample yet. Starts to read a new one if it is time. */
  public peekLowBaseFee(): bigint | undefined {
    const now = this.deps.dateProvider.now();
    const isOld = !this.sample || now - this.sample.readAtMs >= REFRESH_AGE_MS;
    const hasToWait = this.failure && now - this.failure.failedAtMs < RETRY_MS;
    if (isOld && !hasToWait) {
      this.reading ??= this.refresh().finally(() => (this.reading = undefined));
    }
    return this.getRecent();
  }

  /** Returns the last sample, or undefined if there is none or it is too old. Never asks the RPC. */
  public getRecent(): bigint | undefined {
    const { sample } = this;
    return sample && this.deps.dateProvider.now() - sample.readAtMs < MAX_AGE_MS ? sample.lowBaseFee : undefined;
  }

  /** Never throws. */
  private async refresh(): Promise<void> {
    const { dateProvider, log } = this.deps;
    const readAtMs = dateProvider.now();
    try {
      this.sample = { lowBaseFee: getLow(await this.readBaseFees()), readAtMs };
      this.failure = undefined;
    } catch (error) {
      this.failure = {
        error: error instanceof Error ? error : new Error(String(error)),
        failedAtMs: dateProvider.now(),
      };
      log.verbose(`Could not read the history of the L1 base fee: ${describeErrorWithoutUrls(error)}`);
    }
  }

  /**
   * Reads ranges of blocks back from the last one, each of which ends right before the next one starts. An L1 reorg in the
   * meantime can only change the last range, which comes from a single answer.
   */
  private async readBaseFees(): Promise<bigint[]> {
    const last = await this.deps.client.getBlockNumber({ cacheTime: 0 });
    const ends = times(MAX_REQUESTS, i => last - BigInt(i) * BLOCKS_PER_REQUEST).filter(end => end >= 0n);
    return (await Promise.all(ends.map(end => this.readRange(end)))).flat();
  }

  private async readRange(end: bigint): Promise<bigint[]> {
    const count = end + 1n < BLOCKS_PER_REQUEST ? end + 1n : BLOCKS_PER_REQUEST;
    const { oldestBlock, baseFeePerGas } = await this.deps.client.getFeeHistory({
      blockCount: Number(count),
      blockNumber: end,
      rewardPercentiles: [],
    });
    // The answer also has the base fee of the block after the range.
    const found = Math.max(baseFeePerGas.length - 1, 0);
    if (BigInt(found) !== count) {
      throw new Error(`The L1 RPC has to answer eth_feeHistory with ${count} blocks, and it returned ${found}`);
    }
    if (oldestBlock !== end + 1n - count) {
      throw new Error('The L1 RPC answered eth_feeHistory with other blocks');
    }
    return baseFeePerGas.slice(0, -1);
  }
}

function getLow(baseFees: bigint[]): bigint {
  const sorted = [...baseFees].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return sorted[Math.floor((sorted.length * LOW_PERCENTILE) / 100)];
}
