import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type ZodFor, optional, schemas } from '@aztec-labs/foundation/schemas';
import { type Hex, type TransactionReceipt, isHash } from 'viem';
import { z } from 'zod';

/** What the work of an attempt belongs to. Work keys are only compared within one deployment. */
export type L1AttemptDeployment = {
  rollupVersion: number;
  ledger: string;
  vault: EthAddress;
};

/** How an attempt is sent. A private one has the IDs of all the endpoints that may get it, and never their URLs. */
export type L1AttemptRoute =
  | { type: 'ordinary'; kind: 'initial' | 'speed-up' | 'cancellation' }
  | { type: 'private'; endpointIds: string[] };

/**
 * Last block in which an attempt is meant to land. If it does not, its nonce can be used for another attempt. The
 * signature is still valid afterwards, so the attempt can land in a later block.
 */
export type L1AttemptTarget = {
  blockNumber: bigint;
  /** Hash of the block before the target. Unset if that block did not exist when the target was chosen. */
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
  | {
      type: 'missed';
      targetBlockHash: Hex;
      /** Set once the target block is final, so that its hash is not read again. The attempt can still land. */
      isTargetFinal?: boolean;
    }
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
  /** IDs of the bundles that it was signed or offered for, oldest first. An `L1BundleJournal` has the bundles. */
  bundleIds?: string[];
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

/** Returns the outcome that a receipt describes. */
export function toL1AttemptOutcome(receipt: TransactionReceipt): L1AttemptOutcome {
  const { blockNumber, blockHash, status, gasUsed, effectiveGasPrice, blobGasUsed = 0n, blobGasPrice = 0n } = receipt;
  return { blockNumber, blockHash, status, cost: gasUsed * effectiveGasPrice + blobGasUsed * blobGasPrice };
}

/** Accepts only 32-byte hashes, which also keeps signed bytes out of a journal if they are passed instead of the hash. */
export const L1HashSchema = z.custom<Hex>(
  value => typeof value === 'string' && isHash(value),
  'Not a valid 32-byte hash',
);

/** Fields of an {@link L1AttemptOutcome}. */
export const l1AttemptOutcomeFields = {
  blockNumber: schemas.BigInt,
  blockHash: L1HashSchema,
  status: z.enum(['success', 'reverted']),
  cost: schemas.BigInt,
};

export const L1AttemptSchema: ZodFor<L1Attempt> = z.object({
  hash: L1HashSchema,
  generation: z.number().int().positive(),
  l1ChainId: z.number().int(),
  deployment: z.object({ rollupVersion: z.number().int(), ledger: z.string(), vault: schemas.EthAddress }),
  route: z.discriminatedUnion('type', [
    z.object({ type: z.literal('ordinary'), kind: z.enum(['initial', 'speed-up', 'cancellation']) }),
    z.object({ type: z.literal('private'), endpointIds: z.array(z.string().min(1)).min(1) }),
  ]),
  target: z.object({ blockNumber: schemas.BigInt, parentHash: optional(L1HashSchema) }),
  bundleIds: optional(z.array(z.string())),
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
    z.object({ type: z.literal('missed'), targetBlockHash: L1HashSchema, isTargetFinal: z.boolean().optional() }),
    z.object({ type: z.literal('mined'), irreversible: z.boolean(), ...l1AttemptOutcomeFields }),
    z.object({ type: z.literal('displaced'), irreversible: z.boolean(), winner: L1HashSchema }),
  ]),
});
