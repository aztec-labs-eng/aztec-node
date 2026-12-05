import type { L2TipsProvider } from '@aztec-labs/stdlib/block';
import type { AztecNode } from '@aztec-labs/stdlib/interfaces/server';
import type { MessagingSecret } from '@aztec-labs/stdlib/logs';
import type { BlockHeader } from '@aztec-labs/stdlib/tx';

import type { ChangeSetId } from '../../storage/staged_write_coordinator.js';
import type { SenderTaggingStore } from '../../storage/tagging_store/sender_tagging_store.js';
import type { SiloedTagCache } from '../siloed_tag_cache.js';
import { syncSenderTaggingIndexes } from './sync_sender_tagging_indexes.js';

/** Returns the lowest index of a messaging secret above all of those used, after syncing its used indexes. */
export async function getNextTaggingIndex(
  secret: MessagingSecret,
  aztecNode: AztecNode,
  taggingStore: SenderTaggingStore,
  siloedTagCache: SiloedTagCache,
  l2TipsStore: L2TipsProvider,
  anchorBlockHeader: BlockHeader,
  changeSetId: ChangeSetId,
): Promise<number> {
  // The store is synced here instead of as part of the global sync because the latter would be wasteful, as most
  // messaging secrets are not used in each operation.
  const { finalized } = await l2TipsStore.getL2Tips();
  await syncSenderTaggingIndexes(
    secret,
    aztecNode,
    taggingStore,
    siloedTagCache,
    finalized.block.number,
    anchorBlockHeader,
    changeSetId,
  );

  const lastUsedIndex = await taggingStore.getLastUsedIndex(secret, changeSetId);
  return lastUsedIndex === undefined ? 0 : lastUsedIndex + 1;
}
