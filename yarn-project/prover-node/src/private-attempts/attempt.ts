import { L1HashSchema } from '@aztec-labs/ethereum/l1-attempts';
import {
  type BlockNumber,
  BlockNumberSchema,
  type CheckpointNumber,
  CheckpointNumberSchema,
  type EpochNumber,
  EpochNumberSchema,
} from '@aztec-labs/foundation/branded-types';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type ZodFor, optional, schemas } from '@aztec-labs/foundation/schemas';
import type { Hex } from 'viem';
import { z } from 'zod';

import { DISCRETIONARY_FALLBACKS, type DiscretionaryFallback } from '../config.js';

/**
 * The only time that the prover offers a proof to a private endpoint for one obligation. It is written before the bundle
 * is, so it also says that the obligation had its attempt. Has no signed bytes.
 */
export type PrivateProofAttempt = {
  /** ID of its bundle. What became of the transaction is in the journal of bundles, if the bundle was ever written. */
  id: string;
  l1ChainId: number;
  rollup: EthAddress;
  /** What the proof is for. See {@link getObligation}. */
  obligation: string;
  epoch: EpochNumber;
  isDiscretionary: boolean;
  /** Whether the proof could only be in the block of the pending proposal that went in front of it. */
  hasProposal?: boolean;
  /** What to do with a discretionary proof after a miss, whatever the settings say later. Unset is as `hold`. */
  fallback?: DiscretionaryFallback;
  /** Fewest checkpoints that a discretionary proof has to add. The transaction fails with fewer. */
  minimumNew?: number;
  toCheckpoint: CheckpointNumber;
  /** Last L2 block of the proof. */
  endBlock: BlockNumber;
  sender: EthAddress;
  nonce: number;
  hash: Hex;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  targetBlockNumber: bigint;
  /** When the window to submit proofs of the epoch closes. */
  deadlineMs: number;
};

export const PrivateProofAttemptSchema: ZodFor<PrivateProofAttempt> = z.object({
  id: z.string().min(1),
  l1ChainId: z.number().int(),
  rollup: schemas.EthAddress,
  obligation: z.string().min(1),
  epoch: EpochNumberSchema,
  isDiscretionary: z.boolean(),
  hasProposal: optional(z.boolean()),
  fallback: optional(z.enum(DISCRETIONARY_FALLBACKS)),
  minimumNew: optional(z.number().int().positive()),
  toCheckpoint: CheckpointNumberSchema,
  endBlock: BlockNumberSchema,
  sender: schemas.EthAddress,
  nonce: z.number().int().nonnegative(),
  hash: L1HashSchema,
  maxFeePerGas: schemas.BigInt,
  maxPriorityFeePerGas: schemas.BigInt,
  targetBlockNumber: schemas.BigInt,
  deadlineMs: z.number(),
});

/**
 * Returns what a proof is for. All the mandatory proofs of an epoch are for the same, whatever their length, so that a new
 * session over it does not get another attempt. Nobody has to make a discretionary proof, so each one is on its own. It
 * gets one attempt behind a proposal, and another one once L1 has its last checkpoint.
 */
export function getObligation(proof: {
  epoch: EpochNumber;
  toCheckpoint: CheckpointNumber;
  endArchiveRoot: { toString(): string };
  isDiscretionary: boolean;
  hasProposal?: boolean;
}): string {
  const { epoch, toCheckpoint, endArchiveRoot, isDiscretionary, hasProposal } = proof;
  const suffix = hasProposal ? ':with-proposal' : '';
  return isDiscretionary ? `epoch:${epoch}:until:${toCheckpoint}:${endArchiveRoot}${suffix}` : `epoch:${epoch}`;
}

/** Durable storage for the attempts. It must never lose or skip one silently. */
export interface IPrivateProofAttemptStore {
  /** Writes an attempt. Resolves once it is on disk. */
  save(attempt: PrivateProofAttempt): Promise<void>;
  /** Returns all the attempts. Throws if any of them cannot be read. */
  load(): Promise<PrivateProofAttempt[]>;
  /** Deletes the attempts with the given IDs, all or none. */
  delete(ids: string[]): Promise<void>;
  /** Closes the store. */
  close(): Promise<void>;
}
