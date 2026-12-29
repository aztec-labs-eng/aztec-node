import { schemas as foundationSchemas } from '@aztec-labs/foundation/schemas';
import type { Hex } from 'viem';
import { z } from 'zod';

import { schemas, zodFor } from '../schemas/schemas.js';

/**
 * What the price of a relay request depends on, as a node read it from L1. It is the same for all relayers: it has no
 * margins or limits of an operator, and no protocol fee, since that one depends on the vault and the deadline.
 */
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
  /** What the L1 RPC of the node suggests to pay on top of the base fee, in wei per gas. */
  priorityFee: bigint;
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
    historicalBaseFee: schemas.BigInt.nullable(),
    ethPerFeeAsset: schemas.BigInt,
  }),
);
