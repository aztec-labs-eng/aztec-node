import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type ZodFor, optional, schemas } from '@aztec-labs/foundation/schemas';
import { type Hex, isHash } from 'viem';
import { z } from 'zod';

/** What the work of an attempt belongs to. Work keys are only compared within one deployment. */
export type L1AttemptDeployment = {
  rollupVersion: number;
  ledger: string;
  vault: EthAddress;
};

/** How an attempt is sent. The provider is a name for logs, and never a URL, since those can hold credentials. */
export type L1AttemptRoute =
  | { type: 'ordinary'; kind: 'initial' | 'speed-up' | 'cancellation' }
  | { type: 'private'; provider: string };

/**
 * Last block in which an attempt is meant to land. If it does not, its nonce can be used for another attempt. The
 * signature is still valid afterwards, so the attempt can land in a later block.
 */
export type L1AttemptTarget = {
  blockNumber: bigint;
  /** Hash of the block before the target. Unset if that block did not exist when the attempt was signed. */
  parentHash?: Hex;
};

/** One of the things that an attempt does. */
export type L1AttemptWork = {
  key: string;
  /** Opaque reference to what the work came from. */
  sourceRef?: string;
  /** Whether its owner gave up on the work, so that no new attempt can include it. */
  retired: boolean;
};

/**
 * What is known about an attempt at the last reconciled block:
 * - `live`: it can land, and its target has not passed. Also if its nonce was used by a transaction that is not known.
 * - `missed`: its target passed without any transaction using the nonce. It can still land.
 * - `mined`: it used the nonce, whether or not it reverted.
 * - `displaced`: another attempt used the nonce.
 *
 * The last two can be undone by an L1 reorg until they are irreversible.
 */
export type L1AttemptState =
  | { type: 'live' }
  | { type: 'missed'; targetBlockHash: Hex }
  | ({ type: 'mined'; irreversible: boolean } & L1AttemptOutcome)
  | { type: 'displaced'; irreversible: boolean; winner: Hex };

/** Result of an attempt that was mined. */
export type L1AttemptOutcome = {
  blockNumber: bigint;
  blockHash: Hex;
  status: 'success' | 'reverted';
  /** Wei paid in fees. Does not include the value of the transaction. */
  cost: bigint;
};

/**
 * A signed L1 transaction that may have been sent. Has no signed bytes, since whoever reads them could send the
 * transaction. Several attempts can have the same sender and nonce, each with its own work, and one of them at most can
 * be mined.
 */
export type L1Attempt = {
  /** Hash of the transaction, which identifies the attempt. */
  hash: Hex;
  /** Counts the times that this same transaction was offered, each with its own target. Starts at 1. */
  generation: number;
  l1ChainId: number;
  deployment: L1AttemptDeployment;
  route: L1AttemptRoute;
  target: L1AttemptTarget;
  /** What the transaction is for. */
  role: string;
  work: L1AttemptWork[];
  payee: EthAddress;
  sender: EthAddress;
  nonce: number;
  gasLimit: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  /** Most wei that the transaction can take from the sender, in fees and value. */
  maxSpend: bigint;
  state: L1AttemptState;
};

/** An attempt whose outcome can no longer change. */
export function isIrreversibleAttempt(attempt: L1Attempt): boolean {
  return 'irreversible' in attempt.state && attempt.state.irreversible;
}

// Checking the length also keeps signed bytes out of the journal if they are ever passed instead of the hash.
const hashSchema = z.custom<Hex>(value => typeof value === 'string' && isHash(value), 'Not a valid 32-byte hash');

const outcomeFields = {
  blockNumber: schemas.BigInt,
  blockHash: hashSchema,
  status: z.enum(['success', 'reverted']),
  cost: schemas.BigInt,
};

export const L1AttemptSchema: ZodFor<L1Attempt> = z.object({
  hash: hashSchema,
  generation: z.number().int().positive(),
  l1ChainId: z.number().int(),
  deployment: z.object({ rollupVersion: z.number().int(), ledger: z.string(), vault: schemas.EthAddress }),
  route: z.discriminatedUnion('type', [
    z.object({ type: z.literal('ordinary'), kind: z.enum(['initial', 'speed-up', 'cancellation']) }),
    z.object({ type: z.literal('private'), provider: z.string() }),
  ]),
  target: z.object({ blockNumber: schemas.BigInt, parentHash: optional(hashSchema) }),
  role: z.string(),
  work: z.array(z.object({ key: z.string(), sourceRef: optional(z.string()), retired: z.boolean() })),
  payee: schemas.EthAddress,
  sender: schemas.EthAddress,
  nonce: z.number().int().nonnegative(),
  gasLimit: schemas.BigInt,
  maxFeePerGas: schemas.BigInt,
  maxPriorityFeePerGas: schemas.BigInt,
  maxSpend: schemas.BigInt,
  state: z.discriminatedUnion('type', [
    z.object({ type: z.literal('live') }),
    z.object({ type: z.literal('missed'), targetBlockHash: hashSchema }),
    z.object({ type: z.literal('mined'), irreversible: z.boolean(), ...outcomeFields }),
    z.object({ type: z.literal('displaced'), irreversible: z.boolean(), winner: hashSchema }),
  ]),
});
