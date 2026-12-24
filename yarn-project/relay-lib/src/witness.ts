import { bufferToHex } from '@aztec-labs/foundation/string';
import type { L2ToL1MembershipWitness } from '@aztec-labs/stdlib/messaging';
import { Buffer } from 'buffer';
import { type Hex, hexToBytes, size } from 'viem';

import { RelayCodecError } from './errors.js';
import { uintToBuffer } from './integers.js';

/** Bounds of the witnesses that the v1 executor accepts. */
export const MIN_WITNESS_PATH_LENGTH = 5;
export const MAX_WITNESS_PATH_LENGTH = 28;
export const MAX_WITNESS_CHECKPOINTS = 32;

const HEADER_LENGTH = 14;
const SIBLING_LENGTH = 32;

/** Membership proof of an L2-to-L1 message, as the L1 contracts take it. */
export type OutboxWitness = {
  epoch: bigint;
  /** Number of checkpoints covered by the epoch root that the proof is against. */
  numCheckpointsInEpoch: bigint;
  leafIndex: bigint;
  /** Sibling hashes from the leaf to the root. */
  path: readonly Hex[];
};

/** Converts a membership witness from the node to the one that the L1 contracts take. */
export function toOutboxWitness(witness: L2ToL1MembershipWitness): OutboxWitness {
  return {
    epoch: BigInt(witness.epochNumber),
    numCheckpointsInEpoch: BigInt(witness.numCheckpointsInEpoch),
    leafIndex: witness.leafIndex,
    path: witness.siblingPath.toBufferArray().map(bufferToHex),
  };
}

/** Packs a witness for the executor: epoch (4 bytes), checkpoints (1), leaf index (8), path length (1) and path. */
export function packWitness(witness: OutboxWitness): Buffer {
  assertWitnessBounds(witness.numCheckpointsInEpoch, witness.leafIndex, witness.path.length);
  return Buffer.concat([
    uintToBuffer(witness.epoch, 4, 'epoch'),
    uintToBuffer(witness.numCheckpointsInEpoch, 1, 'numCheckpointsInEpoch'),
    uintToBuffer(witness.leafIndex, 8, 'leafIndex'),
    uintToBuffer(witness.path.length, 1, 'pathLength'),
    ...witness.path.map(sibling => {
      if (size(sibling) !== SIBLING_LENGTH) {
        throw new RelayCodecError('value_out_of_range', `Sibling is not 32 bytes: ${sibling}`);
      }
      return hexToBytes(sibling);
    }),
  ]);
}

/** Packs witnesses one after the other. The executor knows how many to expect from the descriptor. */
export function packWitnesses(witnesses: readonly OutboxWitness[]): Buffer {
  return Buffer.concat(witnesses.map(packWitness));
}

/** Unpacks exactly `count` witnesses, rejecting truncated ones and any bytes that follow them. */
export function unpackWitnesses(packed: Buffer, count: number): OutboxWitness[] {
  const witnesses: OutboxWitness[] = [];
  let offset = 0;
  while (witnesses.length < count) {
    if (packed.length - offset < HEADER_LENGTH) {
      throw new RelayCodecError('truncated_witness', `Witness ${witnesses.length} has a truncated header`);
    }
    const epoch = BigInt(packed.readUInt32BE(offset));
    const numCheckpointsInEpoch = BigInt(packed.readUInt8(offset + 4));
    const leafIndex = packed.readBigUInt64BE(offset + 5);
    const pathLength = packed.readUInt8(offset + 13);
    assertWitnessBounds(numCheckpointsInEpoch, leafIndex, pathLength);
    offset += HEADER_LENGTH;

    if (packed.length - offset < pathLength * SIBLING_LENGTH) {
      throw new RelayCodecError('truncated_witness', `Witness ${witnesses.length} has a truncated path`);
    }
    const path: Hex[] = [];
    while (path.length < pathLength) {
      path.push(bufferToHex(packed.subarray(offset, offset + SIBLING_LENGTH)));
      offset += SIBLING_LENGTH;
    }
    witnesses.push({ epoch, numCheckpointsInEpoch, leafIndex, path });
  }
  if (offset !== packed.length) {
    throw new RelayCodecError(
      'trailing_witness_bytes',
      `Found ${packed.length - offset} bytes after ${count} witnesses`,
    );
  }
  return witnesses;
}

function assertWitnessBounds(numCheckpointsInEpoch: bigint, leafIndex: bigint, pathLength: number): void {
  if (numCheckpointsInEpoch < 1n || numCheckpointsInEpoch > BigInt(MAX_WITNESS_CHECKPOINTS)) {
    throw new RelayCodecError('invalid_checkpoint_count', `Invalid number of checkpoints ${numCheckpointsInEpoch}`);
  }
  if (pathLength < MIN_WITNESS_PATH_LENGTH || pathLength > MAX_WITNESS_PATH_LENGTH) {
    throw new RelayCodecError('invalid_path_length', `Invalid path length ${pathLength}`);
  }
  if (leafIndex < 0n || leafIndex >> BigInt(pathLength) !== 0n) {
    throw new RelayCodecError('invalid_leaf_index', `Leaf index ${leafIndex} exceeds a path of ${pathLength}`);
  }
}
