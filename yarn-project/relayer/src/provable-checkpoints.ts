import { CheckpointNumber, type EpochNumber } from '@aztec-labs/foundation/branded-types';
import type { CheckpointData } from '@aztec-labs/stdlib/checkpoint';
import { type L1RollupConstants, getEpochAtSlot } from '@aztec-labs/stdlib/epoch-helpers';
import type { CheckpointHeader } from '@aztec-labs/stdlib/rollup';

import type { CanonicalL1State } from './l1-state.js';

/** A checkpoint of the node that a proof can cover. */
export type ProvableCheckpoint = Pick<
  CheckpointData,
  'checkpointNumber' | 'archive' | 'checkpointOutHash' | 'startBlock' | 'blockCount'
> & { header: Pick<CheckpointHeader, 'epochOutHash' | 'slotNumber' | 'lastArchiveRoot'> };

/** The part of the L2 chain of the node that has the checkpoints. */
export type CheckpointSource = {
  /** Returns the number of the last checkpoint that is on L1. */
  getCheckpointNumber(): Promise<CheckpointNumber>;
  getCheckpointsData(query: { epoch: EpochNumber }): Promise<ProvableCheckpoint[]>;
  getProposedCheckpointData(query: { number: CheckpointNumber }): Promise<ProvableCheckpoint | undefined>;
  getL1Constants(): Promise<Pick<L1RollupConstants, 'epochDuration'>>;
};

/**
 * The checkpoints that a proof can cover, which are those on L1. If the prover can offer a proof in the same block as the
 * proposal of its last checkpoint, also the next one that L1 will have.
 */
export class ProvableCheckpoints {
  constructor(
    private readonly source: CheckpointSource,
    private readonly includesNext: boolean,
  ) {}

  /** Returns the checkpoint that only waits for its proposal to be on L1, or undefined if there is none to prove. */
  public async getNext(): Promise<ProvableCheckpoint | undefined> {
    if (!this.includesNext) {
      return undefined;
    }
    const last = await this.source.getCheckpointNumber();
    return await this.source.getProposedCheckpointData({ number: CheckpointNumber(last + 1) });
  }

  /** Returns the checkpoints of an epoch, in order. */
  public async getCheckpointsData({ epoch }: { epoch: EpochNumber }): Promise<ProvableCheckpoint[]> {
    // Before the others, so that it is not missing if it gets to L1 in between.
    const next = await this.getNext();
    const checkpoints = await this.source.getCheckpointsData({ epoch });
    const isMissing =
      next &&
      (await this.getEpochOf(next)) === epoch &&
      !checkpoints.some(({ checkpointNumber }) => checkpointNumber === next.checkpointNumber);
    return isMissing ? [...checkpoints, next] : checkpoints;
  }

  /** Returns the epoch of a checkpoint, or undefined if a proof cannot end there. */
  public async getEpoch(
    checkpoint: CheckpointNumber,
    state: Pick<CanonicalL1State, 'getArchiveRoot' | 'getEpoch'>,
  ): Promise<EpochNumber | undefined> {
    if (!(await state.getArchiveRoot(checkpoint)).isZero()) {
      return await state.getEpoch(checkpoint);
    }
    const next = await this.getNext();
    return next?.checkpointNumber === checkpoint ? await this.getEpochOf(next) : undefined;
  }

  /** Returns whether L1 has a checkpoint of the node, or can have it as its next one. */
  public async isProvable(
    { checkpointNumber, archive, header }: Pick<ProvableCheckpoint, 'checkpointNumber' | 'archive' | 'header'>,
    state: Pick<CanonicalL1State, 'getArchiveRoot'>,
  ): Promise<boolean> {
    const root = await state.getArchiveRoot(checkpointNumber);
    if (!root.isZero() || !this.includesNext) {
      return root.equals(archive.root);
    }
    return header.lastArchiveRoot.equals(await state.getArchiveRoot(CheckpointNumber(checkpointNumber - 1)));
  }

  private async getEpochOf({ header }: ProvableCheckpoint): Promise<EpochNumber> {
    return getEpochAtSlot(header.slotNumber, await this.source.getL1Constants());
  }
}
