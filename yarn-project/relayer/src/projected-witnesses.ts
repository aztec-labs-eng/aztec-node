import type { BlockNumber, CheckpointNumber, EpochNumber } from '@aztec-labs/foundation/branded-types';
import { type OutboxWitness, RelayFlag, hasFlag, toOutboxWitness } from '@aztec-labs/relay-lib';
import type { L2Block } from '@aztec-labs/stdlib/block';
import type { CheckpointData } from '@aztec-labs/stdlib/checkpoint';
import { computeL2ToL1MembershipWitnessFromCheckpoint } from '@aztec-labs/stdlib/messaging';
import type { CheckpointHeader } from '@aztec-labs/stdlib/rollup';
import type { IndexedTxEffect } from '@aztec-labs/stdlib/tx';

import { describeError } from './errors.js';
import type { ExpectedProof } from './expected-proofs.js';
import type { CanonicalL1State } from './l1-state.js';
import { type LocatedMessage, type LocationSource, type MessageLocation, MessageLocator } from './message-locator.js';
import { type MessageWitnessFinder, getPaymentMessage } from './message-witnesses.js';
import { RelayRejectedError } from './rejection.js';
import type { RelayCandidate } from './request.js';

/** What this reads of a checkpoint that is on L1. */
type ProvableCheckpoint = Pick<
  CheckpointData,
  'checkpointNumber' | 'archive' | 'checkpointOutHash' | 'startBlock' | 'blockCount'
> & { header: Pick<CheckpointHeader, 'epochOutHash'> };

/** The part of the L2 chain of the node that has what a proof will cover. */
export type ProjectionSource = LocationSource & {
  getBlockData(query: { number: BlockNumber }): Promise<{ checkpointNumber: CheckpointNumber } | undefined>;
  getCheckpointsData(query: { epoch: EpochNumber }): Promise<ProvableCheckpoint[]>;
  getBlocks(query: { from: BlockNumber; limit: number; onlyCheckpointed: true }): Promise<Pick<L2Block, 'body'>[]>;
};

/**
 * Witnesses of the messages of a request, some of them for the root that L1 will have if a proof lands. They are a guess,
 * for looking up arguments early. **The only call that can have them is one that is mined right after that proof**, in the
 * same bundle. For any other, the canonical ones are found again once there is a proof on L1.
 */
export type ProjectedWitnesses = {
  readonly type: 'projected';
  /** The proof that they wait for. */
  proof: ExpectedProof;
  requestTx: IndexedTxEffect;
  /** Witnesses of the messages that the request references, in their order. */
  witnesses: OutboxWitness[];
  /** Where each of those messages is. */
  locations: MessageLocation[];
  /** Witness of the message with which the ledger issued the request. Only set by `findForCall`, if the call needs it. */
  requestWitness?: OutboxWitness;
};

/**
 * Computes the witnesses that requests will have once a proof lands, with the root of exactly the checkpoints that the
 * proof covers. Keeps nothing, and nobody else can get them from here.
 */
export class ProjectedWitnessFinder {
  private readonly locator: MessageLocator;

  /** @param canonical - Finds the witnesses of the messages that are already proven. */
  constructor(
    private readonly source: ProjectionSource,
    private readonly canonical: Pick<MessageWitnessFinder, 'findMessageWitness'>,
  ) {
    this.locator = new MessageLocator(source);
  }

  /**
   * Returns the witnesses that a request would have after the first of some proofs that covers all that it still needs.
   * @param proofs - The ones that end at an earlier checkpoint go first.
   * @throws RelayRejectedError if there is no such proof, or RelayCodecError if the request can never have them.
   */
  public find(
    candidate: RelayCandidate,
    proofs: ExpectedProof[],
    state: Pick<CanonicalL1State, 'getOutboxRoot'>,
  ): Promise<ProjectedWitnesses> {
    return this.findAll(candidate, proofs, state, false);
  }

  /**
   * Returns all the witnesses that the call of a request needs right after a proof.
   * @throws The same as {@link find}.
   */
  public findForCall(
    candidate: RelayCandidate,
    proof: ExpectedProof,
    state: Pick<CanonicalL1State, 'getOutboxRoot'>,
  ): Promise<ProjectedWitnesses> {
    return this.findAll(candidate, [proof], state, hasFlag(candidate.payload.flags, RelayFlag.REQUIRE_PROVEN));
  }

  private async findAll(
    { request, payload }: RelayCandidate,
    proofs: ExpectedProof[],
    state: Pick<CanonicalL1State, 'getOutboxRoot'>,
    withRequestWitness: boolean,
  ): Promise<ProjectedWitnesses> {
    const requestTx = await this.locator.getRequestTx(request);
    const messages: LocatedMessage[] = [];
    for (const reference of payload.messages) {
      messages.push(await this.locator.locate(reference, requestTx));
    }
    const provenBlock = (await this.source.getBlockNumber({ tag: 'proven' })) ?? 0;
    const isMissing = ({ l2BlockNumber }: IndexedTxEffect) => l2BlockNumber > provenBlock;
    const missing = [
      ...messages.map(({ tx }) => tx),
      ...(hasFlag(payload.flags, RelayFlag.REQUIRE_PROVEN) ? [requestTx] : []),
    ]
      .filter(isMissing)
      .map(({ l2BlockNumber }) => l2BlockNumber);
    if (missing.length === 0) {
      throw new RelayRejectedError('not-proven', 'new-state', 'The request does not wait for any proof');
    }

    const checkpointNumbers = await Promise.all(missing.map(block => this.getCheckpointNumber(block)));
    const last = Math.max(...checkpointNumbers);
    const proof = proofs.find(({ fromCheckpoint, toCheckpoint }) => fromCheckpoint <= last && last <= toCheckpoint);
    if (!proof || Math.min(...checkpointNumbers) < proof.fromCheckpoint) {
      // Messages of several epochs need several proofs. That is rare, and then there is nothing to do in advance.
      throw new RelayRejectedError('not-proven', 'when-proven', `No proof in progress covers checkpoint ${last}`);
    }

    const covered = await this.getCoveredCheckpoints(proof);
    const findWitness = (message: LocatedMessage) =>
      isMissing(message.tx) ? this.project(message, proof, covered) : this.canonical.findMessageWitness(message, state);
    const witnesses: OutboxWitness[] = [];
    // One at a time, since each one can load the blocks of a checkpoint.
    for (const message of messages) {
      witnesses.push(await findWitness(message));
    }
    const requestWitness = withRequestWitness
      ? await findWitness(await this.locator.locate(getPaymentMessage(request), requestTx))
      : undefined;
    const locations = messages.map(({ tx, index }) => ({ tx, index }));
    return { type: 'projected', proof, requestTx, witnesses, locations, requestWitness };
  }

  private async getCheckpointNumber(number: BlockNumber): Promise<CheckpointNumber> {
    const block = await this.source.getBlockData({ number });
    if (!block) {
      throw new RelayRejectedError('stale', 'new-state', `L2 block ${number} is no longer in the chain`);
    }
    return block.checkpointNumber;
  }

  /** Returns the checkpoints of a proof, once they are on L1 and if they are the ones that the node has. */
  private async getCoveredCheckpoints(proof: ExpectedProof): Promise<ProvableCheckpoint[]> {
    const { epoch, fromCheckpoint, toCheckpoint, endArchiveRoot } = proof;
    const count = toCheckpoint - fromCheckpoint + 1;
    const covered = (await this.source.getCheckpointsData({ epoch })).slice(0, count);
    const last = covered.at(-1);
    const isExact =
      covered.length === count &&
      covered[0].checkpointNumber === fromCheckpoint &&
      last?.checkpointNumber === toCheckpoint &&
      last.archive.root.equals(endArchiveRoot);
    if (!isExact) {
      const range = `${fromCheckpoint} to ${toCheckpoint}`;
      throw new RelayRejectedError('stale', 'new-state', `The node does not have the checkpoints ${range} of a proof`);
    }
    return covered;
  }

  /** Computes the witness of a message for the root of some checkpoints, which are all from the start of its epoch. */
  private async project(
    { hash, index, txHash, tx }: LocatedMessage,
    { epoch }: ExpectedProof,
    covered: ProvableCheckpoint[],
  ): Promise<OutboxWitness> {
    const checkpointIndex = covered.findIndex(
      ({ startBlock, blockCount }) => startBlock <= tx.l2BlockNumber && tx.l2BlockNumber < startBlock + blockCount,
    );
    const checkpoint: ProvableCheckpoint | undefined = covered[checkpointIndex];
    const blocks = checkpoint
      ? await this.source.getBlocks({
          from: checkpoint.startBlock,
          limit: checkpoint.blockCount,
          onlyCheckpointed: true,
        })
      : [];
    if (!checkpoint || blocks.length !== checkpoint.blockCount) {
      throw new RelayRejectedError('stale', 'new-state', `Transaction ${txHash} is no longer in the same checkpoint`);
    }
    const { root, leafIndex, siblingPath } = this.computeWitness(
      blocks.map(({ body }) => body.txEffects.map(({ l2ToL1Msgs }) => l2ToL1Msgs)),
      covered.map(({ checkpointOutHash }) => checkpointOutHash),
      hash,
      checkpointIndex,
      tx.l2BlockNumber - checkpoint.startBlock,
      tx.txIndexInBlock,
      index,
    );
    // The header is on L1, and the proof writes this same value to the Outbox.
    const expected = covered[covered.length - 1].header.epochOutHash;
    if (!root.equals(expected)) {
      throw new RelayRejectedError(
        'root-mismatch',
        'new-state',
        `The first ${covered.length} checkpoints of epoch ${epoch} have root ${expected}, and the node computed ${root}`,
      );
    }
    return toOutboxWitness({ epochNumber: epoch, numCheckpointsInEpoch: covered.length, root, leafIndex, siblingPath });
  }

  private computeWitness(...params: Parameters<typeof computeL2ToL1MembershipWitnessFromCheckpoint>) {
    try {
      return computeL2ToL1MembershipWitnessFromCheckpoint(...params);
    } catch (err) {
      // The chain changed between two reads.
      throw new RelayRejectedError('stale', 'new-state', `Could not find a message again: ${describeError(err)}`);
    }
  }
}
