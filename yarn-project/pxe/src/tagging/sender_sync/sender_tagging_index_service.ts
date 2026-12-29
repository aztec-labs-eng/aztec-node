import { MAX_TX_LIFETIME } from '@aztec-labs/constants';
import type { KeyStore } from '@aztec-labs/key-store';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import type { L2TipsProvider } from '@aztec-labs/stdlib/block';
import type { AztecNode } from '@aztec-labs/stdlib/interfaces/server';
import { MessagingSecret, OnchainDeliveryMode, type TaggingIndexRange } from '@aztec-labs/stdlib/logs';
import type { BlockHeader } from '@aztec-labs/stdlib/tx';
import type { UInt64 } from '@aztec-labs/stdlib/types';

import type { ChangeSetId } from '../../storage/staged_write_coordinator.js';
import type { SenderTaggingStore } from '../../storage/tagging_store/sender_tagging_store.js';
import type { SiloedTagCache } from '../siloed_tag_cache.js';
import type { ExecutionTaggingIndexCache } from './execution_tagging_index_cache.js';
import { syncSenderTaggingIndexes } from './sync_sender_tagging_indexes.js';

/**
 * An index of the stream of a recipient's recipient-tsk secret in a contract, reserved so that no log emitted with the
 * same sender tagging store uses it. See {@link PXE.reserveTaggingIndex}.
 */
export type TaggingIndexReservation = {
  index: number;
  /** The latest timestamp at which a tx with a log that uses the index may be included in a block. */
  expirationTimestamp: UInt64;
};

/**
 * Chooses the tagging indexes of the logs that a tx emits, and reserves indexes for logs that other parties emit.
 *
 * `taggingIndexCache` holds the indexes used by the tx being executed, which the sender tagging store does not know
 * until the tx is proven. Everything that chooses indexes for a tx must therefore use the same cache, or two of its
 * logs could get the same tag, which would link them.
 */
export class SenderTaggingIndexService {
  constructor(
    private readonly aztecNode: AztecNode,
    private readonly anchorBlockHeader: BlockHeader,
    private readonly l2TipsStore: L2TipsProvider,
    private readonly keyStore: KeyStore,
    private readonly senderTaggingStore: SenderTaggingStore,
    private readonly taggingIndexCache: ExecutionTaggingIndexCache,
    private readonly siloedTagCache: SiloedTagCache,
    private readonly changeSetId: ChangeSetId,
  ) {}

  /**
   * Returns the lowest index of a messaging secret above all of those used, which then counts as used by the tx.
   *
   * The secret's used indexes are synced the first time that the tx uses it.
   */
  public async getNextTaggingIndex(secret: MessagingSecret): Promise<number> {
    const lastUsedIndex = this.taggingIndexCache.getLastUsedIndex(secret) ?? (await this.#syncLastUsedIndex(secret));
    const index = lastUsedIndex === undefined ? 0 : lastUsedIndex + 1;
    this.taggingIndexCache.setLastUsedIndex(secret, index);
    return index;
  }

  /**
   * Reserves the next index of the stream of `recipient`'s recipient-tsk secret in `contractAddress`, so that no log
   * emitted with the same sender tagging store uses it, including the tx's other logs. See
   * {@link PXE.reserveTaggingIndex} for how a reservation is used.
   *
   * @throws If the key store does not hold `recipient`'s keys.
   * @throws If too many of `recipient`'s indexes for `contractAddress` are reserved or pending finalization.
   */
  public async reserveTaggingIndex({
    recipient,
    contractAddress,
  }: {
    recipient: AztecAddress;
    contractAddress: AztecAddress;
  }): Promise<TaggingIndexReservation> {
    if (!(await this.keyStore.hasAccount(recipient))) {
      throw new Error(
        `Recipient ${recipient} is not an account whose keys are held, so a tagging index cannot be reserved for it.`,
      );
    }

    const secret = await MessagingSecret.computeFromRecipientTsk(
      await this.keyStore.getMasterTaggingSecretKey(recipient),
      contractAddress,
      recipient,
      OnchainDeliveryMode.UNCONSTRAINED,
    );
    const index = await this.getNextTaggingIndex(secret);
    // A reservation lasts as long as the tx of a log that PXE itself emits with an index chosen at this anchor block
    // could. Recipient sync relies on this limit to decide when to stop looking for an index.
    const expirationTimestamp = this.anchorBlockHeader.globalVariables.timestamp + BigInt(MAX_TX_LIFETIME);
    await this.senderTaggingStore.reserveIndex(secret, index, expirationTimestamp, this.changeSetId);

    return { index, expirationTimestamp };
  }

  /** Returns the ranges of tagging indexes that the tx has used so far. */
  public getUsedTaggingIndexRanges(): TaggingIndexRange[] {
    return this.taggingIndexCache.getUsedTaggingIndexRanges();
  }

  /** Syncs the used indexes of a messaging secret, and returns the last one that the sender tagging store knows of. */
  async #syncLastUsedIndex(secret: MessagingSecret): Promise<number | undefined> {
    // The store is synced here instead of as part of the global sync because the latter would be wasteful, as most
    // messaging secrets are not used in each operation.
    const { finalized } = await this.l2TipsStore.getL2Tips();
    await syncSenderTaggingIndexes(
      secret,
      this.aztecNode,
      this.senderTaggingStore,
      this.siloedTagCache,
      finalized.block.number,
      this.anchorBlockHeader,
      this.changeSetId,
    );
    return this.senderTaggingStore.getLastUsedIndex(secret, this.changeSetId);
  }
}
