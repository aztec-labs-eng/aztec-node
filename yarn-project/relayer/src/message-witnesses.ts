import { LruMap } from '@aztec-labs/foundation/collection';
import {
  type MessageReference,
  type OutboxWitness,
  RelayCodecError,
  RelayFlag,
  type ResolvedMessageReference,
  hasFlag,
  resolveMessageReferences,
  toOutboxWitness,
} from '@aztec-labs/relay-lib';
import type { L2BlockSource } from '@aztec-labs/stdlib/block';
import type { L2ToL1MembershipWitness } from '@aztec-labs/stdlib/messaging';
import type { IndexedTxEffect, TxHash } from '@aztec-labs/stdlib/tx';

import { describeError } from './errors.js';
import type { CanonicalL1State, OutboxRoot } from './l1-state.js';
import { RelayRejectedError } from './rejection.js';
import type { IncludedRelayRequest, RelayCandidate } from './request.js';

/** Each one takes a few KB at most. */
const MAX_CACHED_WITNESSES = 1000;

/** The part of the L2 chain of the node that proves messages. */
export type MessageSource = Pick<L2BlockSource, 'getTxEffect' | 'getL2ToL1MembershipWitness' | 'getBlockNumber'>;

/** The L1 state that has the roots. */
type RootSource = Pick<CanonicalL1State, 'getOutboxRoot'>;

/** The transaction that sent a message, and the index of the message in it. */
export type MessageLocation = { tx: IndexedTxEffect; index: number };

/** Proofs of the messages of a request, against roots that are on L1. */
export type RelayWitnesses = {
  /** Witnesses of the messages that the request references, in their order. */
  witnesses: OutboxWitness[];
  /** Where each of those messages is. */
  locations: MessageLocation[];
  /** Witness of the message with which the ledger issued the request. Only set if the executor has to check it. */
  requestWitness?: OutboxWitness;
  /** The roots that the witnesses are for, without repetitions. */
  roots: OutboxRoot[];
};

/**
 * Finds the witnesses of the messages of requests. To build one, the node reads all the messages of its epoch, so this
 * only asks for those that are proven, and keeps them while L1 has their root.
 */
export class MessageWitnessFinder {
  private readonly cache = new LruMap<string, L2ToL1MembershipWitness>(MAX_CACHED_WITNESSES);

  constructor(private readonly source: MessageSource) {}

  /**
   * Returns the witnesses that a request needs, all of them for roots of the given state.
   * @throws RelayRejectedError if a message is not there or not proven yet, or RelayCodecError if it never will be.
   */
  public async find({ request, payload }: RelayCandidate, state: RootSource): Promise<RelayWitnesses> {
    const needsRequestWitness = hasFlag(payload.flags, RelayFlag.REQUIRE_PROVEN);
    if (payload.messages.length === 0 && !needsRequestWitness) {
      return { witnesses: [], locations: [], roots: [] };
    }
    const requestTx = await this.getRequestTx(request);

    const found: L2ToL1MembershipWitness[] = [];
    const locations: MessageLocation[] = [];
    // One at a time, since the node loads a whole epoch for each.
    for (const reference of payload.messages) {
      const { witness, location } = await this.findWitness(reference, requestTx, state);
      found.push(witness);
      locations.push(location);
    }
    const requestWitness = needsRequestWitness
      ? (await this.findWitness(getPaymentMessage(request), requestTx, state)).witness
      : undefined;

    const roots = new Map<string, OutboxRoot>();
    for (const { epochNumber: epoch, numCheckpointsInEpoch, root } of [
      ...found,
      ...(requestWitness ? [requestWitness] : []),
    ]) {
      roots.set(`${epoch}:${numCheckpointsInEpoch}`, { epoch, numCheckpointsInEpoch, root });
    }
    return {
      witnesses: found.map(toOutboxWitness),
      locations,
      requestWitness: requestWitness && toOutboxWitness(requestWitness),
      roots: [...roots.values()],
    };
  }

  /**
   * Returns the witness of the message with which the ledger issued a request, which is what settles it. Does not need the
   * payload, nor the full transaction.
   * @throws RelayRejectedError if it is not proven yet.
   */
  public async findPaymentWitness(request: IncludedRelayRequest, state: RootSource): Promise<OutboxWitness> {
    const requestTx = await this.getRequestTx(request);
    const { witness } = await this.findWitness(getPaymentMessage(request), requestTx, state);
    return toOutboxWitness(witness);
  }

  /**
   * Returns the transaction of a request.
   * @throws RelayRejectedError if it is not in the block that the store says.
   */
  public async getRequestTx({ txHash, inclusion }: IncludedRelayRequest): Promise<IndexedTxEffect> {
    const requestTx = await this.source.getTxEffect(txHash);
    if (requestTx?.l2BlockHash.toString() !== inclusion.blockHash) {
      throw new RelayRejectedError('stale', 'new-state', `Transaction ${txHash} is no longer in the same block`);
    }
    return requestTx;
  }

  private async findWitness(
    reference: MessageReference,
    requestTx: IndexedTxEffect,
    state: RootSource,
  ): Promise<{ witness: L2ToL1MembershipWitness; location: MessageLocation }> {
    const { hash, index, txHash, tx } = await this.locate(reference, requestTx);
    const location = { tx, index };
    const key = `${tx.l2BlockHash}:${txHash}:${index}`;
    const cached = this.cache.get(key);
    if (cached && (await getRoot(cached, state)).equals(cached.root)) {
      return { witness: cached, location };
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
    return { witness, location };
  }

  /** Finds where a message is. What a transaction has can only change if its block is not final. */
  private async locate(
    reference: MessageReference,
    requestTx: IndexedTxEffect,
  ): Promise<ResolvedMessageReference & { tx: IndexedTxEffect }> {
    const requestTxHash = requestTx.data.txHash;
    const txHash = reference.txHash ?? requestTxHash;
    const isOther = !txHash.equals(requestTxHash);
    const tx = isOther ? await this.source.getTxEffect(txHash) : requestTx;
    if (!tx) {
      const reason = 'source_transaction_not_found';
      throw new RelayRejectedError('message-not-found', 'new-state', `Transaction ${txHash} is not there`, { reason });
    }
    try {
      const sources = [{ txHash, messages: tx.data.l2ToL1Msgs }];
      const [resolved] = resolveMessageReferences([reference], requestTxHash, sources);
      return { ...resolved, tx };
    } catch (err) {
      if (!isOther || !(err instanceof RelayCodecError) || (await this.isFinal(tx))) {
        throw err;
      }
      throw new RelayRejectedError('message-not-found', 'new-state', err.message, { reason: err.reason });
    }
  }

  private async isFinal(tx: IndexedTxEffect): Promise<boolean> {
    const finalBlock = await this.source.getBlockNumber({ tag: 'finalized' });
    return finalBlock !== undefined && tx.l2BlockNumber <= finalBlock;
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

function getPaymentMessage({ messageHash, inclusion }: IncludedRelayRequest): MessageReference {
  return { hash: messageHash, index: inclusion.messageIndexInTx };
}
