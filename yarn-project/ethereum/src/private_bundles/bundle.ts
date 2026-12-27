import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type ZodFor, schemas } from '@aztec-labs/foundation/schemas';
import type { Hex } from 'viem';
import { z } from 'zod';

import { type L1AttemptOutcome, L1HashSchema, l1AttemptOutcomeFields } from '../l1_attempts/attempt.js';

/**
 * What is known about a transaction of a bundle at the last reconciled block:
 * - `pending`: nothing used its nonce. It can still be mined, in the target of the bundle or in any later block.
 * - `mined`: it used the nonce, whether or not it reverted.
 * - `replaced`: the nonce was used, and L1 has no receipt of this transaction, so another one used it. An RPC can lack a
 *   receipt for a while, so it has the first block where this was seen, and is only irreversible once that block is final.
 *   It still becomes `mined` if the receipt shows up.
 *
 * The last two can be undone by an L1 reorg until they are irreversible.
 */
export type BundledTransactionState =
  | { type: 'pending' }
  | ({ type: 'mined'; irreversible: boolean } & L1AttemptOutcome)
  | { type: 'replaced'; irreversible: boolean; blockNumber: bigint; blockHash: Hex };

/** A signed transaction of a bundle. Has no signed bytes, since whoever reads them could send the transaction. */
export type BundledTransaction = {
  /** The bundle is not valid without its proof, and can leave out any exit. */
  role: 'proof' | 'exit';
  hash: Hex;
  sender: EthAddress;
  nonce: number;
  gasLimit: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  /** Most wei that the transaction can take from the sender, in fees and value. */
  maxSpend: bigint;
  state: BundledTransactionState;
};

/** A proof and the exits that need it, signed by different accounts to be mined together in one block. */
export type L1Bundle = {
  id: string;
  l1ChainId: number;
  /** Name of the endpoint for logs. Not its URL, which can hold credentials. */
  provider: string;
  /** Only block that the endpoint is asked to include it in. */
  targetBlockNumber: bigint;
  /** In the order in which they have to be mined, so the proof is first. */
  transactions: BundledTransaction[];
};

/** Returns whether the nonces of all the transactions of a bundle were used for good, so none can be mined any more. */
export function isSettledBundle({ transactions }: L1Bundle): boolean {
  return transactions.every(({ state }) => state.type !== 'pending' && state.irreversible);
}

export const L1BundleSchema: ZodFor<L1Bundle> = z.object({
  id: z.string().min(1),
  l1ChainId: z.number().int(),
  provider: z.string(),
  targetBlockNumber: schemas.BigInt,
  transactions: z.array(
    z.object({
      role: z.enum(['proof', 'exit']),
      hash: L1HashSchema,
      sender: schemas.EthAddress,
      nonce: z.number().int().nonnegative(),
      gasLimit: schemas.BigInt,
      maxFeePerGas: schemas.BigInt,
      maxPriorityFeePerGas: schemas.BigInt,
      maxSpend: schemas.BigInt,
      state: z.discriminatedUnion('type', [
        z.object({ type: z.literal('pending') }),
        z.object({ type: z.literal('mined'), irreversible: z.boolean(), ...l1AttemptOutcomeFields }),
        z.object({
          type: z.literal('replaced'),
          irreversible: z.boolean(),
          blockNumber: l1AttemptOutcomeFields.blockNumber,
          blockHash: l1AttemptOutcomeFields.blockHash,
        }),
      ]),
    }),
  ),
});
