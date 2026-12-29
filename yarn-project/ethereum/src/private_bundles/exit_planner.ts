import type { CheckpointNumber, EpochNumber } from '@aztec-labs/foundation/branded-types';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { Hex } from 'viem';

import type { SignedBundleTransaction } from './l1_bundle_journal.js';

/** The transaction with an epoch proof that is about to be offered in a bundle, exactly as it will be signed. */
export type PlannedProof = {
  epoch: EpochNumber;
  fromCheckpoint: CheckpointNumber;
  toCheckpoint: CheckpointNumber;
  /** Root of the archive after the last checkpoint. */
  endArchiveRoot: Fr;
  sender: EthAddress;
  to: Hex;
  data: Hex;
  gasLimit: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
};

/** The L1 block that a bundle is for, which is the one after its parent and does not exist yet. */
export type BundleTarget = {
  number: bigint;
  /** Earliest time that it can have, in seconds. Several slots after its parent if those in between had no block. */
  timestamp: bigint;
  /** The last L1 block. Everything about the bundle is worked out from its state. */
  parent: { number: bigint; hash: Hex };
};

/** The transaction with a checkpoint proposal that goes in front of a proof, without its blobs. Others signed it. */
export type PlannedProposal = {
  sender: EthAddress;
  to: Hex;
  data: Hex;
  gasLimit: bigint;
  blobVersionedHashes: Hex[];
  /** What it changes the price of the fee asset by, in hundredths of a percent. */
  feeAssetPriceModifier: bigint;
};

/** The bundle that a proof is about to go in. */
export type PlannedBundle = {
  id: string;
  /** The endpoints that will get it. */
  endpointIds: string[];
  target: BundleTarget;
  /** What goes before the proof, if L1 does not have the last checkpoint of the proof yet. */
  proposal?: PlannedProposal;
};

/**
 * Most calldata that the exits of a bundle can have together. It leaves room for the proof in the largest request that
 * goes to an endpoint, where each byte takes two.
 */
export const MAX_EXIT_DATA_BYTES = 256 * 1024;

/** Prepares the exits that go right after a proof. It never sends anything, and nothing waits for it for long. */
export interface ExitPlanner {
  /**
   * Returns exits that work right after the proof, signed and recorded for the bundle, or none if there is none ready.
   * They pay for their own costs. Whoever calls this may still not send them, and does not say so.
   * @param signal - Aborted when nobody waits any longer. The answer then has the exits that are signed by that time, and
   *   comes at once. Nothing must be signed after that.
   */
  planExits(proof: PlannedProof, bundle: PlannedBundle, signal: AbortSignal): Promise<SignedBundleTransaction[]>;
}
