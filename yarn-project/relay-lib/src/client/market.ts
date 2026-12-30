import type { AztecNode } from '@aztec-labs/stdlib/interfaces/client';
import { type PublicClient, parseAbi } from 'viem';

import { RELAY_VAULT_ABI } from '../abi.js';
import type { RelayDeployment } from '../commitments.js';
import type { RelayMarket } from '../offers.js';
import {
  type L1View,
  MAX_NODE_DELAY_SECONDS,
  type RelayL1Client,
  type StatusL1Block,
  ask,
  readL1View,
} from './l1_view.js';

const ROLLUP_PRICE_ABI = parseAbi(['function getEthPerFeeAsset() external view returns (uint256)']);

/** What reads the market from L1. A public client of viem has it. */
export type MarketL1Client = RelayL1Client & Pick<PublicClient, 'estimateMaxPriorityFeePerGas'>;

/** What reads the market. */
export type MarketClients = {
  l1: MarketL1Client;
  /** Knows the low base fee that relayers wait for. Without it, or if it is of an older version, the prices are of L1. */
  node?: Pick<AztecNode, 'getSuggestedRelayPrices'>;
};

/** The prices without the fee of the protocol, and where they come from. */
type MarketPrices = Omit<RelayMarket, 'tipFeeBps'> & {
  /** The L1 block of the base fee and of the price of AZTEC. */
  l1Block: StatusL1Block;
  /** Without those of a node, there is no historical base fee. */
  source: 'node' | 'l1';
};

/**
 * Reads the prices that decide what relaying costs, from the node or, if it does not have recent ones, from the last L1
 * block. The protocol fee always comes from the vault on L1.
 * @param deadline - Of the execution, since the protocol fee of its tip depends on it.
 */
export async function readRelayMarket(
  deployment: RelayDeployment,
  { l1, node }: MarketClients,
  deadline: bigint,
): Promise<RelayMarket & MarketPrices> {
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
  const prices = (node && (await readNodePrices(node, view))) ?? (await readL1Prices(l1, view));
  return { ...prices, tipFeeBps };
}

/** Returns undefined if the node does not have the method, fails, or is behind L1. */
async function readNodePrices(
  node: NonNullable<MarketClients['node']>,
  { timestamp }: L1View,
): Promise<MarketPrices | undefined> {
  try {
    const { l1Block, baseFee, priorityFee, historicalBaseFee, ethPerFeeAsset } = await node.getSuggestedRelayPrices();
    if (l1Block.timestamp + MAX_NODE_DELAY_SECONDS < timestamp) {
      return undefined;
    }
    return {
      l1Block: { number: l1Block.number, hash: l1Block.hash },
      source: 'node',
      baseFee,
      priorityFee,
      historicalBaseFee: historicalBaseFee ?? undefined,
      ethPerFeeAsset,
    };
  } catch {
    return undefined;
  }
}

function readL1Prices(l1: MarketL1Client, { block, rollup }: L1View): Promise<MarketPrices> {
  return ask('l1-failed', async () => {
    const { baseFeePerGas } = await l1.getBlock({ blockHash: block.hash });
    if (baseFeePerGas === null) {
      throw new Error('The L1 block has no base fee');
    }
    const priorityFee = await l1.estimateMaxPriorityFeePerGas();
    const ethPerFeeAsset = await l1.readContract({
      address: rollup,
      abi: ROLLUP_PRICE_ABI,
      functionName: 'getEthPerFeeAsset',
      blockHash: block.hash,
    });
    return { l1Block: block, source: 'l1', baseFee: baseFeePerGas, priorityFee, ethPerFeeAsset };
  });
}
