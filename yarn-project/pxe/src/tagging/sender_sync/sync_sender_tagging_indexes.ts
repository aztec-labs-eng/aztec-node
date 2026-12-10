import type { BlockNumber } from '@aztec-labs/foundation/branded-types';
import type { AztecNode } from '@aztec-labs/stdlib/interfaces/server';
import type { MessagingSecret } from '@aztec-labs/stdlib/logs';
import type { BlockHeader } from '@aztec-labs/stdlib/tx';

import type { ChangeSetId } from '../../storage/staged_write_coordinator.js';
import type { SenderTaggingStore } from '../../storage/tagging_store/sender_tagging_store.js';
import {
  UNFINALIZED_TAGGING_INDEXES_WINDOW_LEN,
  isBoundedByWindow,
  unfinalizedTaggingIndexesWindowEnd,
} from '../constants.js';
import type { SiloedTagCache } from '../siloed_tag_cache.js';
import { loadAndStoreNewTaggingIndexes } from './utils/load_and_store_new_tagging_indexes.js';
import { resolvePendingTxs } from './utils/resolve_pending_txs.js';

/**
 * Syncs tagging indexes. This function needs to be called whenever a private log is being sent.
 *
 * @param secret - The sender-side `MessagingSecret`.
 * @param finalizedBlockNumber - The locally-synced finalized tip, used to tell whether the block a discovered log
 * sits in is finalized.
 * @remarks When syncing the indexes as sender we don't care about the log contents - we only care about the highest
 * pending and highest finalized indexes as that guides the next index choice when sending a log. The next index choice
 * is simply one plus the highest of the finalized, pending and reserved indexes.
 * @dev This function looks for new indexes, adds them to pending, then it checks the status of each pending and
 * reserved index and updates it accordingly.
 */
export async function syncSenderTaggingIndexes(
  secret: MessagingSecret,
  aztecNode: AztecNode,
  taggingStore: SenderTaggingStore,
  siloedTagCache: SiloedTagCache,
  finalizedBlockNumber: BlockNumber,
  anchorBlockHeader: BlockHeader,
  changeSetId: ChangeSetId,
): Promise<void> {
  // # Explanation of how syncing works
  //
  // When choosing an index, we select: the highest of the finalized, pending and reserved indexes + 1.
  // If the chosen index is more than WINDOW_LEN from the highest finalized index, we throw an error. By having this
  // hard limit we give a guarantee to a recipient that he doesn't need to look further than WINDOW_LEN ahead of the
  // highest finalized index.
  //
  // This function synchronizes the finalized and pending indexes by iteratively querying the node for a window of
  // indexes at a time, storing all those indexes as pending, and then checking the status of each pending index to
  // update its finalization status accordingly. If we stumble upon a window with no indexes, we stop the loop.
  //
  // Stopping at that point is safe because of the limit described above - there can never be an index that is more
  // than WINDOW_LEN from the highest finalized index.
  //
  // Constrained secrets have no such limit, as their indexes form a gapless sequence (see `isBoundedByWindow`). The
  // loop moves to the next window as long as the last index of the current one is used, whether or not the finalized
  // index moved.
  //
  // # Note on performance
  // A window advance usually takes a single logs query: the finalization status of most txs the logs surface is
  // derived from the log block numbers and the locally-synced finalized tip, without a per-tx node call. See
  // `resolvePendingTxs` for the txs that the logs cannot settle and what they cost.

  const anchor = await anchorBlockHeader.toBlockParameter();
  const finalizedIndex = await taggingStore.getLastFinalizedIndex(secret, changeSetId);

  let start = finalizedIndex === undefined ? 0 : finalizedIndex + 1;
  // For an unconstrained secret the loop only extends the window when the finalized index moves,
  // so this first window must cover the entire permitted range on its own.
  let end = unfinalizedTaggingIndexesWindowEnd(finalizedIndex);

  let previousFinalizedIndex = finalizedIndex;
  let newFinalizedIndex = undefined;

  while (true) {
    const txsInLogs = await loadAndStoreNewTaggingIndexes(
      secret,
      start,
      end,
      aztecNode,
      taggingStore,
      siloedTagCache,
      anchor,
      changeSetId,
    );

    // Pending txs for this window: prior syncs, txs this PXE itself sent, and what the logs just stored.
    const pendingTxs = await taggingStore.getPendingTxs(secret, start, end, changeSetId);
    // An earlier drop can empty a constrained window while txs of this PXE past it are still pending, so only the
    // last used index ends a constrained scan.
    if (pendingTxs.length === 0 && isBoundedByWindow(secret)) {
      break;
    }

    const { txHashesFinalizedFromLogs, txHashesFinalizedFromReceipts, txHashesDropped, receiptsWithExecutionReverted } =
      await resolvePendingTxs(pendingTxs, txsInLogs, finalizedBlockNumber, aztecNode);

    await taggingStore.dropPendingIndexes(txHashesDropped, changeSetId);
    // The logs are queried per secret, so they only evidence this one's indexes. A receipt covers the whole tx.
    await taggingStore.finalizePendingIndexesOfSecret(secret, txHashesFinalizedFromLogs, changeSetId);
    await taggingStore.finalizePendingIndexes(txHashesFinalizedFromReceipts, changeSetId);

    for (const receipt of receiptsWithExecutionReverted) {
      await taggingStore.finalizePendingIndexesOfAPartiallyRevertedTx(receipt.txEffect, siloedTagCache, changeSetId);
    }

    // We check if the finalized index has been updated.
    newFinalizedIndex = await taggingStore.getLastFinalizedIndex(secret, changeSetId);
    if (!isBoundedByWindow(secret)) {
      // A constrained stream is gapless, so it can only continue past this window if its last index is used. Pending
      // txs of this PXE past the window end also need a scan, to resolve them if they were dropped.
      const lastUsedIndex = await taggingStore.getLastUsedIndex(secret, changeSetId);
      if (lastUsedIndex === undefined || lastUsedIndex < end - 1) {
        break;
      }
      start = end;
      end += UNFINALIZED_TAGGING_INDEXES_WINDOW_LEN;
    } else if (previousFinalizedIndex !== newFinalizedIndex) {
      // A new finalized index was found, so we'll run the loop again. For example:
      // - Previous finalized index: 10
      // - New finalized index: 13
      // - Window length: 10
      //
      // In the last iteration, we processed indexes 11-20. To avoid reprocessing the same logs,
      // we'll only look at the new indexes 21-23:
      //
      //    Previous window: [11, 12, 13, 14, 15, 16, 17, 18, 19, 20]
      //    New window:                                             [21, 22, 23]

      const previousEnd = end;
      end = unfinalizedTaggingIndexesWindowEnd(newFinalizedIndex);
      start = previousEnd;
      previousFinalizedIndex = newFinalizedIndex;
    } else {
      // No new finalized index was found, so we don't need to process the next window.
      break;
    }
  }

  await taggingStore.dropExpiredReservations(secret, anchorBlockHeader.globalVariables.timestamp, changeSetId);
}
