import type { BaseFeeHistory } from '@aztec-labs/ethereum/base-fee-history';
import type { RollupContract } from '@aztec-labs/ethereum/contracts';
import type { ViemPublicClient } from '@aztec-labs/ethereum/types';
import { describeErrorWithoutUrls } from '@aztec-labs/ethereum/utils';
import type { Logger } from '@aztec-labs/foundation/log';
import { type DateProvider, withTimeout } from '@aztec-labs/foundation/timer';
import {
  type RelayPriorityFeeOptions,
  type RelayPriorityFeeSettings,
  resolveRelayPriorityFeeSettings,
} from '@aztec-labs/relay-lib';
import { estimateRelayPriorityFees } from '@aztec-labs/relay-lib/client';
import type { SuggestedRelayPrices } from '@aztec-labs/stdlib/interfaces/client';

/**
 * How long a caller waits for the history of the base fee, in milliseconds. The first read of it takes several requests
 * with a lot of data, and goes on for the next caller.
 */
const HISTORY_WAIT_MS = 3_000;

/** How old prices can be, by their `readAt`, to stand in for a read that failed, in milliseconds. */
const MAX_AGE_MS = 120_000;

export type RelayPricesProviderDeps = {
  client: Pick<ViemPublicClient, 'getBlock' | 'estimateMaxPriorityFeePerGas' | 'getFeeHistory'>;
  rollup: Pick<RollupContract, 'getEthPerFeeAsset'>;
  baseFees: Pick<BaseFeeHistory, 'getLowBaseFee'>;
  /** Fee-history settings for execution priority fee estimation. Defaults to `DEFAULT_RELAY_PRIORITY_FEE_SETTINGS`. */
  priorityFee?: RelayPriorityFeeOptions;
  /** How often to read L1 at most, in milliseconds. */
  minIntervalMs: number;
  dateProvider: DateProvider;
  log: Logger;
};

type CurrentPrices = Omit<SuggestedRelayPrices, 'historicalBaseFee'>;

/**
 * Tells anyone what the price of a relay request depends on. It only reads L1 when somebody asks, and all who ask in an
 * interval get the result of the same read, also if it failed. So the public cannot make the node ask its L1 RPC more.
 * If a read fails, they get the last good prices for as long as those are recent.
 */
export class RelayPricesProvider {
  private readonly priorityFeeSettings: RelayPriorityFeeSettings;
  private last: { startedAtMs: number; isRunning: boolean; prices: Promise<CurrentPrices> } | undefined;
  private lastGood: CurrentPrices | undefined;

  constructor(private readonly deps: RelayPricesProviderDeps) {
    this.priorityFeeSettings = resolveRelayPriorityFeeSettings(deps.priorityFee);
  }

  /**
   * If only the history is missing or takes long, the rest is still returned.
   * @throws If the L1 RPC does not answer and there are no recent prices.
   */
  public async getPrices(): Promise<SuggestedRelayPrices> {
    const [prices, historicalBaseFee] = await Promise.all([
      this.getCurrent().catch(err => this.getRecent() ?? Promise.reject(err)),
      withTimeout(this.deps.baseFees.getLowBaseFee(), HISTORY_WAIT_MS).catch(() => null),
    ]);
    return { ...prices, historicalBaseFee };
  }

  private getRecent(): CurrentPrices | undefined {
    const { lastGood } = this;
    const isRecent = lastGood && this.deps.dateProvider.now() - Number(lastGood.readAt) * 1000 <= MAX_AGE_MS;
    return isRecent ? lastGood : undefined;
  }

  private getCurrent(): Promise<CurrentPrices> {
    const now = this.deps.dateProvider.now();
    if (!this.last || (!this.last.isRunning && now - this.last.startedAtMs >= this.deps.minIntervalMs)) {
      const read = { startedAtMs: now, isRunning: true, prices: this.read(now) };
      const end = () => {
        read.isRunning = false;
      };
      read.prices.then(end, end);
      this.last = read;
    }
    return this.last.prices;
  }

  private async read(now: number): Promise<CurrentPrices> {
    const { client, rollup, log } = this.deps;
    try {
      const { number, hash, timestamp, baseFeePerGas } = await client.getBlock({ blockTag: 'latest' });
      if (baseFeePerGas === null) {
        throw new Error('The L1 block has no base fee');
      }
      const [priorityFees, ethPerFeeAsset] = await Promise.all([
        estimateRelayPriorityFees(client, { ...this.priorityFeeSettings, log }),
        rollup.getEthPerFeeAsset({ blockHash: hash }),
      ]);
      this.lastGood = {
        l1Block: { number, hash, timestamp },
        readAt: BigInt(Math.floor(now / 1000)),
        baseFee: baseFeePerGas,
        priorityFee: priorityFees.execution,
        settlementPriorityFee: priorityFees.settlement,
        priorityFeeSettings: priorityFees.settings,
        ethPerFeeAsset,
      };
      return this.lastGood;
    } catch (err) {
      const reason = describeErrorWithoutUrls(err);
      log.warn(`Could not read the prices of relay requests from L1: ${reason}`);
      // Goes to the caller, who must not see the URL of the RPC. Viem has it in its errors and in their causes.
      throw new Error(`The node could not read the prices from L1: ${reason}`);
    }
  }
}
