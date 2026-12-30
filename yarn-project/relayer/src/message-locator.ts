import {
  type MessageReference,
  RelayCodecError,
  type ResolvedMessageReference,
  resolveMessageReferences,
} from '@aztec-labs/relay-lib';
import type { L2BlockSource } from '@aztec-labs/stdlib/block';
import type { IndexedTxEffect, TxHash } from '@aztec-labs/stdlib/tx';

import { RelayRejectedError } from './rejection.js';
import type { IncludedRelayRequest } from './request.js';

/** The part of the L2 chain of the node that has the messages. */
export type LocationSource = Pick<L2BlockSource, 'getTxEffect' | 'getBlockNumber'>;

/** The transaction that sent a message, and the index of the message in it. */
export type MessageLocation = { tx: IndexedTxEffect; index: number };

/** A message of a request, once it is known where it is. */
export type LocatedMessage = ResolvedMessageReference & { tx: IndexedTxEffect };

/** Finds where the messages of requests are, whether or not they are proven. */
export class MessageLocator {
  constructor(private readonly source: LocationSource) {}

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

  /**
   * Finds where a message is. What a transaction has can only change if its block is not final.
   * @param requestTx - The transaction of the request, or its hash if no block has it. It has no messages then.
   * @throws RelayRejectedError if the message is not there yet, or RelayCodecError if it never will be.
   */
  public async locate(reference: MessageReference, requestTx: IndexedTxEffect | TxHash): Promise<LocatedMessage> {
    const requestTxHash = 'data' in requestTx ? requestTx.data.txHash : requestTx;
    const txHash = reference.txHash ?? requestTxHash;
    const isOther = !txHash.equals(requestTxHash);
    const tx = isOther ? await this.source.getTxEffect(txHash) : 'data' in requestTx ? requestTx : undefined;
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
}
