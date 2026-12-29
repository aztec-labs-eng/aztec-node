import type { BlockNumber } from '@aztec-labs/foundation/branded-types';
import { LruMap } from '@aztec-labs/foundation/collection';
import {
  type MessageReference,
  type OutboxWitness,
  RelayFlag,
  type ResolvedMessageReference,
  hasFlag,
  toOutboxWitness,
} from '@aztec-labs/relay-lib';
import type { BlockHash, L2BlockSource } from '@aztec-labs/stdlib/block';
import type { L2ToL1MembershipWitness } from '@aztec-labs/stdlib/messaging';
import type { TxHash } from '@aztec-labs/stdlib/tx';

import { describeError } from './errors.js';
import type { CanonicalL1State, OutboxRoot } from './l1-state.js';
import { type LocatedMessage, type LocationSource, type MessageLocation, MessageLocator } from './message-locator.js';
import { RelayRejectedError } from './rejection.js';
import { type AnyRelayCandidate, type IncludedRelayRequest, isIncluded } from './request.js';

/** Each one takes a few KB at most. */
const MAX_CACHED_WITNESSES = 1000;

/** The part of the L2 chain of the node that proves messages. */
export type MessageSource = LocationSource & Pick<L2BlockSource, 'getL2ToL1MembershipWitness'>;

/** The L1 state that has the roots. */
type RootSource = Pick<CanonicalL1State, 'getOutboxRoot'>;

/** Proofs of the messages of a request, against roots that are on L1. */
export type RelayWitnesses = {
  /** Tells them apart from those for a root that is not on L1, which no call can have. */
  readonly type: 'canonical';
  /** Witnesses of the messages that the request references, in their order. */
  witnesses: OutboxWitness[];
  /** Where each of those messages is. */
  locations: MessageLocation[];
  /** Witness of the message with which the ledger issued the request. Only set if the executor has to check it. */
  requestWitness?: OutboxWitness;
  /** The roots that the witnesses are for, without repetitions. */
  roots: OutboxRoot[];
};

/** A message, and the block that has its transaction. */
type ProvableMessage = ResolvedMessageReference & {
  tx: { l2BlockNumber: BlockNumber; l2BlockHash: BlockHash | string };
};

/**
 * Finds the witnesses of the messages of requests. To build one, the node reads all the messages of its epoch, so this
 * only asks for those that are proven, and keeps them while L1 has their root.
 */
export class MessageWitnessFinder {
  private readonly cache = new LruMap<string, L2ToL1MembershipWitness>(MAX_CACHED_WITNESSES);

  private readonly locator: MessageLocator;

  constructor(private readonly source: MessageSource) {
    this.locator = new MessageLocator(source);
  }

  /**
   * Returns the witnesses that a request needs, all of them for roots of the given state.
   * @throws RelayRejectedError if a message is not there or not proven yet, or RelayCodecError if it never will be.
   */
  public async find({ request, payload }: AnyRelayCandidate, state: RootSource): Promise<RelayWitnesses> {
    const needsRequestWitness = hasFlag(payload.flags, RelayFlag.REQUIRE_PROVEN);
    if (payload.messages.length === 0 && !needsRequestWitness) {
      return { type: 'canonical', witnesses: [], locations: [], roots: [] };
    }
    const requestTx = isIncluded(request) ? await this.locator.getRequestTx(request) : request.txHash;

    const found: L2ToL1MembershipWitness[] = [];
    const locations: MessageLocation[] = [];
    // One at a time, since the node loads a whole epoch for each.
    for (const reference of payload.messages) {
      const message = await this.locator.locate(reference, requestTx);
      found.push(await this.findWitness(message, state));
      locations.push({ tx: message.tx, index: message.index });
    }
    if (needsRequestWitness && !isIncluded(request)) {
      throw new RelayRejectedError('not-proven', 'when-proven', `Transaction ${request.txHash} is not in a block`);
    }
    const requestWitness =
      needsRequestWitness && isIncluded(request)
        ? await this.findWitness(await this.locator.locate(getPaymentMessage(request), requestTx), state)
        : undefined;

    const roots = new Map<string, OutboxRoot>();
    for (const { epochNumber: epoch, numCheckpointsInEpoch, root } of [
      ...found,
      ...(requestWitness ? [requestWitness] : []),
    ]) {
      roots.set(`${epoch}:${numCheckpointsInEpoch}`, { epoch, numCheckpointsInEpoch, root });
    }
    return {
      type: 'canonical',
      witnesses: found.map(toOutboxWitness),
      locations,
      requestWitness: requestWitness && toOutboxWitness(requestWitness),
      roots: [...roots.values()],
    };
  }

  /**
   * Returns the witness of the message with which the ledger issued a request, which is what settles it. The request says
   * where the message is, so this does not read its payload, its transaction or its block. If a reorg moved it since, the
   * witness is still for the root that L1 has.
   * @throws RelayRejectedError if it is not proven yet.
   */
  public async findPaymentWitness(request: IncludedRelayRequest, state: RootSource): Promise<OutboxWitness> {
    const { messageHash, txHash, inclusion } = request;
    const tx = { l2BlockNumber: inclusion.blockNumber, l2BlockHash: inclusion.blockHash };
    const message = { hash: messageHash, index: inclusion.messageIndexInTx, txHash, tx };
    return toOutboxWitness(await this.findWitness(message, state));
  }

  /**
   * Returns the witness of a message, for a root of the given state.
   * @throws RelayRejectedError if it is not proven yet.
   */
  public async findMessageWitness(message: LocatedMessage, state: RootSource): Promise<OutboxWitness> {
    return toOutboxWitness(await this.findWitness(message, state));
  }

  private async findWitness(
    { hash, index, txHash, tx }: ProvableMessage,
    state: RootSource,
  ): Promise<L2ToL1MembershipWitness> {
    const key = `${tx.l2BlockHash}:${txHash}:${index}`;
    const cached = this.cache.get(key);
    if (cached && (await getRoot(cached, state)).equals(cached.root)) {
      return cached;
    }

    const provenBlock = await this.source.getBlockNumber({ tag: 'proven' });
    if (provenBlock === undefined || tx.l2BlockNumber > provenBlock) {
      throw new RelayRejectedError(
        'not-proven',
        'when-proven',
        `L2 block ${tx.l2BlockNumber}, with message ${index} of ${txHash}, is not proven`,
        { awaitedBlock: tx.l2BlockNumber },
      );
    }
    const witness = await this.buildWitness(txHash, hash, index);
    const root = witness && (await getRoot(witness, state));
    if (!root || root.isZero()) {
      // The node or the state is a little behind, so there is no other proof to wait for.
      throw new RelayRejectedError('not-proven', 'new-state', `No root yet for message ${index} of ${txHash}`);
    }
    if (!root.equals(witness.root)) {
      throw new RelayRejectedError(
        'root-mismatch',
        'new-state',
        `L1 has root ${root} for ${witness.numCheckpointsInEpoch} checkpoints of epoch ${witness.epochNumber}, ` +
          `and the node ${witness.root}`,
      );
    }
    this.cache.set(key, witness);
    return witness;
  }

  private async buildWitness(txHash: TxHash, hash: ResolvedMessageReference['hash'], index: number) {
    try {
      return await this.source.getL2ToL1MembershipWitness(txHash, hash, index);
    } catch (err) {
      throw new RelayRejectedError(
        'unavailable',
        'after-error',
        `The node cannot prove message ${index} of ${txHash}: ${describeError(err)}`,
      );
    }
  }
}

function getRoot({ epochNumber, numCheckpointsInEpoch }: L2ToL1MembershipWitness, state: RootSource) {
  return state.getOutboxRoot(epochNumber, numCheckpointsInEpoch);
}

export function getPaymentMessage({ messageHash, inclusion }: IncludedRelayRequest): MessageReference {
  return { hash: messageHash, index: inclusion.messageIndexInTx };
}
