import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type ZodFor, optional, schemas } from '@aztec-labs/foundation/schemas';
import type { Hex } from 'viem';
import { z } from 'zod';

import { type L1AttemptOutcome, L1HashSchema, l1AttemptOutcomeFields } from '../l1_attempts/attempt.js';

/**
 * What is known about a transaction of a bundle at the last reconciled block:
 * - `pending`: nothing used its nonce. It can still be mined, in the target of the bundle or in any later block.
 * - `mined`: it used the nonce, whether or not it reverted.
 * - `replaced`: the nonce was used, and L1 has no receipt of this transaction, so another one used it. An RPC can lack
 *   a receipt for a while. It has the block of the other one, if that is in a bundle too, or the first block where this
 *   was seen. It is only irreversible once that block is final, and still becomes `mined` if the receipt shows up.
 *
 * The last two can be undone by an L1 reorg until they are irreversible.
 */
export type BundledTransactionState =
  | { type: 'pending' }
  | ({ type: 'mined'; irreversible: boolean } & L1AttemptOutcome)
  | { type: 'replaced'; irreversible: boolean; blockNumber: bigint; blockHash: Hex };

/** A signed transaction of a bundle. Has no signed bytes, since whoever reads them could send the transaction. */
export type BundledTransaction = {
  /**
   * The bundle is not valid without its proof, and can leave out any exit. The `check` goes last, from the account of the
   * proof and with the nonce after it. It fails if the exits do not pay for the proof, and cannot be left out either.
   */
  role: 'proof' | 'exit' | 'check';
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

/**
 * The blob transaction with the checkpoint proposal that a proof needs, which someone else signed and made public. The
 * node has no account, nonce or money in it, so nothing waits for it.
 */
export type BundledProposal = { hash: Hex; sender: EthAddress; nonce: number; blobVersionedHashes: Hex[] };

/**
 * A proof and the exits that need it, signed by different accounts to be mined together in one block. With a check, the
 * proof needs the exits too.
 */
export type L1Bundle = {
  id: string;
  l1ChainId: number;
  /** IDs of all the endpoints that may have it. Not their URLs, which can hold credentials. */
  endpointIds: string[];
  /** Only block that the endpoints are asked to include it in. */
  targetBlockNumber: bigint;
  /** Last block when the bundle was made. There can be others between it and the target. */
  parent: { number: bigint; hash: Hex };
  /** What goes before the proof, if L1 may not have it yet. */
  proposal?: BundledProposal;
  /** Those of the node, in the order in which they have to be mined, so the proof is first. */
  transactions: BundledTransaction[];
};

/** Returns whether the proof of a bundle depends on its exits, so that the last transaction checks them. */
export function isGuardedBundle({ transactions }: Pick<L1Bundle, 'transactions'>): boolean {
  return transactions.some(({ role }) => role === 'check');
}

/** Returns whether the nonces of all the transactions of a bundle were used for good, so none can be mined any more. */
export function isSettledBundle({ transactions }: L1Bundle): boolean {
  return transactions.every(({ state }) => state.type !== 'pending' && state.irreversible);
}

export const L1BundleSchema: ZodFor<L1Bundle> = z.object({
  id: z.string().min(1),
  l1ChainId: z.number().int(),
  endpointIds: z.array(z.string().min(1)).min(1),
  targetBlockNumber: schemas.BigInt,
  parent: z.object({ number: schemas.BigInt, hash: L1HashSchema }),
  proposal: optional(
    z.object({
      hash: L1HashSchema,
      sender: schemas.EthAddress,
      nonce: z.number().int().nonnegative(),
      blobVersionedHashes: z.array(L1HashSchema).min(1),
    }),
  ),
  transactions: z.array(
    z.object({
      role: z.enum(['proof', 'exit', 'check']),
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
