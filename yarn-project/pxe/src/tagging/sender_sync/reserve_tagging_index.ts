import { MAX_TX_LIFETIME } from '@aztec-labs/constants';
import type { KeyStore } from '@aztec-labs/key-store';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import type { L2TipsProvider } from '@aztec-labs/stdlib/block';
import type { AztecNode } from '@aztec-labs/stdlib/interfaces/server';
import { MessagingSecret, OnchainDeliveryMode } from '@aztec-labs/stdlib/logs';
import type { BlockHeader } from '@aztec-labs/stdlib/tx';
import type { UInt64 } from '@aztec-labs/stdlib/types';

import type { ExecutionTaggingIndexCache } from '../../contract_function_simulator/execution_tagging_index_cache.js';
import type { ChangeSetId } from '../../storage/staged_write_coordinator.js';
import type { SenderTaggingStore } from '../../storage/tagging_store/sender_tagging_store.js';
import type { SiloedTagCache } from '../siloed_tag_cache.js';
import { getNextTaggingIndex } from './get_next_tagging_index.js';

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
 * Reserves the next index of the stream of `recipient`'s recipient-tsk secret in `contractAddress`, so that no log
 * emitted with the stores passed here uses it. See {@link PXE.reserveTaggingIndex} for how a reservation is used.
 *
 * @param taggingIndexCache - The cache of a tx being executed with the same stores, which emits the log that uses the
 * reserved index. The index is then taken for that tx as well, so that none of its other logs uses it.
 * @throws If `keyStore` does not hold `recipient`'s keys.
 * @throws If too many of `recipient`'s indexes for `contractAddress` are reserved or pending finalization.
 */
export async function reserveTaggingIndex(
  { recipient, contractAddress }: { recipient: AztecAddress; contractAddress: AztecAddress },
  keyStore: KeyStore,
  aztecNode: AztecNode,
  taggingStore: SenderTaggingStore,
  siloedTagCache: SiloedTagCache,
  l2TipsStore: L2TipsProvider,
  anchorBlockHeader: BlockHeader,
  changeSetId: ChangeSetId,
  taggingIndexCache?: ExecutionTaggingIndexCache,
): Promise<TaggingIndexReservation> {
  if (!(await keyStore.hasAccount(recipient))) {
    throw new Error(
      `Recipient ${recipient} is not an account whose keys are held, so a tagging index cannot be reserved for it.`,
    );
  }

  const secret = await MessagingSecret.computeFromRecipientTsk(
    await keyStore.getMasterTaggingSecretKey(recipient),
    contractAddress,
    recipient,
    OnchainDeliveryMode.UNCONSTRAINED,
  );
  const index = await getNextTaggingIndex(
    secret,
    aztecNode,
    taggingStore,
    siloedTagCache,
    l2TipsStore,
    anchorBlockHeader,
    changeSetId,
    taggingIndexCache,
  );
  // A reservation lasts as long as the tx of a log that PXE itself emits with an index chosen at this anchor block
  // could. Recipient sync relies on this limit to decide when to stop looking for an index.
  const expirationTimestamp = anchorBlockHeader.globalVariables.timestamp + BigInt(MAX_TX_LIFETIME);
  await taggingStore.reserveIndex(secret, index, expirationTimestamp, changeSetId);
  taggingIndexCache?.setLastUsedIndex(secret, index);

  return { index, expirationTimestamp };
}
