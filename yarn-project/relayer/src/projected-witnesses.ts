import type { BlockNumber, CheckpointNumber, EpochNumber } from '@aztec-labs/foundation/branded-types';
import { LruMap, compactArray } from '@aztec-labs/foundation/collection';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import { type OutboxWitness, RelayFlag, hasFlag, toOutboxWitness } from '@aztec-labs/relay-lib';
import type { L2Block } from '@aztec-labs/stdlib/block';
import { computeL2ToL1MembershipWitnessFromCheckpoint } from '@aztec-labs/stdlib/messaging';
import type { IndexedTxEffect } from '@aztec-labs/stdlib/tx';

import { describeError } from './errors.js';
import type { ExpectedProof } from './expected-proofs.js';
import type { CanonicalL1State } from './l1-state.js';
import { type LocatedMessage, type LocationSource, type MessageLocation, MessageLocator } from './message-locator.js';
import { type MessageWitnessFinder, getPaymentMessage } from './message-witnesses.js';
import type { ProvableCheckpoint } from './provable-checkpoints.js';
import { RelayRejectedError, toRelayResult } from './rejection.js';
import type { RelayCandidate } from './request.js';

/** The part of the L2 chain of the node that has what a proof will cover. */
export type ProjectionSource = LocationSource & {
  getBlockData(query: { number: BlockNumber }): Promise<{ checkpointNumber: CheckpointNumber } | undefined>;
  getCheckpointsData(query: { epoch: EpochNumber }): Promise<ProvableCheckpoint[]>;
  getBlocks(query: { from: BlockNumber; limit: number }): Promise<Pick<L2Block, 'body' | 'archive'>[]>;
};

/** Checkpoints to keep the messages of. */
const MAX_LOADED_CHECKPOINTS = 8;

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
 * proof covers. Keeps no witness, and nobody else can get them from here. Only keeps the messages of some checkpoints, since
 * the node takes long to load one with many transactions.
 */
export class ProjectedWitnessFinder {
  private readonly locator: MessageLocator;
  /** Messages of each transaction of each block of a checkpoint, by the root of its archive, which commits to them. */
  private readonly messages = new LruMap<string, Promise<Fr[][][]>>(MAX_LOADED_CHECKPOINTS);

  /**
   * @param canonical - Finds the witnesses of the messages that are already proven.
   * @param checkpoints - The ones that a proof can cover. By default, those of the source.
   */
  constructor(
    private readonly source: ProjectionSource,
    private readonly canonical: Pick<MessageWitnessFinder, 'findMessageWitness'>,
    private readonly checkpoints: Pick<ProjectionSource, 'getCheckpointsData'> = source,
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

  /**
   * Loads the checkpoints of some proofs that have some blocks, for the next witnesses. At most as many as this keeps,
   * those of the first proofs and blocks first. Skips the proofs whose checkpoints are not the ones of the node.
   */
  public async load(proofs: ExpectedProof[], blocks: BlockNumber[], signal: AbortSignal): Promise<void> {
    const wanted = new Map<string, ProvableCheckpoint>();
    for (const proof of proofs) {
      const covered = await toRelayResult(() => this.getCoveredCheckpoints(proof));
      if (covered.status === 'ok') {
        compactArray(blocks.map(block => findCheckpoint(covered.value, block))).forEach(checkpoint =>
          wanted.set(checkpoint.archive.root.toString(), checkpoint),
        );
      }
    }
    for (const checkpoint of [...wanted.values()].slice(0, MAX_LOADED_CHECKPOINTS)) {
      if (signal.aborted) {
        return;
      }
      await this.getMessages(checkpoint);
    }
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

  /** Returns the checkpoints of a proof, if they are the ones that the node has. */
  private async getCoveredCheckpoints(proof: ExpectedProof): Promise<ProvableCheckpoint[]> {
    const { epoch, fromCheckpoint, toCheckpoint, endArchiveRoot } = proof;
    const count = toCheckpoint - fromCheckpoint + 1;
    const covered = (await this.checkpoints.getCheckpointsData({ epoch })).slice(0, count);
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
    const checkpoint = findCheckpoint(covered, tx.l2BlockNumber);
    if (!checkpoint) {
      throw new RelayRejectedError('stale', 'new-state', `Transaction ${txHash} is no longer in the same checkpoint`);
    }
    const { root, leafIndex, siblingPath } = this.computeWitness(
      await this.getMessages(checkpoint),
      covered.map(({ checkpointOutHash }) => checkpointOutHash),
      hash,
      covered.indexOf(checkpoint),
      tx.l2BlockNumber - checkpoint.startBlock,
      tx.txIndexInBlock,
      index,
    );
    // L1 has the header, or will have it before the proof, which writes this same value to the Outbox.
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

  /** Returns the messages of a checkpoint. Several callers share the same read, and one that fails is not kept. */
  private getMessages(checkpoint: ProvableCheckpoint): Promise<Fr[][][]> {
    const key = checkpoint.archive.root.toString();
    const loaded = this.messages.get(key);
    if (loaded) {
      return loaded;
    }
    const loading = this.loadMessages(checkpoint).catch(err => {
      this.messages.delete(key);
      throw err;
    });
    this.messages.set(key, loading);
    return loading;
  }

  private async loadMessages({
    startBlock,
    blockCount,
    archive,
    checkpointNumber,
  }: ProvableCheckpoint): Promise<Fr[][][]> {
    const blocks = await this.source.getBlocks({ from: startBlock, limit: blockCount });
    // The chain can change between two reads, and what is kept has to be of this checkpoint.
    if (blocks.length !== blockCount || !blocks.at(-1)?.archive.root.equals(archive.root)) {
      throw new RelayRejectedError('stale', 'new-state', `Checkpoint ${checkpointNumber} is no longer the same`);
    }
    return blocks.map(({ body }) => body.txEffects.map(({ l2ToL1Msgs }) => l2ToL1Msgs));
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

function findCheckpoint(checkpoints: ProvableCheckpoint[], block: BlockNumber): ProvableCheckpoint | undefined {
  return checkpoints.find(({ startBlock, blockCount }) => startBlock <= block && block < startBlock + blockCount);
}
