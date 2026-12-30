import { schemas as foundationSchemas } from '@aztec-labs/foundation/schemas';
import type { Hex } from 'viem';
import { z } from 'zod';

import { schemas, zodFor } from '../schemas/schemas.js';

/** L1 prices and the execution fee settings behind a node's relay quote. */
export type SuggestedRelayPrices = {
  /** The L1 block that `baseFee` and `ethPerFeeAsset` are of. Its timestamp is in Unix seconds. */
  l1Block: { number: bigint; hash: Hex; timestamp: bigint };
  /**
   * When the node read that block, by its own clock, in Unix seconds. It is up to an L1 slot ago, or up to 120 seconds if
   * the node cannot read L1 since then.
   */
  readAt: bigint;
  /** Base fee of the block, in wei per gas. */
  baseFee: bigint;
  /**
   * Suggested priority fee for relay executions, in wei per gas: the higher of the L1 RPC suggestion and the median of
   * recent block rewards at `priorityFeeSettings.percentile` over `priorityFeeSettings.blockCount` blocks.
   */
  priorityFee: bigint;
  /** Raw priority fee that the L1 RPC suggests for settlements and collections, in wei per gas. */
  settlementPriorityFee: bigint;
  /** Fee history parameters used to compute `priorityFee`. */
  priorityFeeSettings: { percentile: number; blockCount: number };
  /**
   * The 10th percentile of the base fees of the last 7,168 L1 blocks, or of all of them if the chain is shorter, in wei per
   * gas. Relayers wait for a base fee like this one to settle. It can be five minutes older than the rest. Null if the node
   * cannot tell now, such as when its L1 RPC has no history or did not send it yet.
   */
  historicalBaseFee: bigint | null;
  /** Price of AZTEC in ETH, with 12 decimals, as the rollup has it: 1e12 is one ETH per AZTEC. */
  ethPerFeeAsset: bigint;
};

export const SuggestedRelayPricesSchema = zodFor<SuggestedRelayPrices>()(
  z.object({
    l1Block: z.object({ number: schemas.BigInt, hash: foundationSchemas.HexStringWith0x, timestamp: schemas.BigInt }),
    readAt: schemas.BigInt,
    baseFee: schemas.BigInt,
    priorityFee: schemas.BigInt,
    settlementPriorityFee: schemas.BigInt,
    priorityFeeSettings: z.object({ percentile: z.number(), blockCount: z.number().int() }),
    historicalBaseFee: schemas.BigInt.nullable(),
    ethPerFeeAsset: schemas.BigInt,
  }),
);
