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

/**
 * One time that the prover offered a proof to private endpoints, for one L1 block. It is written before the bundle is.
 * Has no signed bytes.
 */
export type PrivateProofAttempt = {
  /** ID of its bundle. What became of the transaction is in the journal of bundles, if the bundle was ever written. */
  id: string;
  l1ChainId: number;
  rollup: EthAddress;
  /** What the proof is for. See {@link getObligation}. */
  obligation: string;
  /**
   * Which proof it is. See {@link getProofId}. Unset in those of earlier versions, which only offered each proof once.
   */
  proofId?: string;
  epoch: EpochNumber;
  isDiscretionary: boolean;
  /** Whether the proof could only be in the block of the pending proposal that went in front of it. */
  hasProposal?: boolean;
  /** Fewest checkpoints that a discretionary proof has to add. The transaction fails with fewer. */
  minimumNew?: number;
  /** Whether it does not pay without its exits, so that its bundle has a check of them at the end. */
  needsExits?: boolean;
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
  proofId: optional(z.string().min(1)),
  epoch: EpochNumberSchema,
  isDiscretionary: z.boolean(),
  hasProposal: optional(z.boolean()),
  minimumNew: optional(z.number().int().positive()),
  needsExits: optional(z.boolean()),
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
 * What has to be known of a mandatory proof apart from each of its attempts, also if it had none. Nothing here says
 * what became of it, which only L1 can.
 */
export type PrivateProofProgress = {
  /** Which proof it is. See {@link getProofId}. */
  proofId: string;
  l1ChainId: number;
  rollup: EthAddress;
  /**
   * First L1 block that it could be offered for, even if no endpoint got it. Only set for the proof of a full epoch.
   */
  firstBlockNumber?: bigint;
  /** Whether it was sent to the public pool. It is not offered in private after that. */
  isPublic?: boolean;
  /** Each nonce that an ordinary transaction of the proof used without proving anything, with its account. */
  spentNonces: string[];
  /** The nonce of the ordinary transaction that gave the proof to L1. */
  provenNonce?: string;
  /** When the window to submit proofs of the epoch closes. */
  deadlineMs: number;
};

export const PrivateProofProgressSchema: ZodFor<PrivateProofProgress> = z.object({
  proofId: z.string().min(1),
  l1ChainId: z.number().int(),
  rollup: schemas.EthAddress,
  firstBlockNumber: optional(schemas.BigInt),
  isPublic: optional(z.boolean()),
  spentNonces: z.array(z.string().min(1)),
  provenNonce: optional(z.string().min(1)),
  deadlineMs: z.number(),
});

/**
 * A proof that needed its exits, and of which L1 has something else than the whole bundle or nothing. That can cost the
 * whole proof, so no other one goes out until the operator clears it.
 */
export type GuardedProofSplit = {
  /** ID of the bundle. */
  id: string;
  l1ChainId: number;
  rollup: EthAddress;
  /** What L1 did with it. */
  problem: string;
  /** The transaction that shows it, and its block then. */
  hash: Hex;
  blockNumber: bigint;
  endpointIds: string[];
  /** Whether the operator said to go on. Kept while the bundle is, so that it does not count again. */
  isCleared?: boolean;
};

export const GuardedProofSplitSchema: ZodFor<GuardedProofSplit> = z.object({
  id: z.string().min(1),
  l1ChainId: z.number().int(),
  rollup: schemas.EthAddress,
  problem: z.string().min(1),
  hash: L1HashSchema,
  blockNumber: schemas.BigInt,
  endpointIds: z.array(z.string().min(1)),
  isCleared: optional(z.boolean()),
});

/**
 * Returns what a proof is for. All the mandatory proofs of an epoch are for the same, whatever their length, so that
 * they use the same nonce. Nobody has to make a discretionary proof, so each one is on its own, also behind a proposal.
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

/** Returns which proof the ordinary one of a full epoch is. */
export function getFullProofId(epoch: EpochNumber): string {
  return `epoch:${epoch}:full`;
}

/**
 * Returns which proof it is. The one of a full epoch is not the same as a partial one that was asked for, even with the
 * same checkpoints, since only the first one can go to the public pool in the end.
 */
export function getProofId(proof: {
  epoch: EpochNumber;
  kind: 'full' | 'partial';
  toCheckpoint: CheckpointNumber;
  endArchiveRoot: { toString(): string };
  isDiscretionary: boolean;
}): string {
  const { epoch, kind, toCheckpoint, isDiscretionary } = proof;
  if (isDiscretionary) {
    return getObligation(proof);
  }
  return kind === 'full' ? getFullProofId(epoch) : `epoch:${epoch}:partial:${toCheckpoint}`;
}

/**
 * Durable storage for the attempts, for the progress of mandatory proofs, and for the proofs without their exits. It must
 * never lose or skip one silently.
 */
export interface IPrivateProofAttemptStore {
  /** Writes an attempt. Resolves once it is on disk. */
  save(attempt: PrivateProofAttempt): Promise<void>;
  /** Returns all the attempts. Throws if any of them cannot be read. */
  load(): Promise<PrivateProofAttempt[]>;
  /** Deletes the attempts with the given IDs, all or none. */
  delete(ids: string[]): Promise<void>;
  /** Writes what is known of a mandatory proof, in place of what was before. Resolves once it is on disk. */
  saveProgress(progress: PrivateProofProgress): Promise<void>;
  /** Returns what is known of all the mandatory proofs. Throws if any of it cannot be read. */
  loadProgress(): Promise<PrivateProofProgress[]>;
  /** Deletes what is known of some mandatory proofs, all or none. */
  deleteProgress(progress: PrivateProofProgress[]): Promise<void>;
  /** Writes proofs that went without their exits, or what changed of them, all or none. Resolves once on disk. */
  saveSplits(splits: GuardedProofSplit[]): Promise<void>;
  /** Returns all of those proofs. Throws if any of them cannot be read. */
  loadSplits(): Promise<GuardedProofSplit[]>;
  /** Deletes those of the bundles with the given IDs, all or none. */
  deleteSplits(ids: string[]): Promise<void>;
  /** Closes the store. */
  close(): Promise<void>;
}
