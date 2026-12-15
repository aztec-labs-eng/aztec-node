import type { BlockNumber } from '@aztec-labs/foundation/branded-types';
import { times } from '@aztec-labs/foundation/collection';
import { allToCompletion } from '@aztec-labs/foundation/promise';
import { isDefined } from '@aztec-labs/foundation/types';
import type { AztecNode } from '@aztec-labs/stdlib/interfaces/client';
import type { LogResult, MessagingSecret } from '@aztec-labs/stdlib/logs';
import { OnchainDeliveryMode } from '@aztec-labs/stdlib/logs';
import type { BlockHeader } from '@aztec-labs/stdlib/tx';

import type { ChangeSetId } from '../../storage/staged_write_coordinator.js';
import type { RecipientTaggingStore } from '../../storage/tagging_store/recipient_tagging_store.js';
import {
  INITIAL_CONSTRAINED_PROBE_LEN,
  UNFINALIZED_TAGGING_INDEXES_WINDOW_LEN,
  unfinalizedTaggingIndexesWindowEnd,
} from '../constants.js';
import { type LogQueryAnchor, getAllPrivateLogsByTags } from '../get_all_logs_by_tags.js';
import type { SiloedTagCache } from '../siloed_tag_cache.js';
import { findHighestIndexes } from './utils/find_highest_indexes.js';

/**
 * Fetches and syncs tagged private logs for multiple sender-recipient pairs, batching tag queries across all secrets
 * into shared RPC calls. Handles both constrained and unconstrained secrets, which differ in their scan strategy
 * but share the same batching infrastructure. Each log is returned with the secret whose tag found it.
 *
 * # Unconstrained secrets
 *
 * For each unconstrained secret we sync logs that correspond to the tagging index range
 * (highestAgedIndex, highestFinalizedIndex + WINDOW_LEN]
 *
 * highestAgedIndex is the highest index that was used in a tx that is included in a block at least
 *                  `MAX_TX_LIFETIME` seconds ago.
 * highestFinalizedIndex is the highest index that was used in a tx that is included in a finalized block.
 *
 * "(" denotes an open end of the range - the index is not included in the range.
 * "]" denotes a closed end of the range - the index is included in the range.
 *
 * ## Explanation of highestAgedIndex
 *
 * highestAgedIndex is chosen such that for all tagging indexes `i <= highestAgedIndex` we know that no new logs can
 * ever appear.
 *
 * This relies on the "maximum inclusion timestamp" rule enforced by the kernel and rollup circuits:
 * - a transaction's maximum inclusion timestamp is at most `MAX_TX_LIFETIME` seconds after
 *   the timestamp of its anchor block; and
 * - a rollup only includes transactions whose inclusion timestamp is >= the L2 block's timestamp.
 *
 * Suppose some device used index `I` in a transaction anchored to block `B_N` at time `N`, and that block is now at
 * least `MAX_TX_LIFETIME` seconds in the past. Then there is no possibility of any *other* device
 * trying to use an index <= `I` while anchoring to a *newer* block than `B_N` because if we were anchoring to
 * a newer block than `B_N` then we would already have seen the log with index `I` and hence the device would have
 * chosen a larger index.
 *    If that *other* device would anchor to a block older than `B_N` then that tx could never be included in a block
 * because it would already have been expired.
 *
 * An index can also be reserved for a transaction that another party proves. It must be included at most
 * `MAX_TX_LIFETIME` seconds after the timestamp of the block the index was reserved at, so the same reasoning applies
 * with that block in place of the anchor block.
 *
 * Therefore, once we see that index `I` has been used in a block that is at least `MAX_TX_LIFETIME`
 * seconds old, we can safely stop syncing logs for all indexes <= `I` and set highestAgedIndex = `I`.
 *
 * ## Explanation of the upper bound `highestFinalizedIndex + WINDOW_LEN`
 *
 * When a sender chooses a tagging index, they will select an index that is at most `WINDOW_LEN` greater than
 * the highest finalized index. If that index was already used, they will throw an error. For this reason we
 * don't have to look further than `highestFinalizedIndex + WINDOW_LEN`.
 *
 * # Constrained secrets
 *
 * Constrained delivery enforces a contiguous index sequence (each send proves its predecessor's nullifier, back to the
 * send at index 0 that anchors the secret), so indexes are used in order with no gaps. This means:
 * - The lower bound is `highestFinalizedIndex + 1`. The `highestAgedIndex` mechanism is unnecessary because
 *   the nullifier chain prevents out-of-order index usage: no device can fill in a lower index after a higher
 *   one is already on-chain.
 * - Because the sequence is gapless, the scan stops at the first missing index: that gap proves the sequence has
 *   ended and no further logs exist. We exploit this with a doubling first-miss probe (see
 *   `INITIAL_CONSTRAINED_PROBE_LEN` in ../constants.ts), so a
 *   steady-state sync with no new logs costs two tags instead of the whole window. The probe length is in-memory
 *   state scoped to one sync call, so every sync restarts at the initial probe.
 * - The upper bound is the same as unconstrained: `highestFinalizedIndex + WINDOW_LEN`. Advancing the probe is
 *   decoupled from persisting the finalized index, so unfinalized logs at the top of the run are still fetched
 *   while only the finalized prefix is persisted.
 *
 * # Batching across secrets
 *
 * Instead of running one RPC call per secret, we merge tags from all pending secrets (both constrained and
 * unconstrained) into a single flat array, make one batched `getAllPrivateLogsByTags` call (which internally
 * chunks at MAX_RPC_LEN), then split results back per secret using tracked offsets. Only secrets whose window
 * advanced are kept for the next iteration.
 *
 * # Scanning without persisting
 *
 * With `persistIndexes: false` the scan reads the stored indexes but writes none, and advances the windows in memory
 * only. It returns the same logs, and a later persisting sync still returns them too.
 */
export async function syncTaggedPrivateLogs(
  secrets: MessagingSecret[],
  aztecNode: AztecNode,
  taggingStore: RecipientTaggingStore,
  siloedTagCache: SiloedTagCache,
  anchorBlockHeader: BlockHeader,
  finalizedBlockNumber: BlockNumber,
  changeSetId: ChangeSetId,
  { persistIndexes = true }: { persistIndexes?: boolean } = {},
): Promise<LogWithMessagingSecret[]> {
  if (secrets.length === 0) {
    return [];
  }

  const anchor = await anchorBlockHeader.toBlockParameter();
  const currentTimestamp = anchorBlockHeader.globalVariables.timestamp;

  // Read stored indexes from the db and compute the initial [start, end) range for each secret
  let pending = await getIndexRangesForSecrets(secrets, taggingStore, changeSetId);
  const allLogs: LogWithMessagingSecret[] = [];

  while (pending.length > 0) {
    // Compute tags for all pending secrets and fetch logs in batched RPC calls
    const logsPerSecret = await fetchLogsForSecrets(pending, aztecNode, siloedTagCache, anchor);

    const nextRound = await allToCompletion(
      pending.map(async (pendingSecret, i) => {
        const logsFoundWithSecret = logsPerSecret[i];
        if (logsFoundWithSecret.length === 0) {
          // No logs found, no need to update indexes or advance window.
          return undefined;
        }

        allLogs.push(...logsFoundWithSecret.map(({ log }) => ({ log, messagingSecret: pendingSecret.secret })));

        // Persist new indexes. If the finalized index moved forward, the window advances
        // and we need another round for this secret.
        return pendingSecret.deliveryMode === OnchainDeliveryMode.CONSTRAINED
          ? await processConstrainedResults(
              pendingSecret,
              logsFoundWithSecret,
              taggingStore,
              currentTimestamp,
              finalizedBlockNumber,
              changeSetId,
              persistIndexes,
            )
          : await processUnconstrainedResults(
              pendingSecret,
              logsFoundWithSecret,
              taggingStore,
              currentTimestamp,
              finalizedBlockNumber,
              changeSetId,
              persistIndexes,
            );
      }),
    );

    pending = nextRound.filter(isDefined);
  }

  return allLogs;
}

/** A tagged private log, together with the messaging secret whose tag found it. */
export type LogWithMessagingSecret = {
  log: LogResult;
  messagingSecret: MessagingSecret;
};

/** Reads stored indexes for each secret and computes the initial index range to query. */
function getIndexRangesForSecrets(
  secrets: MessagingSecret[],
  taggingStore: RecipientTaggingStore,
  changeSetId: ChangeSetId,
): Promise<PendingSecret[]> {
  return allToCompletion(
    secrets.map(async (secret): Promise<PendingSecret> => {
      const currentHighestFinalizedIndex = await taggingStore.getHighestFinalizedIndex(secret, changeSetId);
      const boundEnd = unfinalizedTaggingIndexesWindowEnd(currentHighestFinalizedIndex);

      if (secret.deliveryMode === OnchainDeliveryMode.CONSTRAINED) {
        // Constrained streams are gapless and resume at the finalized index, so probe a small initial window and stop
        // at the first missing tag instead of always fetching the full window. The probe grows each round up to the
        // window cap.
        const start = currentHighestFinalizedIndex === undefined ? 0 : currentHighestFinalizedIndex + 1;
        return {
          deliveryMode: OnchainDeliveryMode.CONSTRAINED,
          secret,
          start,
          end: Math.min(boundEnd, start + INITIAL_CONSTRAINED_PROBE_LEN),
          boundEnd,
          probeLen: INITIAL_CONSTRAINED_PROBE_LEN,
        };
      }

      // Unconstrained secrets can have gaps, so they scan the whole window starting past the highest aged index.
      const highestAgedIndex = await taggingStore.getHighestAgedIndex(secret, changeSetId);
      const start = highestAgedIndex === undefined ? 0 : highestAgedIndex + 1;
      return { deliveryMode: OnchainDeliveryMode.UNCONSTRAINED, secret, start, end: boundEnd };
    }),
  );
}

/**
 * Computes siloed tags for all pending secrets' index ranges, fetches logs in one batched RPC call,
 * and returns the results grouped back per secret.
 */
async function fetchLogsForSecrets(
  pending: PendingSecret[],
  aztecNode: AztecNode,
  siloedTagCache: SiloedTagCache,
  anchor: LogQueryAnchor,
): Promise<LogWithIndex[][]> {
  // Determine the index range for each secret
  const indexesPerSecret = pending.map(({ start, end }) => times(end - start, i => start + i));

  // Compute siloed tags for all indexes
  const tagsPerSecret = await allToCompletion(
    pending.map(({ secret }, i) =>
      allToCompletion(indexesPerSecret[i].map(index => siloedTagCache.compute({ extendedSecret: secret, index }))),
    ),
  );

  const allTags = tagsPerSecret.flat();

  // getAllPrivateLogsByTags handles MAX_RPC_LEN chunking internally, and bounds the query at the anchor block so
  // logs from later blocks are never returned. Recipient sync builds `PendingTaggedLog` from each log's note hashes
  // and first nullifier, so we opt into effects.
  const allResults = await getAllPrivateLogsByTags(aztecNode, allTags, anchor, { includeEffects: true });

  // Split flat results back per secret using the known lengths
  const logsPerSecret: LogWithIndex[][] = [];
  let offset = 0;
  for (const indexes of indexesPerSecret) {
    const logsForSecret: LogWithIndex[] = [];
    for (let i = 0; i < indexes.length; i++) {
      for (const log of allResults[offset + i]) {
        logsForSecret.push({ log, taggingIndex: indexes[i] });
      }
    }
    logsPerSecret.push(logsForSecret);
    offset += indexes.length;
  }

  return logsPerSecret;
}

/**
 * Processes fetched logs for a constrained secret: persists the finalized index and advances the probe. See the
 * "# Constrained secrets" section above for why the scan stops at the first missing index. Only `highestFinalizedIndex`
 * is tracked (no aged index).
 */
async function processConstrainedResults(
  pending: PendingConstrained,
  logsWithIndexes: LogWithIndex[],
  taggingStore: RecipientTaggingStore,
  currentTimestamp: bigint,
  finalizedBlockNumber: BlockNumber,
  changeSetId: ChangeSetId,
  persistIndexes: boolean,
): Promise<PendingSecret | undefined> {
  // Find where the contiguous run of indexes ends; all logs in the batch fall within this prefix.
  const indexesWithLogs = new Set(logsWithIndexes.map(l => l.taggingIndex));
  let firstMissingIndex = pending.start;
  while (firstMissingIndex < pending.end && indexesWithLogs.has(firstMissingIndex)) {
    firstMissingIndex++;
  }

  // Persist the highest finalized index found. The nullifier for a constrained-delivery log is emitted in the same
  // transaction, guaranteeing the log cannot disappear once included, so we persist even when a gap stops the scan.
  // This lets the next sync round skip already-finalized indexes.
  const { highestFinalizedIndex } = findHighestIndexes(logsWithIndexes, currentTimestamp, finalizedBlockNumber);
  if (highestFinalizedIndex !== undefined && persistIndexes) {
    await taggingStore.updateHighestFinalizedIndex(pending.secret, highestFinalizedIndex, changeSetId);
  }

  // Advancing the probe is decoupled from persisting the finalized index: keep scanning as long as the probe was
  // entirely hits (no gap) and there is room before the protocol bound, even if none of those hits is finalized yet.
  // Gating this on finalization would drop logs in unfinalized blocks, which sit at the top of the contiguous run.
  // The bound re-anchors to any finalized index found this round.
  const probeFullyConsumed = firstMissingIndex >= pending.end;
  const boundEnd =
    highestFinalizedIndex !== undefined
      ? Math.max(pending.boundEnd, unfinalizedTaggingIndexesWindowEnd(highestFinalizedIndex))
      : pending.boundEnd;

  // Double the probe each round, capped at the window (see INITIAL_CONSTRAINED_PROBE_LEN in ../constants.ts).
  // The queried range is already bounded by boundEnd (a probe can never reach
  // more than WINDOW_LEN past the finalized frontier); this cap just keeps the stored length from growing unbounded
  // once the probe saturates the window.
  const nextProbeLen = Math.min(pending.probeLen * 2, UNFINALIZED_TAGGING_INDEXES_WINDOW_LEN);

  if (probeFullyConsumed && pending.end < boundEnd) {
    return {
      deliveryMode: OnchainDeliveryMode.CONSTRAINED,
      secret: pending.secret,
      start: pending.end,
      end: Math.min(boundEnd, pending.end + nextProbeLen),
      boundEnd,
      probeLen: nextProbeLen,
    };
  }

  return undefined;
}

/**
 * Processes a single unconstrained secret's fetched logs: updates stored indexes and returns a new PendingSecret
 * if the window needs to advance, or undefined if this secret is done.
 */
async function processUnconstrainedResults(
  pending: PendingUnconstrained,
  logsWithIndexes: LogWithIndex[],
  taggingStore: RecipientTaggingStore,
  currentTimestamp: bigint,
  finalizedBlockNumber: BlockNumber,
  changeSetId: ChangeSetId,
  persistIndexes: boolean,
): Promise<PendingSecret | undefined> {
  const { highestAgedIndex, highestFinalizedIndex } = findHighestIndexes(
    logsWithIndexes,
    currentTimestamp,
    finalizedBlockNumber,
  );

  // Store updates in data provider and update local variables
  if (highestAgedIndex !== undefined && persistIndexes) {
    await taggingStore.updateHighestAgedIndex(pending.secret, highestAgedIndex, changeSetId);
  }

  if (highestFinalizedIndex === undefined) {
    // We have not found a new highest finalized index, so there is no need to move the window forward.
    return undefined;
  }

  if (highestAgedIndex !== undefined && highestAgedIndex > highestFinalizedIndex) {
    // This is just a sanity check as this should never happen.
    throw new Error(
      `Highest aged index (${highestAgedIndex}) must not exceed highest finalized index (${highestFinalizedIndex})`,
    );
  }

  if (persistIndexes) {
    await taggingStore.updateHighestFinalizedIndex(pending.secret, highestFinalizedIndex, changeSetId);
  }

  // For the next iteration we want to look only at indexes for which we have not yet fetched logs while
  // ensuring that we do not look further than WINDOW_LEN ahead of the highest finalized index.
  const end = unfinalizedTaggingIndexesWindowEnd(highestFinalizedIndex);
  return {
    deliveryMode: OnchainDeliveryMode.UNCONSTRAINED,
    secret: pending.secret,
    start: pending.end,
    end,
  };
}

/** Working scan state common to both delivery modes: the half-open [start, end) tag-index range to query this round. */
type PendingSecretBase = {
  secret: MessagingSecret;
  start: number;
  end: number;
};

/** Constrained scan state, carrying the doubling-probe bookkeeping that only the gapless constrained scan uses. */
type PendingConstrained = PendingSecretBase & {
  deliveryMode: typeof OnchainDeliveryMode.CONSTRAINED;
  // Exclusive upper bound on the indexes this secret may probe this sync, from `unfinalizedTaggingIndexesWindowEnd`:
  // the protocol bound on how far ahead of finalized a log can sit. `end` grows toward it each round.
  boundEnd: number;
  // Intended probe length for the round that produced `end`. The queried span can be smaller when boundEnd caps it.
  probeLen: number;
};

/** Unconstrained scan state: a plain window with no probe bookkeeping, since the scan always covers the full window. */
type PendingUnconstrained = PendingSecretBase & {
  deliveryMode: typeof OnchainDeliveryMode.UNCONSTRAINED;
};

type PendingSecret = PendingConstrained | PendingUnconstrained;

type LogWithIndex = {
  log: LogResult;
  taggingIndex: number;
};
