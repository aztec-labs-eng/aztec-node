import type { Logger } from '@aztec-labs/foundation/log';
import type { AztecNode } from '@aztec-labs/stdlib/interfaces/client';
import { parseAbi } from 'viem';

import { RELAY_VAULT_ABI } from '../abi.js';
import type { RelayDeployment } from '../commitments.js';
import type { RelayMarket } from '../offers.js';
import {
  type RelayPriorityFeeOptions,
  type RelayPriorityFeeSettings,
  resolveRelayPriorityFeeSettings,
} from '../priority_fee.js';
import {
  type L1View,
  MAX_NODE_DELAY_SECONDS,
  type RelayL1Client,
  type StatusL1Block,
  ask,
  readL1View,
} from './l1_view.js';
import { type PriorityFeeL1Client, estimateRelayPriorityFees } from './priority_fee.js';

const ROLLUP_PRICE_ABI = parseAbi(['function getEthPerFeeAsset() external view returns (uint256)']);

/** What reads the market from L1. A public client of viem has it. */
export type MarketL1Client = RelayL1Client & PriorityFeeL1Client;

/** What reads the market. */
export type MarketClients = {
  l1: MarketL1Client;
  /**
   * Knows the low base fee that relayers wait for. Without it, if it is of an older version, or if its priority fee
   * settings do not match, the prices are read directly from L1.
   */
  node?: Pick<AztecNode, 'getSuggestedRelayPrices'>;
};

/** Options for {@link readRelayMarket}. */
export type ReadRelayMarketOptions = {
  /** Overrides how execution priority fees are estimated from recent L1 fee history. */
  priorityFee?: RelayPriorityFeeOptions;
  /** Optional logger for warnings when L1 `eth_feeHistory` falls back to the RPC suggestion. */
  log?: Pick<Logger, 'warn'>;
};

/** Market prices with their L1 block, source and execution fee settings. */
export type RelayMarketSnapshot = RelayMarket & {
  /** Fee-history settings used to compute `priorityFee`. */
  priorityFeeSettings: RelayPriorityFeeSettings;
  /** The L1 block of the base fee and of the price of AZTEC. */
  l1Block: StatusL1Block;
  /** Without those of a node, there is no historical base fee. */
  source: 'node' | 'l1';
};

/**
 * Reads the prices that decide what relaying costs, from the node when recent and matching the requested priority fee
 * settings, or else directly from L1. The protocol fee always comes from the vault on L1.
 * @param deadline - Of the execution, since the protocol fee of its tip depends on it.
 */
export async function readRelayMarket(
  deployment: RelayDeployment,
  { l1, node }: MarketClients,
  deadline: bigint,
  options: ReadRelayMarketOptions = {},
): Promise<RelayMarketSnapshot> {
  const priorityFeeSettings = resolveRelayPriorityFeeSettings(options.priorityFee);
  const view = await readL1View(l1, deployment);
  const [, tipFeeBps] = await ask('l1-failed', () =>
    l1.readContract({
      address: view.vault,
      abi: RELAY_VAULT_ABI,
      functionName: 'getFeePolicy',
      args: [Number(deadline)],
      blockHash: view.block.hash,
    }),
  );
  const prices =
    (node && (await readNodePrices(node, view, priorityFeeSettings))) ??
    (await readL1Prices(l1, view, priorityFeeSettings, options.log));
  return { ...prices, tipFeeBps };
}

/** Returns undefined if the node does not have the method, fails, is behind L1, or used other priority fee settings. */
async function readNodePrices(
  node: NonNullable<MarketClients['node']>,
  { timestamp }: L1View,
  expectedSettings: RelayPriorityFeeSettings,
): Promise<Omit<RelayMarketSnapshot, 'tipFeeBps'> | undefined> {
  try {
    const {
      l1Block,
      baseFee,
      priorityFee,
      settlementPriorityFee,
      priorityFeeSettings,
      historicalBaseFee,
      ethPerFeeAsset,
    } = await node.getSuggestedRelayPrices();
    if (l1Block.timestamp + MAX_NODE_DELAY_SECONDS < timestamp) {
      return undefined;
    }
    if (
      typeof settlementPriorityFee !== 'bigint' ||
      !priorityFeeSettings ||
      priorityFeeSettings.percentile !== expectedSettings.percentile ||
      priorityFeeSettings.blockCount !== expectedSettings.blockCount
    ) {
      return undefined;
    }
    return {
      l1Block: { number: l1Block.number, hash: l1Block.hash },
      source: 'node',
      baseFee,
      priorityFee,
      settlementPriorityFee,
      priorityFeeSettings,
      historicalBaseFee: historicalBaseFee ?? undefined,
      ethPerFeeAsset,
    };
  } catch {
    return undefined;
  }
}

function readL1Prices(
  l1: MarketL1Client,
  { block, rollup }: L1View,
  priorityFeeSettings: RelayPriorityFeeSettings,
  log?: Pick<Logger, 'warn'>,
): Promise<Omit<RelayMarketSnapshot, 'tipFeeBps'>> {
  return ask('l1-failed', async () => {
    const { baseFeePerGas } = await l1.getBlock({ blockHash: block.hash });
    if (baseFeePerGas === null) {
      throw new Error('The L1 block has no base fee');
    }
    const [priorityFees, ethPerFeeAsset] = await Promise.all([
      estimateRelayPriorityFees(l1, { ...priorityFeeSettings, log }),
      l1.readContract({
        address: rollup,
        abi: ROLLUP_PRICE_ABI,
        functionName: 'getEthPerFeeAsset',
        blockHash: block.hash,
      }),
    ]);
    return {
      l1Block: block,
      source: 'l1',
      baseFee: baseFeePerGas,
      priorityFee: priorityFees.execution,
      settlementPriorityFee: priorityFees.settlement,
      priorityFeeSettings: priorityFees.settings,
      ethPerFeeAsset,
    };
  });
}
