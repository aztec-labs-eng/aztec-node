import { type PublicClient, parseAbi } from 'viem';

import { RELAY_VAULT_ABI } from '../abi.js';
import type { RelayDeployment } from '../commitments.js';
import type { RelayMarket } from '../offers.js';
import { type RelayL1Client, type StatusL1Block, ask, readL1View } from './l1_view.js';

const ROLLUP_PRICE_ABI = parseAbi(['function getEthPerFeeAsset() external view returns (uint256)']);

/** What reads the market from L1. A public client of viem has it. */
export type MarketL1Client = RelayL1Client & Pick<PublicClient, 'estimateMaxPriorityFeePerGas'>;

/**
 * Reads the prices that decide what relaying costs, from the last L1 block.
 * @param deadline - Of the execution, since the protocol fee of its tip depends on it.
 */
export async function readRelayMarket(
  deployment: RelayDeployment,
  l1: MarketL1Client,
  deadline: bigint,
): Promise<RelayMarket & { l1Block: StatusL1Block }> {
  const { block, vault, rollup } = await readL1View(l1, deployment);
  return await ask('l1-failed', async () => {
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
    const [, tipFeeBps] = await l1.readContract({
      address: vault,
      abi: RELAY_VAULT_ABI,
      functionName: 'getFeePolicy',
      args: [Number(deadline)],
      blockHash: block.hash,
    });
    return { l1Block: block, baseFee: baseFeePerGas, priorityFee, ethPerFeeAsset, tipFeeBps };
  });
}
