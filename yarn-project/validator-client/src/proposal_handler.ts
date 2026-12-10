import type { Archiver } from '@aztec-labs/archiver';
import type { BlobClientInterface } from '@aztec-labs/blob-client/client';
import { type Blob, encodeCheckpointBlobDataFromBlocks, getBlobsPerL1Block } from '@aztec-labs/blob-lib';
import {
  INITIAL_L2_BLOCK_NUM,
  MAX_BLOCKS_PER_CHECKPOINT,
  MAX_L1_TO_L2_MSGS_PER_BLOCK,
  MAX_L1_TO_L2_MSGS_PER_CHECKPOINT,
} from '@aztec-labs/constants';
import type { EpochCache } from '@aztec-labs/epoch-cache';
import { validateFeeAssetPriceModifier } from '@aztec-labs/ethereum/contracts';
import {
  BlockNumber,
  CheckpointNumber,
  type CheckpointProposalHash,
  SlotNumber,
} from '@aztec-labs/foundation/branded-types';
import { LruMap, pick } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { TimeoutError } from '@aztec-labs/foundation/error';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { FifoSet } from '@aztec-labs/foundation/fifo-set';
import type { LogData } from '@aztec-labs/foundation/log';
import { createLogger } from '@aztec-labs/foundation/log';
import { retryUntil } from '@aztec-labs/foundation/retry';
import { DateProvider, Timer, execWithSignal, executeTimeout } from '@aztec-labs/foundation/timer';
import { isErrorClass } from '@aztec-labs/foundation/types';
import type { P2P, PeerId } from '@aztec-labs/p2p';
import { AvmProcessDiedError } from '@aztec-labs/simulator/server';
import type { BlockData, BlockHash, L2Block, L2BlockId, L2BlockSink, L2BlockSource } from '@aztec-labs/stdlib/block';
import type { Checkpoint, CheckpointReexecutionTracker, ReexecutionOutcome } from '@aztec-labs/stdlib/checkpoint';
import {
  getPreviousCheckpointInboxRollingHash,
  getPreviousCheckpointOutHashes,
  validateCheckpoint,
} from '@aztec-labs/stdlib/checkpoint';
import { getEpochAtSlot } from '@aztec-labs/stdlib/epoch-helpers';
import { Gas, type GasFees } from '@aztec-labs/stdlib/gas';
import type {
  ITxProvider,
  MerkleTreeWriteOperations,
  ValidatorClientFullConfig,
  WorldStateSynchronizer,
} from '@aztec-labs/stdlib/interfaces/server';
import { type L1ToL2MessageSource, accumulateCheckpointOutHashes } from '@aztec-labs/stdlib/messaging';
import type {
  BlockProposal,
  CheckpointAttestation,
  CheckpointProposalCore,
  ValidatedBlockProposal,
  ValidatedCheckpointProposalCore,
} from '@aztec-labs/stdlib/p2p';
import type { ConsensusTimetable } from '@aztec-labs/stdlib/timetable';
import { MerkleTreeId } from '@aztec-labs/stdlib/trees';
import type { BlockHeader, CheckpointGlobalVariables, FailedTx, Tx, TxHash } from '@aztec-labs/stdlib/tx';
import {
  InvalidBlockProposalTxsError,
  ReExFailedTxsError,
  ReExInitialStateMismatchError,
  ReExStateMismatchError,
  ReExTimeoutError,
  TransactionsNotAvailableError,
} from '@aztec-labs/stdlib/validators';
import { type TelemetryClient, type Tracer, getTelemetryClient } from '@aztec-labs/telemetry-client';

import type { FullNodeCheckpointsBuilder } from './checkpoint_builder.js';
import {
  type InboxEndpointCheckResult,
  type InboxEndpointReader,
  checkInboxEndpoint,
} from './checkpoint_endpoint_check.js';
import { warnCommitteeNotStable } from './committee_not_stable.js';
import { type InvalidBlockVerdict, checkpointCommitsToRejectedBlock } from './invalid_checkpoint_evidence.js';
import type { ValidatorMetrics } from './metrics.js';
import {
  type StreamingBlockCheckReason,
  type StreamingBlockCheckResult,
  type StreamingBlockMetadataCheckResult,
  checkStreamingBlockProposalMetadata,
  isRetryableStreamingBlockCheckReason,
  readStreamingBlockBundle,
} from './streaming_inbox_checks.js';

export type BlockProposalValidationFailureReason =
  | 'invalid_signature'
  | 'invalid_proposal'
  | 'parent_block_not_found'
  // The parent was found, but pruned from the local chain before validation finished, so a verdict read off the
  // local chain may describe other blocks than the ones the proposal builds on. Never proposer misconduct.
  | 'parent_block_pruned_during_validation'
  | 'parent_block_wrong_slot'
  // Streaming Inbox per-block acceptance failures.
  | StreamingBlockCheckReason
  | 'global_variables_mismatch'
  // The gas fees of a checkpoint's first block differ from the price this node read from L1 for that checkpoint.
  | 'gas_fees_mismatch'
  // This node could not read the L1 price of the checkpoint a first block opens before the attestation deadline.
  | 'gas_fees_unavailable'
  | 'block_number_already_exists'
  | 'txs_not_available'
  | 'duplicate_txs'
  | 'invalid_embedded_txs'
  | 'state_mismatch'
  | 'failed_txs'
  | 'initial_state_mismatch'
  | 'timeout'
  // This node's AVM simulator process died while re-executing, so re-execution reached no verdict on the block.
  | 'simulator_failure'
  | 'block_proposal_beyond_checkpoint'
  | 'checkpoint_proposal_equivocation'
  | 'unknown_error';

type ReexecuteTransactionsResult = {
  block: L2Block;
  failedTxs: FailedTx[];
  reexecutionTimeMs: number;
  totalManaUsed: number;
};

export type BlockProposalValidationSuccessResult = {
  isValid: true;
  blockNumber: BlockNumber;
  reexecutionResult?: ReexecuteTransactionsResult;
};

export type BlockProposalValidationFailureResult = {
  isValid: false;
  reason: BlockProposalValidationFailureReason;
  blockNumber?: BlockNumber;
  reexecutionResult?: ReexecuteTransactionsResult;
  // Set only for an archive-only state_mismatch (the re-executed header matched, the claimed archive did not), which
  // binds only when the block is the committed sequence's last and its wrong archive is the signed one. Every other
  // header-committing reason is bound by HEADER_BOUND_BLOCK_REASONS without a per-result flag. See recordVerdictIfBound
  // and checkpointCommitsToRejectedBlock.
  headerBoundVerdict?: { headerMismatch: boolean; archiveMismatch: boolean };
};

export type BlockProposalValidationResult = BlockProposalValidationSuccessResult | BlockProposalValidationFailureResult;

export type CheckpointProposalValidationFailureReason =
  | 'invalid_signature'
  | 'invalid_fee_asset_price_modifier'
  | 'last_block_not_found'
  // The checkpoint's last block was found, but pruned from the local chain before validation finished, so a verdict
  // read off the local chain may describe other blocks than the ones the proposal builds on. Never proposer misconduct.
  | 'last_block_pruned_during_validation'
  | 'block_fetch_error'
  | 'world_state_not_synced'
  | 'checkpoint_already_published'
  | 'last_block_archive_mismatch'
  | 'too_many_blocks_in_checkpoint'
  | 'initial_archive_mismatch'
  // The header's lastArchiveRoot is not the archive the checkpoint's first block builds on.
  | 'last_archive_root_mismatch'
  | 'checkpoint_header_mismatch'
  | 'archive_mismatch'
  | 'out_hash_mismatch'
  // Streaming Inbox: this node's Inbox view cannot confirm, or disagrees with, the message prefix the checkpoint
  // consumed. Local-view outcomes, never proposer misconduct.
  | 'inbox_prefix_unavailable'
  | 'inbox_prefix_mismatch'
  // Streaming Inbox: the position the checkpoint finishes at was not confirmed as a live Inbox bucket endpoint.
  // Both describe the L1 view this node read, never proposer misconduct.
  | 'inbox_endpoint_unavailable'
  | 'inbox_endpoint_mismatch'
  | 'checkpoint_validation_failed';

/** The two outcomes of the live Inbox endpoint gate, both of which describe an L1 view rather than a proposer. */
type CheckpointEndpointReason = Extract<
  CheckpointProposalValidationFailureReason,
  'inbox_endpoint_unavailable' | 'inbox_endpoint_mismatch'
>;

/** The streaming-Inbox reasons a checkpoint proposal can fail on; both are retried through a bounded local sync. */
type CheckpointInboxPrefixReason = Extract<
  CheckpointProposalValidationFailureReason,
  'inbox_prefix_unavailable' | 'inbox_prefix_mismatch'
>;

/** The L1-to-L2 messages a checkpoint consumed, read and authenticated against its header, or why they were not. */
type CheckpointConsumedMessagesResult =
  | { accepted: true; messages: Fr[] }
  | { accepted: false; reason: CheckpointInboxPrefixReason };

/** Whether a streaming-Inbox block check was rejected for a local-view reason that a forced archiver sync may clear. */
function isRetryableStreamingBlockRejection<T extends StreamingBlockMetadataCheckResult | StreamingBlockCheckResult>(
  result: T,
): result is Extract<T, { accepted: false }> {
  return !result.accepted && isRetryableStreamingBlockCheckReason(result.reason);
}

/**
 * Maps an archiver insert rejection to the matching per-block validation reason, or undefined when the error is not
 * an Inbox prefix rejection and must keep propagating.
 *
 * Matched on the error name rather than with `instanceof`, because the archiver package is only a dev dependency
 * here: the validator talks to its archiver through the `L2BlockSink` interface and must not take a runtime
 * dependency on the implementation to classify its errors. Every reason returned here is a local-view disagreement,
 * so none is in {@link SLASHABLE_BLOCK_PROPOSAL_VALIDATION_RESULT}.
 */
function getInboxPrefixInsertFailureReason(err: unknown): StreamingBlockCheckReason | undefined {
  if (!(err instanceof Error)) {
    return undefined;
  }
  switch (err.name) {
    case 'InboxPrefixMismatchError':
      return 'inbox_prefix_mismatch';
    case 'InboxPrefixNotSyncedError':
    case 'ProposedBlockParentNotFoundError':
      return 'inbox_prefix_unavailable';
    // An insert-time consumption rewind means an L1 reorg landed between the deterministic metadata check (which
    // already passed) and the insert, so it is a local-view disagreement, not proposer misconduct. Report it as the
    // non-slashable prefix mismatch; the deterministic metadata check remains the only slashing evidence for a rewind.
    case 'InboxConsumptionRewindsError':
      return 'inbox_prefix_mismatch';
    default:
      return undefined;
  }
}

/**
 * Mapping from a checkpoint-proposal validation failure reason to the tracker outcome that
 * `handleCheckpointProposal` should record. `undefined` means do not record (signature
 * couldn't be verified, or the checkpoint is already on L1 so the question is moot).
 */
/* eslint-disable camelcase */
const CHECKPOINT_VALIDATION_REASON_TO_OUTCOME: Record<
  CheckpointProposalValidationFailureReason,
  ReexecutionOutcome | undefined
> = {
  invalid_signature: undefined,
  invalid_fee_asset_price_modifier: 'invalid',
  checkpoint_already_published: undefined,
  last_block_not_found: 'unvalidated',
  last_block_pruned_during_validation: 'unvalidated',
  block_fetch_error: 'unvalidated',
  world_state_not_synced: 'unvalidated',
  initial_archive_mismatch: 'unvalidated',
  last_archive_root_mismatch: 'invalid',
  last_block_archive_mismatch: 'invalid',
  too_many_blocks_in_checkpoint: 'invalid',
  checkpoint_header_mismatch: 'invalid',
  archive_mismatch: 'invalid',
  out_hash_mismatch: 'invalid',
  // Not proposer misbehavior: this node's Inbox view could not confirm the consumed prefix, or disagrees with it.
  inbox_prefix_unavailable: 'unvalidated',
  inbox_prefix_mismatch: 'unvalidated',
  // An endpoint this node could not confirm is its own failure to check, not the proposer's to answer for: the
  // bucket ring, the local provider and L1 itself all move independently of the moment the checkpoint was signed.
  inbox_endpoint_unavailable: 'unvalidated',
  inbox_endpoint_mismatch: 'unvalidated',
  checkpoint_validation_failed: 'invalid',
};

export type CheckpointProposalValidationSuccessResult = {
  isValid: true;
  checkpointNumber: CheckpointNumber;
};

export type CheckpointProposalValidationFailureResult = {
  isValid: false;
  reason: CheckpointProposalValidationFailureReason;
  checkpointNumber?: CheckpointNumber;
};

export type CheckpointProposalValidationResult =
  | CheckpointProposalValidationSuccessResult
  | CheckpointProposalValidationFailureResult;

export type CheckpointProposalValidationFailureCallback = (
  proposal: CheckpointProposalCore,
  result: CheckpointProposalValidationFailureResult,
  proposalInfo: LogData,
) => void | Promise<void>;

/** The blocks of a checkpoint proposal's slot, read in one go, and the index of the block carrying the signed archive. */
type CheckpointBlocksSnapshot = { blocks: L2Block[]; lastBlockIndex: number };

/** A checkpoint proposal's blocks, from one snapshot of its slot ending at the block carrying the signed archive. */
type LocatedCheckpointBlocks = {
  blocks: L2Block[];
  firstBlock: L2Block;
  /** The first block's checkpoint number, which every failure after the blocks are located reports. */
  checkpointNumber: CheckpointNumber;
  /** Blocks of the same slot this node already stored after the one carrying the signed archive. */
  laterBlockNumbers: BlockNumber[];
};

/** Everything the checkpoint rebuild consumes besides the fork: the arguments `openCheckpoint` takes. */
type CheckpointRebuildInputs = LocatedCheckpointBlocks & {
  constants: CheckpointGlobalVariables;
  l1ToL2Messages: Fr[];
  previousCheckpointOutHashes: Fr[];
  previousInboxRollingHash: Fr;
};

/** Distinguishes a checkpoint validation stage's failure result from the value it otherwise produces. */
function isCheckpointValidationFailure<T extends object>(
  result: T | CheckpointProposalValidationFailureResult,
): result is CheckpointProposalValidationFailureResult {
  return 'isValid' in result && result.isValid === false;
}

type CheckpointComputationResult =
  | { checkpointNumber: CheckpointNumber; reason?: undefined }
  | { checkpointNumber?: undefined; reason: 'invalid_proposal' | 'global_variables_mismatch' };

/** A block proposal's log context, completed with its block and checkpoint numbers as validation resolves them. */
type BlockProposalLogInfo = LogData & { blockNumber?: BlockNumber; checkpointNumber?: CheckpointNumber };

type BlockProposalSlotValidationResult =
  | { isValid: true }
  | { isValid: false; reason: 'block_proposal_beyond_checkpoint' | 'checkpoint_proposal_equivocation' };

const MAX_TRACKED_INVALID_PROPOSAL_SLOTS = 1000;

/**
 * How long the live Inbox endpoint gate keeps re-reading L1 before giving up, how short that window may be
 * squeezed by a slot whose attestation deadline is nearly gone, and how long it waits between attempts.
 *
 * A provider trailing the head by a block or two catches up within a read or two; waiting longer only multiplies
 * RPC load for an answer the slot no longer has room for. The floor exists because a proposal whose blocks are all
 * local still validates after the deadline has passed, and that one attempt has to be allowed to happen — bounded,
 * so a read that never settles cannot hold the local operation open either way.
 */
const INBOX_ENDPOINT_CHECK_WINDOW_MS = 2_000;
const INBOX_ENDPOINT_CHECK_MIN_WINDOW_MS = 1_000;
const INBOX_ENDPOINT_CHECK_INTERVAL_S = 0.5;

/**
 * Splits an endpoint check failure into a view this node could not read and one that answered but did not show the
 * signed position ending a live bucket, so the two stay apart in diagnostics. Neither is attributed to the
 * proposer, and an absent result (the window closed before any attempt settled) counts as unread.
 */
function describeEndpointFailure(result: InboxEndpointCheckResult | undefined): {
  reason: CheckpointEndpointReason;
  context: LogData;
} {
  if (result === undefined || result.verified) {
    return { reason: 'inbox_endpoint_unavailable', context: {} };
  }
  if (result.reason === 'unreadable') {
    return {
      reason: 'inbox_endpoint_unavailable',
      context: { endpointReason: result.reason, l1BlockNumber: result.l1BlockNumber, err: String(result.err) },
    };
  }
  return {
    reason: 'inbox_endpoint_mismatch',
    context: {
      endpointReason: result.reason,
      endpointTotal: result.endpointTotal,
      l1BlockNumber: result.l1BlockNumber,
    },
  };
}

/**
 * One block proposal's identity, as every observation below reports it.
 *
 * `blockHash` is the proposal's own signed header hash, which is what an e2e test holds from the proposer side: a
 * slot alone cannot distinguish the stale block from the replacement built for the same slot.
 */
export type ObservedBlockProposal = {
  slot: SlotNumber;
  blockHash: BlockHash;
  proposer: EthAddress;
};

/**
 * Optional in-process observations of a node's block-proposal handling, injected through the node factory and never
 * part of the serialized configuration, so they are unreachable over RPC and absent from every production path that
 * does not pass them. They report; they never change a verdict, and they are called synchronously so they cannot
 * add latency to the validation window.
 */
export type BlockProposalObservers = {
  /**
   * The *first* Inbox metadata comparison for a proposal, before any local-sync retry. The completed decision alone
   * cannot show this happened: the metadata helper retries a local-view mismatch until its deadline, so a proposal
   * rejected for a prefix mismatch and one accepted after a sync look the same from the outcome.
   */
  onFirstInboxMetadataCheck?: (
    event: ObservedBlockProposal & { accepted: boolean; reason?: StreamingBlockCheckReason },
  ) => void;
  /**
   * A node's completed decision on a block proposal, after classification and any slashing side effect has run.
   *
   * `accepted` is the node's real answer, not just the validation verdict: an open escape hatch rejects a proposal
   * that validated, and `escapeHatchOpen` says which of the two happened. `slashable` is the production
   * classification ({@link SLASHABLE_BLOCK_PROPOSAL_VALIDATION_RESULT}), not a second table kept for tests.
   */
  onBlockProposalDecision?: (
    event: ObservedBlockProposal & {
      accepted: boolean;
      reason?: BlockProposalValidationFailureReason;
      slashable: boolean;
      escapeHatchOpen: boolean;
    },
  ) => void;
};

/**
 * Prices, from this node's own L1 view, the checkpoint that a block proposal opens. Every block of a checkpoint carries
 * the checkpoint's gas fees, and L1 accepts the checkpoint only if they equal the price it computes when the checkpoint
 * is published, so the first block's fees are checked against this price rather than taken from the proposal.
 */
export interface CheckpointOpeningFeeSource {
  /**
   * The gas fees the first block of a checkpoint at `slot` must carry when it builds on `parent`, priced the way the
   * proposer prices them. Undefined when this node's local view cannot produce that exact price yet, for example
   * because its proposed chain does not end at `parent`; a later archiver sync may change that. Throws when reading
   * the price from L1 fails.
   */
  getCheckpointOpeningGasFees(slot: SlotNumber, parent: L2BlockId): Promise<GasFees | undefined>;
}

/**
 * Least time the first-block fee check is given to read the L1 price, even when the attestation deadline is closer or
 * has passed: a block whose other inputs are all local still validates after the deadline, and a price the fee source
 * already holds answers at once. Bounded so that a stalled L1 read cannot hold the proposal open either way.
 */
const FIRST_BLOCK_FEE_MIN_WAIT_MS = 1_000;

/**
 * Block-proposal validation failures classified by whether they constitute a slashable invalid-block offense.
 * A `Record` over the whole reason union, not a plain array, so a newly added reason - in particular one that reaches
 * `BlockProposalValidationFailureReason` through `StreamingBlockCheckReason` - fails to compile until it is classified
 * here, the way {@link SLASHABLE_CHECKPOINT_PROPOSAL_VALIDATION_RESULT} already does for checkpoints.
 */
export const SLASHABLE_BLOCK_PROPOSAL_VALIDATION_RESULT: Record<BlockProposalValidationFailureReason, boolean> = {
  // enabled: deterministic offenses computed from the block's own content, so every honest node rejects them.
  ['invalid_proposal']: true,
  ['state_mismatch']: true,
  ['failed_txs']: true,
  ['global_variables_mismatch']: true,
  ['parent_block_wrong_slot']: true,
  ['duplicate_txs']: true,
  ['invalid_embedded_txs']: true,
  // Deterministic streaming-Inbox violations: computed from the block's own content by the metadata check, so a
  // reject is the proposer's fault.
  ['consumption_moves_backwards']: true,
  ['bundle_over_block_cap']: true,
  ['checkpoint_over_msg_cap']: true,

  // disabled: local-view disagreements, timeouts, and this node's own inability to check - never proposer misconduct.
  ['invalid_signature']: false,
  ['parent_block_not_found']: false,
  // A parent found once but pruned mid-validation; the verdict may describe another chain, not proposer misconduct.
  ['parent_block_pruned_during_validation']: false,
  // The local-view streaming reasons: a trailing archiver or an unfollowed reorg, including an insert-time
  // consumption rewind reported as inbox_prefix_mismatch.
  ['inbox_prefix_unavailable']: false,
  ['inbox_prefix_mismatch']: false,
  // Not slashable: the price is this node's own L1 read, so a mismatch may come from a view that differs from the
  // proposer's rather than from the proposer, and an unavailable price is this node's own inability to check.
  ['gas_fees_mismatch']: false,
  ['gas_fees_unavailable']: false,
  ['block_number_already_exists']: false,
  ['txs_not_available']: false,
  ['initial_state_mismatch']: false,
  ['timeout']: false,
  ['simulator_failure']: false,
  ['block_proposal_beyond_checkpoint']: false,
  // Equivocation has its own offense path (markProposalEquivocation), so it is not a slashable invalid-block reason.
  ['checkpoint_proposal_equivocation']: false,
  ['unknown_error']: false,
};

/**
 * Slashable block-proposal rejections that always invalidate the block the signed header commits to, so a checkpoint
 * whose committed sequence contains that header is bound to it by header membership. Only rejections that follow from
 * the signed header and its parent are listed: the embedded-tx-body reasons (invalid_embedded_txs, failed_txs,
 * duplicate_txs) are excluded because those tx bodies sit outside both the header and the checkpoint's signed payload,
 * so a node that rejects for one of them cannot prove the checkpoint invalid to its honest signers.
 *
 * Rejections that depend on the proposal's indexWithinCheckpoint are excluded too: the index is signed in the block
 * proposal but not committed to by the checkpoint, so a proposer can re-sign a valid header under a wrong index, get it
 * rejected, and then commit the same header at its true index in a valid checkpoint. That covers the invalid_proposal
 * slot checks (which check applies is chosen by the index) and checkpoint_over_msg_cap (the index picks the
 * checkpoint's starting message count). global_variables_mismatch stays: it needs the header's slot to equal its
 * parent's, which no index makes valid. state_mismatch is not listed: a re-executed header mismatch depends on the
 * proposal's tx list, which the checkpoint does not sign; only its archive-only form binds, through a per-result
 * headerBoundVerdict. See recordVerdictIfBound.
 */
const HEADER_BOUND_BLOCK_REASONS: ReadonlySet<BlockProposalValidationFailureReason> = new Set([
  'parent_block_wrong_slot',
  'global_variables_mismatch',
  'consumption_moves_backwards',
  'bundle_over_block_cap',
]);

/** Checkpoint-proposal validation failures that constitute a slashable invalid-checkpoint offense. */
export const SLASHABLE_CHECKPOINT_PROPOSAL_VALIDATION_RESULT: Record<
  CheckpointProposalValidationFailureReason,
  boolean
> = {
  // enabled
  ['invalid_fee_asset_price_modifier']: true,
  ['checkpoint_header_mismatch']: true,
  // An unprovable header: the checkpoint circuit derives lastArchiveRoot from the first block's lastArchive.
  ['last_archive_root_mismatch']: true,
  // These late mismatches should normally be caught by earlier checks, but if reached after validating the local
  // checkpoint inputs, the proposer-signed payload disagrees with deterministic recomputation.
  ['archive_mismatch']: true,
  ['out_hash_mismatch']: true,
  ['too_many_blocks_in_checkpoint']: true,
  ['checkpoint_validation_failed']: true,
  ['last_block_archive_mismatch']: true,

  // disabled
  // Streaming Inbox: this node's Inbox view could not confirm the checkpoint's consumed message prefix, or disagrees
  // with it. Both are local-view outcomes (a trailing archiver, or a reorg this node has not followed yet), not a
  // proposer offense, even when they persist through the attestation deadline.
  ['inbox_prefix_unavailable']: false,
  ['inbox_prefix_mismatch']: false,
  // The final consumed position was not confirmed as a live Inbox bucket endpoint. An unreadable or trailing L1
  // view, and a ring that moved after the proposal was signed, look the same from here, and none of them is
  // evidence that the proposer signed a position that was never an endpoint.
  ['inbox_endpoint_unavailable']: false,
  ['inbox_endpoint_mismatch']: false,
  ['invalid_signature']: false,
  ['last_block_not_found']: false,
  // The local chain was pruned under the validation, so a slashable verdict may describe blocks of another chain.
  ['last_block_pruned_during_validation']: false,
  ['block_fetch_error']: false,
  ['world_state_not_synced']: false,
  // World state forked off the chain of the local archiver blocks being rebuilt (e.g. a reorg racing the fork), not
  // a proposer offense (mirrors the block path's initial_state_mismatch).
  ['initial_archive_mismatch']: false,
  ['checkpoint_already_published']: false,
};

/** Whether a block-proposal validation result is a rejection for a slashable reason. */
function isSlashableBlockProposalResult(
  result: BlockProposalValidationResult,
): result is BlockProposalValidationFailureResult {
  return !result.isValid && SLASHABLE_BLOCK_PROPOSAL_VALIDATION_RESULT[result.reason];
}

/** Whether a checkpoint-proposal validation result is a rejection for a slashable reason. */
function isSlashableCheckpointProposalResult(
  result: CheckpointProposalValidationResult,
): result is CheckpointProposalValidationFailureResult {
  return !result.isValid && SLASHABLE_CHECKPOINT_PROPOSAL_VALIDATION_RESULT[result.reason];
}

/**
 * Whether a checkpoint-proposal rejection is evidence against the attesters of its payload, not only its proposer.
 * last_block_archive_mismatch is not: this node already holds later blocks of the slot, and an attester that had not
 * received them yet would rightly find the same payload valid.
 */
function accusesCheckpointAttesters(
  result: CheckpointProposalValidationResult,
): result is CheckpointProposalValidationFailureResult {
  return isSlashableCheckpointProposalResult(result) && result.reason !== 'last_block_archive_mismatch';
}

/**
 * Handles block and checkpoint proposals for both validator and non-validator nodes. Also tracks which slots
 * had a slashable invalid proposal or a proposal equivocation, exposing them via the
 * `InvalidProposalSlotSource` interface consumed by the attested-invalid-proposal slashing watcher. The
 * tracking is populated as a side effect of validating/re-executing proposals, so any node that re-executes
 * proposals (the default) can serve it — not only validators.
 */
export class ProposalHandler {
  public readonly tracer: Tracer;

  /** Cached last checkpoint validation result to avoid double-validation on validator nodes.
   *  Keyed by signed-payload hash so two proposals at the same (slot, archive) but with a
   *  different `feeAssetPriceModifier` (or any other signed field) are validated independently. */
  private lastCheckpointValidationResult?: {
    payloadHash: CheckpointProposalHash;
    result: CheckpointProposalValidationResult;
  };

  /**
   * One confirmed live Inbox endpoint, handed from the all-nodes callback to the attestation callback that p2p
   * runs straight after it for the same signed payload, so the pair costs one endpoint sequence rather than two.
   *
   * Deliberately single-use and payload-keyed rather than a cache: a direct attestation, a different payload, a
   * later independent dispatch and a local prune that invalidated the verdict all have to ask L1 for themselves.
   */
  private confirmedInboxEndpoint?: { payloadHash: CheckpointProposalHash; finalTotalMsgCount: bigint };

  /** Archiver reference for setting proposed checkpoints (pipelining). Set via register(). */
  private archiver?: Pick<Archiver, 'addProposedCheckpoint' | 'getProposedCheckpointData'>;

  /** Returns current validator addresses for own-proposal detection. Set via register(). */
  private getOwnValidatorAddresses?: () => string[];

  /** P2P proposal pool access for deciding when retained proposals should block archiver processing. */
  private p2pClient?: Pick<P2P, 'getProposalsForSlot'>;

  private checkpointProposalValidationFailureCallback?: CheckpointProposalValidationFailureCallback;

  /** Slots at which a slashable invalid block or checkpoint proposal was observed. */
  private readonly slotsWithInvalidProposals = FifoSet.withLimit<SlotNumber>(MAX_TRACKED_INVALID_PROPOSAL_SLOTS);

  /** Slots at which a proposal equivocation was observed; suppresses attested-to-invalid-proposal slashing. */
  private readonly slotsWithProposalEquivocation = FifoSet.withLimit<SlotNumber>(MAX_TRACKED_INVALID_PROPOSAL_SLOTS);

  /**
   * Signed-payload hashes of CHECKPOINT proposals validated as slashably invalid, per slot. Kept
   * separate from slotsWithInvalidProposals (which also flags invalid BLOCK proposals) because an
   * invalid block must not make checkpoint attesters slashable: the watcher slashes only attesters
   * whose signed payload matches one of these hashes. Bounded to as many slots as slotsWithInvalidProposals (least
   * recently used slot evicted).
   */
  private readonly invalidCheckpointProposalHashesBySlot = new LruMap<SlotNumber, Set<CheckpointProposalHash>>(
    MAX_TRACKED_INVALID_PROPOSAL_SLOTS,
  );

  /**
   * Per-proposal verdicts for block proposals this node rejected for a payload-committing reason, per slot. Read when
   * a checkpoint bails at last_block_not_found, to decide whether it commits to one of those rejected blocks (see
   * checkpointCommitsToRejectedBlock). Bounded like invalidCheckpointProposalHashesBySlot (least recently used slot
   * evicted).
   */
  private readonly invalidBlockVerdictsBySlot = new LruMap<SlotNumber, InvalidBlockVerdict[]>(
    MAX_TRACKED_INVALID_PROPOSAL_SLOTS,
  );

  constructor(
    private checkpointsBuilder: FullNodeCheckpointsBuilder,
    private worldState: WorldStateSynchronizer,
    private blockSource: L2BlockSource & L2BlockSink,
    private l1ToL2MessageSource: L1ToL2MessageSource,
    private inbox: InboxEndpointReader,
    private txProvider: ITxProvider,
    private epochCache: EpochCache,
    private timetable: ConsensusTimetable,
    private config: ValidatorClientFullConfig,
    private blobClient: BlobClientInterface,
    private reexecutionTracker: CheckpointReexecutionTracker,
    private checkpointFeeSource: CheckpointOpeningFeeSource,
    private metrics?: ValidatorMetrics,
    private dateProvider: DateProvider = new DateProvider(),
    telemetry: TelemetryClient = getTelemetryClient(),
    private log = createLogger('validator:proposal-handler'),
    private observers: BlockProposalObservers = {},
  ) {
    if (config.fishermanMode) {
      this.log = this.log.createChild('[FISHERMAN]');
    }
    this.tracer = telemetry.getTracer('ProposalHandler');
  }

  public updateConfig(config: Partial<ValidatorClientFullConfig>): void {
    this.config = { ...this.config, ...config };
  }

  public setCheckpointProposalValidationFailureCallback(callback?: CheckpointProposalValidationFailureCallback): void {
    this.checkpointProposalValidationFailureCallback = callback;
  }

  /**
   * Records the proposer's own checkpoint proposal as a `valid` outcome in the re-execution
   * tracker. Without this, the node's own checkpoint proposals never flow through
   * `handleCheckpointProposal` (proposers don't validate their own proposals), so its sentinel
   * sees no outcome for slots where it was the proposer and reports itself as inactive.
   *
   * `archive` should be the locally-computed archive (NOT the broadcast archive, which may have
   * been deliberately corrupted in tests via `broadcastInvalidBlockProposal` /
   * `broadcastInvalidCheckpointProposalOnly`). Recording the local archive correctly models the
   * proposer's own view of its own work.
   *
   * This is the one path that records a `valid` outcome without running the live Inbox endpoint gate: the
   * checkpoint ends at the bucket end its own sequencer resolved against the Inbox when it built the last block,
   * so the evidence exists — it was gathered while building rather than while validating.
   *
   * `lastArchiveRoot` is the archive root of the parent checkpoint the proposal builds on, and `payloadHash` the hash
   * of the signed payload as broadcast, which is what attestors sign.
   */
  public recordOwnCheckpointProposalAsValid(
    slot: SlotNumber,
    archive: Fr,
    checkpointNumber: CheckpointNumber,
    lastArchiveRoot: Fr,
    payloadHash: CheckpointProposalHash,
    inboxRollingHash?: Fr,
    inboxTotalMsgCount?: bigint,
  ): void {
    this.reexecutionTracker.recordOutcome(slot, archive, 'valid', checkpointNumber, {
      lastArchiveRoot,
      payloadHash,
      inboxRollingHash,
      inboxTotalMsgCount,
    });
  }

  /** Returns the cumulative L1-to-L2 message leaf count of a locally stored block by archive root, if present. */
  public async getBlockLeafCountByArchive(archive: Fr): Promise<bigint | undefined> {
    const block = await this.blockSource.getBlockData({ archive });
    return block !== undefined ? this.blockLeafCount(block) : undefined;
  }

  /**
   * Reports a completed block-proposal decision to the injected observers, if any. Called by the validator once its
   * classification and any slashing side effect have run, and by the non-validator handler at the same point, so an
   * observation always describes a decision this node has finished acting on.
   */
  public async notifyBlockProposalDecision(
    proposal: BlockProposal,
    result: BlockProposalValidationResult,
    opts: { escapeHatchOpen?: boolean } = {},
  ): Promise<void> {
    const observer = this.observers.onBlockProposalDecision;
    if (observer === undefined) {
      return;
    }
    const escapeHatchOpen = opts.escapeHatchOpen ?? false;
    observer({
      ...(await this.observedProposal(proposal)),
      accepted: result.isValid && !escapeHatchOpen,
      reason: result.isValid ? undefined : result.reason,
      slashable: isSlashableBlockProposalResult(result),
      escapeHatchOpen,
    });
  }

  /** A proposal's identity for the observers: its slot, its own signed header hash, and its signer. */
  private async observedProposal(proposal: BlockProposal): Promise<ObservedBlockProposal> {
    return {
      slot: proposal.slotNumber,
      blockHash: await proposal.blockHeader.hash(),
      proposer: proposal.getSender() ?? EthAddress.ZERO,
    };
  }

  /** Whether a slashable invalid block or checkpoint proposal was observed at the given slot (InvalidProposalSlotSource). */
  public hasInvalidProposals(slotNumber: SlotNumber): boolean {
    return this.slotsWithInvalidProposals.has(slotNumber);
  }

  /** Whether a proposal equivocation was observed at the given slot (InvalidProposalSlotSource). */
  public hasProposalEquivocation(slotNumber: SlotNumber): boolean {
    return this.slotsWithProposalEquivocation.has(slotNumber);
  }

  /** Records a slot as having a slashable invalid proposal, for offense observers (sentinel/slasher watchers). */
  public markInvalidProposalSlot(slotNumber: SlotNumber): void {
    this.slotsWithInvalidProposals.add(slotNumber);
  }

  /** Records a slot as having a proposal equivocation, which suppresses attested-to-invalid-proposal slashing. */
  public markProposalEquivocation(slotNumber: SlotNumber): void {
    this.slotsWithProposalEquivocation.add(slotNumber);
    // Share the signal with the sentinel (via the common re-execution tracker) so it skips
    // missed-attestor accounting for the slot: an honest attestor may have seen an invalid
    // version of the equivocated proposal and correctly declined to sign.
    this.reexecutionTracker.recordEquivocation(slotNumber);
  }

  /**
   * Records an invalid CHECKPOINT proposal's signed-payload hash at a slot; see
   * invalidCheckpointProposalHashesBySlot.
   */
  public markInvalidCheckpointProposal(slotNumber: SlotNumber, payloadHash: CheckpointProposalHash): void {
    let hashes = this.invalidCheckpointProposalHashesBySlot.get(slotNumber);
    if (!hashes) {
      hashes = new Set<CheckpointProposalHash>();
      this.invalidCheckpointProposalHashesBySlot.set(slotNumber, hashes);
    }
    hashes.add(payloadHash);
  }

  /** Signed-payload hashes of invalid checkpoint proposals observed at the slot (InvalidProposalSlotSource). */
  public getInvalidCheckpointProposalHashes(slotNumber: SlotNumber): CheckpointProposalHash[] {
    return [...(this.invalidCheckpointProposalHashesBySlot.get(slotNumber) ?? [])];
  }

  /**
   * Records a per-block verdict for a block proposal this node rejected for a reason that invalidates the block's
   * signed header on its own (a header mismatch), or whose re-executed header matched but whose claimed resulting
   * archive did not (an archive-only mismatch), so a checkpoint that commits to the block can later be bound to it.
   * Bounded like the other per-slot stores (least recently used slot evicted).
   */
  private recordInvalidBlockVerdict(slotNumber: SlotNumber, verdict: InvalidBlockVerdict): void {
    let verdicts = this.invalidBlockVerdictsBySlot.get(slotNumber);
    if (!verdicts) {
      verdicts = [];
      this.invalidBlockVerdictsBySlot.set(slotNumber, verdicts);
    }
    verdicts.push(verdict);
  }

  /**
   * Records a per-block verdict for a rejection that invalidates the block's signed header, so a checkpoint whose
   * committed sequence contains that header can later be bound to it. Called once per proposal on the final result -
   * after the parent-pruned demotion, which turns the reason non-slashable, so a demoted rejection records nothing.
   * The shape comes from the result's own headerBoundVerdict (an archive-only state_mismatch) or, for the other
   * header-committing reasons, from HEADER_BOUND_BLOCK_REASONS. A slashable reason that is neither (invalid_proposal,
   * checkpoint_over_msg_cap, a state_mismatch whose re-executed header differs, or an embedded-tx-body reason) records
   * nothing.
   */
  private recordVerdictIfBound(proposal: BlockProposal, result: BlockProposalValidationResult): void {
    if (result.isValid || !SLASHABLE_BLOCK_PROPOSAL_VALIDATION_RESULT[result.reason]) {
      return;
    }
    const shape =
      result.headerBoundVerdict ??
      (HEADER_BOUND_BLOCK_REASONS.has(result.reason) ? { headerMismatch: true, archiveMismatch: false } : undefined);
    if (!shape) {
      return;
    }
    this.recordInvalidBlockVerdict(proposal.slotNumber, {
      blockHeader: proposal.blockHeader,
      archiveRoot: proposal.archive,
      ...shape,
    });
  }

  /**
   * When a checkpoint could not be validated because the block carrying its signed archive is not local
   * (last_block_not_found), it may still commit to a block this node rejected. Records the invalid-checkpoint
   * payload hash (so the watcher slashes its attesters) only when the rejection is provably bound to the signed
   * payload; see checkpointCommitsToRejectedBlock. Missing evidence is never guilt, so an unbound or
   * unreconstructable case records nothing.
   */
  private async recordInvalidCheckpointIfBoundToRejectedBlock(
    proposal: CheckpointProposalCore,
    proposalInfo: LogData,
  ): Promise<void> {
    const verdicts = this.invalidBlockVerdictsBySlot.get(proposal.slotNumber);
    if (!verdicts || verdicts.length === 0 || !this.p2pClient) {
      return;
    }
    const { blockProposals } = await this.p2pClient.getProposalsForSlot(proposal.slotNumber);
    // A rejected block the checkpoint's signed payload names directly: its header is in the committed sequence, or
    // its wrong archive is the signed archive. A rejection the payload does not commit to records nothing, so a few
    // lazy attesters go unpunished for a corruption only a full rebuild could catch - and honest nodes cannot
    // validate that checkpoint either, while the bad block's proposer is still slashed on the block path.
    if (await checkpointCommitsToRejectedBlock(proposal, blockProposals, verdicts)) {
      this.log.warn(`Checkpoint commits to a block this node rejected; recording invalid-checkpoint evidence`, {
        ...proposalInfo,
        slot: proposal.slotNumber,
      });
      this.markInvalidProposalSlot(proposal.slotNumber);
      this.markInvalidCheckpointProposal(proposal.slotNumber, proposal.getPayloadHash());
    }
  }

  /**
   * Registers handlers for block and checkpoint proposals on the p2p client.
   * Records the p2p client so validation can inspect retained proposals.
   * Block proposals are registered for non-validator nodes (validators register their own enhanced handler).
   * The all-nodes checkpoint proposal handler is always registered for validation, caching, and pipelining.
   * @param archiver - Archiver reference for setting proposed checkpoints (pipelining)
   * @param getOwnValidatorAddresses - Returns current validator addresses for own-proposal detection
   */
  public register(
    p2pClient: P2P,
    shouldReexecute: boolean,
    archiver?: Pick<Archiver, 'addProposedCheckpoint' | 'getProposedCheckpointData'>,
    getOwnValidatorAddresses?: () => string[],
  ): ProposalHandler {
    this.p2pClient = p2pClient;
    this.archiver = archiver;
    this.getOwnValidatorAddresses = getOwnValidatorAddresses;

    // Non-validator handler that processes or re-executes for monitoring but does not attest.
    // Returns boolean indicating whether the proposal was valid.
    const blockHandler = async (proposal: ValidatedBlockProposal, proposalSender: PeerId): Promise<boolean> => {
      try {
        const { slotNumber, blockNumber } = proposal;
        const result = await this.handleBlockProposal(proposal, proposalSender, shouldReexecute);
        if (result.isValid) {
          this.log.info(`Non-validator block proposal ${blockNumber} at slot ${slotNumber} handled`, {
            blockNumber: result.blockNumber,
            slotNumber,
            reexecutionTimeMs: result.reexecutionResult?.reexecutionTimeMs,
            totalManaUsed: result.reexecutionResult?.totalManaUsed,
            numTxs: result.reexecutionResult?.block?.body?.txEffects?.length ?? 0,
            reexecuted: shouldReexecute,
          });
          await this.notifyBlockProposalDecision(proposal, result);
          return true;
        } else {
          // Track invalid proposals / equivocations so offense observers (the attested-invalid-proposal
          // watcher) work on non-validator nodes too. Validators populate these via their own handlers.
          // Skip invalid-proposal marking while the escape hatch is open, matching the validator path,
          // which intentionally disables invalid-block slashing then.
          if (result.reason === 'checkpoint_proposal_equivocation') {
            this.markProposalEquivocation(slotNumber);
          } else if (isSlashableBlockProposalResult(result)) {
            const escapeHatch = await this.epochCache.lookupEscapeHatchAtSlot(slotNumber);
            if (escapeHatch.state === 'unstable') {
              warnCommitteeNotStable(this.log, escapeHatch, slotNumber, 'block proposal');
              return false;
            }
            if (!escapeHatch.isEscapeHatchOpen) {
              this.markInvalidProposalSlot(slotNumber);
            }
          }
          this.log.warn(
            `Non-validator block proposal ${blockNumber} at slot ${slotNumber} failed processing with ${result.reason}`,
            { blockNumber: result.blockNumber, slotNumber, reason: result.reason },
          );
          await this.notifyBlockProposalDecision(proposal, result);
          return false;
        }
      } catch (error) {
        this.log.error('Error processing block proposal in non-validator handler', error);
        return false;
      }
    };

    p2pClient.registerBlockProposalHandler(blockHandler);

    // p2p detects duplicate (equivocated) proposals without routing them through the handlers above, so mark
    // the slot as equivocated here. This suppresses false-positive attested-to-invalid-proposal slashing on
    // non-validator offense collectors. Validators overwrite this with their own richer handler.
    p2pClient.registerDuplicateProposalCallback(info => this.markProposalEquivocation(info.slot));

    // All-nodes checkpoint proposal handler: validates, caches, and sets proposed checkpoint for pipelining.
    // Runs for all nodes (validators and non-validators). Validators get the cached result in the
    // validator-specific callback (attestToCheckpointProposal) which runs after this one.
    const checkpointHandler = async (
      proposal: ValidatedCheckpointProposalCore,
      _sender: PeerId,
    ): Promise<CheckpointAttestation[] | undefined> => {
      try {
        const pipeliningTimer = new Timer();
        const proposalInfo: LogData = {
          slot: proposal.slotNumber,
          archive: proposal.archive.toString(),
          proposer: proposal.getSender()?.toString(),
        };

        // Test-only escape hatch: nothing is validated, so nothing is recorded as valid either — no outcome on
        // the re-execution tracker and no proposed checkpoint — but a validator configured this way still attests
        // without any evidence, the live Inbox endpoint included. It must not be set on a production node.
        if (this.config.skipCheckpointProposalValidation) {
          this.log.warn(`Skipping checkpoint proposal validation for slot ${proposal.slotNumber}`, proposalInfo);
          return undefined;
        }

        const escapeHatch = await this.epochCache.lookupEscapeHatchAtSlot(proposal.slotNumber);
        if (escapeHatch.state === 'unstable') {
          warnCommitteeNotStable(this.log, escapeHatch, proposal.slotNumber, 'checkpoint proposal');
          return undefined;
        }
        if (escapeHatch.isEscapeHatchOpen) {
          this.log.warn(
            `Escape hatch open for slot ${proposal.slotNumber}, skipping checkpoint proposal validation`,
            proposalInfo,
          );
          return undefined;
        }

        // A proposal is "own" when it was signed by a validator key this node also owns. The true local
        // proposer already built, validated, and stored this checkpoint before broadcasting, so a matching
        // proposed checkpoint is already in its archiver — skip the redundant re-validation. An HA peer that
        // shares the proposer's keys sees the same "own" proposal over gossip but never built it, so it has
        // nothing stored; it falls through to the normal validate-and-persist path below to hydrate the
        // proposed-checkpoint metadata it needs to build the next slot on top of this checkpoint.
        //
        // The fast path is not a way around the live endpoint gate: the checkpoint's final position is the live
        // bucket end its own sequencer resolved against the Inbox while building the checkpoint's last block, and
        // it re-reads L1 again in the publication preflight before submitting. That evidence is fresher than a
        // re-validation here would be. Only the node that actually built the checkpoint takes this path.
        const proposer = proposal.getSender();
        const ownAddresses = this.getOwnValidatorAddresses?.();
        const isOwnProposal = proposer && ownAddresses?.some(addr => addr === proposer.toString());

        if (isOwnProposal) {
          const existing = await this.archiver?.getProposedCheckpointData({ slot: proposal.slotNumber });
          if (existing?.archive.root.equals(proposal.archive)) {
            this.log.debug(`Skipping sync for existing own checkpoint proposal at slot ${proposal.slotNumber}`);
            return undefined;
          }
        }

        const result = await this.handleCheckpointProposal(proposal, proposalInfo);
        if (!result.isValid) {
          // Track invalid checkpoint proposals so offense observers (the attested-invalid-proposal watcher)
          // work on non-validator nodes too. This handler runs for all nodes; validators also mark via the
          // failure callback below (idempotent).
          if (accusesCheckpointAttesters(result)) {
            this.markInvalidProposalSlot(proposal.slotNumber);
            this.markInvalidCheckpointProposal(proposal.slotNumber, proposal.getPayloadHash());
          }
          await this.checkpointProposalValidationFailureCallback?.(proposal, result, proposalInfo);
        } else if (this.archiver) {
          const set = await this.setProposedCheckpoint(proposal);
          if (set) {
            this.metrics?.recordCheckpointProposalToPipelinedStateDuration(pipeliningTimer.ms());
          }
        }
      } catch (err) {
        this.log.warn(`Error handling checkpoint proposal for slot ${proposal.slotNumber}`, { err });
      }
      return undefined;
    };

    p2pClient.registerAllNodesCheckpointProposalHandler(checkpointHandler);

    return this;
  }

  /**
   * Processes a block proposal: collects its txs and, if requested, re-executes them to check the resulting
   * block against the proposal. Expects the proposal to have already passed p2p ingress validation (signature
   * context, signature, expected proposer, index within checkpoint, tx field checks, and the receive-window
   * timeliness check) — none of those are re-applied here, and only deterministic properties of the payload
   * are validated before processing.
   */
  public async handleBlockProposal(
    proposal: ValidatedBlockProposal,
    proposalSender: PeerId,
    shouldReexecute: boolean,
  ): Promise<BlockProposalValidationResult> {
    const slotNumber = proposal.slotNumber;
    const proposer = proposal.getSender();

    // Reject proposals with invalid signatures
    if (!proposer) {
      this.log.warn(`Received proposal with invalid signature for slot ${slotNumber}`);
      return { isValid: false, reason: 'invalid_signature' };
    }

    const proposalInfo: BlockProposalLogInfo = {
      ...proposal.toBlockInfo(),
      proposer: proposer.toString(),
      blockNumber: undefined,
      checkpointNumber: undefined,
    };

    this.log.info(`Processing proposal for slot ${slotNumber}`, {
      ...proposalInfo,
      txHashes: proposal.txHashes.map(t => t.toString()),
    });

    // The receive-window check from p2p ingress is deliberately not re-applied here: its outcome depends on
    // the wall clock at evaluation time, so re-running it turned node-local processing latency into an
    // invalid-proposal verdict against an honest proposer, which then fed the invalid-block slashing path.

    // A tx can only appear once in a block: the second copy would emit nullifiers already emitted by the
    // first. This is not a relaying-peer fault, so it passes gossip validation and is classified here as
    // proposer misbehavior. Tx collection also reconciles a deduplicated hash set against the full list,
    // so it must not be handed a proposal with repeated hashes.
    const uniqueTxHashes = new Set(proposal.txHashes.map(txHash => txHash.toString()));
    if (uniqueTxHashes.size !== proposal.txHashes.length) {
      this.log.warn(`Proposal lists duplicate tx hashes, skipping processing`, {
        ...proposalInfo,
        txCount: proposal.txHashes.length,
        uniqueTxCount: uniqueTxHashes.size,
      });
      return { isValid: false, reason: 'duplicate_txs' };
    }

    const retainedSlotValidation = await this.validateNewBlockInSlot(proposal);
    if (!retainedSlotValidation.isValid) {
      this.log.info(`Block proposal conflicts with retained proposals, skipping archiver processing`, {
        ...proposalInfo,
        indexWithinCheckpoint: proposal.indexWithinCheckpoint,
        reason: retainedSlotValidation.reason,
      });
      return { isValid: false, blockNumber: proposal.blockNumber, reason: retainedSlotValidation.reason };
    }

    // The proposer builds ahead of L1 submission under pipelining, so the block source won't have
    // synced to the proposed slot yet. We deliberately do not wait for it to sync here, to avoid
    // eating into the attestation window.

    // Check that the parent proposal is a block we know, otherwise reexecution would fail.
    // If we don't find it immediately, we keep retrying for a while; it may be we still
    // need to process other block proposals to get to it.
    const parentBlock = await this.getParentBlock(proposal);
    if (parentBlock === undefined) {
      this.log.warn(`Parent block for proposal not found, skipping processing`, proposalInfo);
      return { isValid: false, reason: 'parent_block_not_found' };
    }

    const result = await this.validateBlockProposalOnParent(
      proposal,
      parentBlock,
      proposalSender,
      shouldReexecute,
      proposalInfo,
    );
    // A genesis parent cannot be pruned.
    const finalResult =
      parentBlock !== 'genesis' && isSlashableBlockProposalResult(result)
        ? await this.checkParentStillLocal(proposal, result, proposalInfo)
        : result;
    // Record the checkpoint-attester verdict only on the final classification: checkParentStillLocal may demote a
    // slashable rejection to the non-slashable parent_block_pruned_during_validation, which then records nothing.
    this.recordVerdictIfBound(proposal, finalResult);
    return finalResult;
  }

  /**
   * Demotes a block-proposal rejection when the proposal's parent is no longer found by archive. The parent is
   * fetched once, but later checks read the local chain by number, and the archiver can prune the parent and insert
   * other blocks at the same numbers while they run: under pipelining, when a checkpoint lands on L1 differing from the
   * version this node gossiped. A prune removes the pruned blocks' archive entries, and an archive root commits to the
   * block's whole history, so a parent still found by archive means the chain below it is still its own ancestry. A
   * parent that is gone means the verdict may rest on another chain, which says nothing about the proposer.
   */
  private async checkParentStillLocal(
    proposal: BlockProposal,
    result: BlockProposalValidationFailureResult,
    proposalInfo: BlockProposalLogInfo,
  ): Promise<BlockProposalValidationFailureResult> {
    if ((await this.getParentBlock(proposal, { awaitSync: false })) !== undefined) {
      return result;
    }
    this.log.warn(
      `Parent block was pruned while validating the proposal, not attributing the rejection to its proposer`,
      {
        ...proposalInfo,
        originalReason: result.reason,
      },
    );
    return { ...result, reason: 'parent_block_pruned_during_validation' };
  }

  /** Validates a block proposal against the parent block it builds on, as fetched by the parent archive. */
  private async validateBlockProposalOnParent(
    proposal: ValidatedBlockProposal,
    parentBlock: 'genesis' | BlockData,
    proposalSender: PeerId,
    shouldReexecute: boolean,
    proposalInfo: BlockProposalLogInfo,
  ): Promise<BlockProposalValidationResult> {
    const slotNumber = proposal.slotNumber;

    // Check that the parent block's slot is not greater than the proposal's slot.
    if (parentBlock !== 'genesis' && parentBlock.header.getSlot() > slotNumber) {
      this.log.warn(`Parent block slot is greater than proposal slot, skipping processing`, {
        parentBlockSlot: parentBlock.header.getSlot().toString(),
        proposalSlot: slotNumber.toString(),
        ...proposalInfo,
      });
      return { isValid: false, reason: 'parent_block_wrong_slot' };
    }

    // Compute the block number based on the parent block
    const blockNumber =
      parentBlock === 'genesis'
        ? BlockNumber(INITIAL_L2_BLOCK_NUM)
        : BlockNumber(parentBlock.header.getBlockNumber() + 1);
    proposalInfo.blockNumber = blockNumber;

    // Check that this block number does not exist already. During a reorg the archiver can still hold a
    // stale block at this number (a different archive, about to be pruned) while the proposal carries the
    // rebuilt replacement; resolveExistingBlockAtNumber waits for the local prune in that case so the
    // rebuilt block is processed in time to attest, rather than being permanently dropped on a bare
    // number collision.
    const existingBlock = await this.resolveExistingBlockAtNumber(blockNumber, proposal.archive, slotNumber);
    if (existingBlock) {
      this.log.warn(`Block number ${blockNumber} already exists, skipping processing`, proposalInfo);
      return { isValid: false, blockNumber, reason: 'block_number_already_exists' };
    }

    // Streaming Inbox: run the metadata checks before committing to any network work. They are point lookups
    // against our own Inbox view, so a proposal carrying a prefix reference that does not resolve locally is
    // rejected without a proposer being able to make us spend the validation window collecting its txs.
    const streamingMetadata = await this.awaitStreamingBlockMetadata(proposal, blockNumber, parentBlock, proposalInfo);
    if (!streamingMetadata.accepted) {
      this.log.warn(`Streaming Inbox block acceptance check failed, skipping processing`, {
        reason: streamingMetadata.reason,
        inboxPrefixRef: proposal.inboxPrefixRef.toInspect(),
        ...proposalInfo,
      });
      return { isValid: false, blockNumber, reason: streamingMetadata.reason };
    }

    // Collect txs from the proposal. We start doing this as early as possible,
    // and we do it even if we don't plan to re-execute the txs, so that we have them if another node needs them.
    // The block's message bundle is an independent read, so derive it concurrently with the collection.
    const txsPromise = this.collectProposalTxs(proposal, blockNumber, proposalSender, proposalInfo);
    const bundlePromise = this.awaitStreamingBlockBundle(proposal, blockNumber, parentBlock, proposalInfo);
    // Promise.all settles on the first rejection, so without a handler of its own the loser's later rejection
    // would surface as an unhandled rejection. Awaiting below still observes whichever rejected first.
    txsPromise.catch(() => {});
    bundlePromise.catch(() => {});
    const [collected, bundle] = await Promise.all([txsPromise, bundlePromise]);
    if (collected === 'invalid_embedded_txs') {
      return { isValid: false, blockNumber, reason: collected };
    }
    // The bundle and the prefix hash it ends at come from one snapshot, so a message replacement that landed between
    // the metadata check and the read is caught here rather than surfacing as a slashable `state_mismatch` from
    // re-execution against leaves the proposer never saw.
    if (!bundle.accepted) {
      this.log.warn(`Streaming Inbox bundle read failed, skipping processing`, {
        reason: bundle.reason,
        inboxPrefixRef: proposal.inboxPrefixRef.toInspect(),
        ...proposalInfo,
      });
      return { isValid: false, blockNumber, reason: bundle.reason };
    }
    const l1ToL2Messages = bundle.bundle;
    const { txs, missingTxs } = collected;

    if (missingTxs.length === 0) {
      this.reexecutionTracker.recordTxsCollected(slotNumber, proposal.txHashes);
    }

    // If reexecution is disabled, bail. We were just interested in triggering tx collection.
    if (!shouldReexecute) {
      this.log.info(
        `Received valid block ${blockNumber} proposal at index ${proposal.indexWithinCheckpoint} on slot ${slotNumber}`,
        proposalInfo,
      );
      return { isValid: true, blockNumber };
    }

    // Compute the checkpoint number for this block and validate checkpoint consistency
    const checkpointResult = this.computeCheckpointNumber(proposal, parentBlock, proposalInfo);
    if (checkpointResult.reason) {
      return { isValid: false, blockNumber, reason: checkpointResult.reason };
    }
    const checkpointNumber = checkpointResult.checkpointNumber;
    proposalInfo.checkpointNumber = checkpointNumber;

    // Check that all of the transactions in the proposal are available
    if (missingTxs.length > 0) {
      this.log.warn(`Missing ${missingTxs.length} txs to process proposal`, { ...proposalInfo, missingTxs });
      return { isValid: false, blockNumber, reason: 'txs_not_available' };
    }

    // Re-execution builds the block with the fees in its own header, so a first block with any fees would reproduce
    // its header. Later blocks are already held to their parent's fees.
    if (proposal.indexWithinCheckpoint === 0) {
      const parent: L2BlockId =
        parentBlock === 'genesis'
          ? { number: BlockNumber(blockNumber - 1), hash: this.blockSource.getGenesisBlockHash().toString() }
          : { number: parentBlock.header.getBlockNumber(), hash: parentBlock.blockHash.toString() };
      const feesRejection = await this.checkCheckpointOpeningGasFees(proposal, parent, proposalInfo);
      if (feesRejection) {
        return { isValid: false, blockNumber, reason: feesRejection };
      }
    }

    const { previousCheckpointOutHashes, previousInboxRollingHash } = await this.getCheckpointAncestryInputs(
      slotNumber,
      checkpointNumber,
    );

    // Try re-executing the transactions in the proposal if needed
    let reexecutionResult;
    try {
      this.log.verbose(`Re-executing transactions in the proposal`, proposalInfo);
      reexecutionResult = await this.reexecuteTransactions(
        proposal,
        blockNumber,
        checkpointNumber,
        txs,
        l1ToL2Messages,
        previousCheckpointOutHashes,
        previousInboxRollingHash,
      );
    } catch (error) {
      this.log.error(`Error reexecuting txs while processing block proposal`, error, proposalInfo);
      const reason = await this.classifyReexecutionFailure(error, proposal, streamingMetadata, proposalInfo);
      const failure: BlockProposalValidationFailureResult = { isValid: false, blockNumber, reason, reexecutionResult };
      // Only an archive-only mismatch is evidence against a committing checkpoint. Re-execution runs the proposal's own
      // tx list, which the checkpoint does not sign, so a header mismatch shows only that those txs do not produce the
      // header: the same header may be valid for the txs honest attesters received. With the header matching, the
      // resulting archive follows from the header and its parent alone, so a wrong one is wrong for every node. The
      // caller records on the final result, so a local-view demotion (inbox_prefix_*, not slashable) or a parent-pruned
      // demotion leaves no attester evidence.
      if (
        error instanceof ReExStateMismatchError &&
        SLASHABLE_BLOCK_PROPOSAL_VALIDATION_RESULT[reason] &&
        !error.headerMismatch &&
        error.archiveMismatch
      ) {
        failure.headerBoundVerdict = { headerMismatch: false, archiveMismatch: true };
      }
      return failure;
    }

    // If we succeeded, push this block into the archiver (unless disabled), carrying the proposal's signed Inbox
    // prefix reference so the archiver re-validates it against its own messages inside the insert transaction. The
    // checks above already matched it, but an L1 reorg can land in between, and that rejection is a disagreement
    // between this node's view and the proposal, not proposer misbehavior, so it is classified as a validation
    // failure rather than left to escape as an unhandled proposal error.
    if (reexecutionResult?.block && !this.config.skipPushProposedBlocksToArchiver) {
      try {
        await this.blockSource.addBlock(reexecutionResult.block, streamingMetadata.inboxPrefixRef);
      } catch (err) {
        const reason = getInboxPrefixInsertFailureReason(err);
        if (reason === undefined) {
          throw err;
        }
        this.log.warn(`Archiver rejected the re-executed block's Inbox prefix: ${err}`, { ...proposalInfo, reason });
        return { isValid: false, blockNumber, reason, reexecutionResult };
      }
    }

    this.log.info(
      `Successfully re-executed block ${blockNumber} proposal at index ${proposal.indexWithinCheckpoint} on slot ${slotNumber}`,
      { ...proposalInfo, ...pick(reexecutionResult, 'reexecutionTimeMs', 'totalManaUsed') },
    );

    return { isValid: true, blockNumber, reexecutionResult };
  }

  /**
   * Collects the txs for a proposal, returning `invalid_embedded_txs` if the proposal carries a tx that fails
   * minimum integrity validation. That is proposer misbehavior — the proposal signs both the tx hashes and the
   * tx objects — so the caller turns it into an invalid-proposal result that reaches slashing and invalid-slot
   * accounting, rather than letting it escape as an exception. Any other collection error is a local failure
   * and keeps propagating.
   */
  private async collectProposalTxs(
    proposal: BlockProposal,
    blockNumber: BlockNumber,
    proposalSender: PeerId,
    proposalInfo: LogData,
  ): Promise<{ txs: Tx[]; missingTxs: TxHash[] } | 'invalid_embedded_txs'> {
    try {
      return await this.txProvider.getTxsForBlockProposal(proposal, blockNumber, {
        pinnedPeer: proposalSender,
        deadline: this.getReexecutionDeadline(proposal.slotNumber),
      });
    } catch (error) {
      if (!isErrorClass(error, InvalidBlockProposalTxsError)) {
        throw error;
      }
      this.log.warn(`Block proposal carries ${error.invalidTxs.length} invalid txs`, {
        ...proposalInfo,
        invalidTxs: error.invalidTxs.map(({ txHash, reasons }) => ({ txHash: txHash.toString(), reasons })),
      });
      return 'invalid_embedded_txs';
    }
  }

  private async validateNewBlockInSlot(blockProposal: BlockProposal): Promise<BlockProposalSlotValidationResult> {
    if (!this.p2pClient) {
      return { isValid: true };
    }

    const { blockProposals, checkpointProposals } = await this.p2pClient.getProposalsForSlot(blockProposal.slotNumber);

    if (checkpointProposals.length === 0) {
      return { isValid: true };
    } else if (checkpointProposals.length > 1) {
      return { isValid: false, reason: 'checkpoint_proposal_equivocation' };
    } else {
      const checkpointProposal = checkpointProposals[0];
      const terminalBlock = blockProposals.find(block => block.archive.equals(checkpointProposal.archive));
      return terminalBlock !== undefined && blockProposal.indexWithinCheckpoint > terminalBlock.indexWithinCheckpoint
        ? { isValid: false, reason: 'block_proposal_beyond_checkpoint' }
        : { isValid: true };
    }
  }

  /**
   * Given the first result of a local-view check, keeps re-running the check after forced archiver syncs while its
   * result is a local-view outcome, until it is not or the slot's attestation deadline passes. On a timeout the
   * caller's fallback decides what is reported; every caller builds it from the first result, so the reason it
   * reports is the one it saw before waiting.
   */
  private async awaitLocalViewCheck<T extends object, R extends T>(opts: {
    slot: SlotNumber;
    what: string;
    first: T;
    check: () => Promise<T>;
    isRetryable: (result: T) => result is R;
    /** Logs the "awaiting archiver sync" line; called before the wait's timer starts. */
    onWait: (first: R) => void;
    /** Logs the timeout and returns the result to report. */
    onTimeout: (first: R, waitedMs: number) => T;
  }): Promise<T> {
    const { first } = opts;
    if (!opts.isRetryable(first)) {
      return first;
    }
    opts.onWait(first);
    const timer = new Timer();
    const resolved = await this.awaitLocalSync(opts.slot, opts.what, async () => {
      const result = await opts.check();
      return opts.isRetryable(result) ? undefined : result;
    });
    return resolved ?? opts.onTimeout(first, timer.ms());
  }

  /**
   * Re-runs `resolve` against this node's local view, forcing an archiver L1 sync before every attempt, until it
   * yields a value or the slot's attestation deadline passes. Returns `undefined` when the deadline had already
   * passed on entry (nothing is forced in that case) or when it passes while waiting; anything other than the
   * timeout propagates. Callers own their own logging and whatever they fall back to on `undefined`, and check
   * the deadline themselves when they need to tell "no budget on entry" apart from "timed out while waiting".
   */
  private async awaitLocalSync<T>(
    slotNumber: SlotNumber,
    what: string,
    resolve: () => Promise<T | undefined>,
  ): Promise<T | undefined> {
    const deadline = this.getReexecutionDeadline(slotNumber);
    if (deadline.getTime() - this.dateProvider.now() <= 0) {
      return undefined;
    }
    try {
      return await retryUntil(
        async () => {
          await this.blockSource.syncImmediate();
          return await resolve();
        },
        what,
        { deadline, dateProvider: this.dateProvider },
        0.5,
      );
    } catch (err) {
      if (err instanceof TimeoutError) {
        return undefined;
      }
      throw err;
    }
  }

  /**
   * Looks up the block a proposal builds on by its parent archive. Unless `awaitSync` is false, a parent that is not
   * local yet is waited for through forced archiver syncs until the slot's attestation deadline.
   */
  private async getParentBlock(
    proposal: BlockProposal,
    { awaitSync = true }: { awaitSync?: boolean } = {},
  ): Promise<'genesis' | BlockData | undefined> {
    const parentArchive = proposal.blockHeader.lastArchive.root;
    const { genesisArchiveRoot } = await this.blockSource.getGenesisValues();

    if (parentArchive.equals(genesisArchiveRoot)) {
      return 'genesis';
    }

    try {
      const parentBlock = await this.blockSource.getBlockData({ archive: parentArchive });
      if (parentBlock !== undefined) {
        return parentBlock;
      }
      if (!awaitSync || this.getReexecutionDeadline(proposal.slotNumber).getTime() - this.dateProvider.now() <= 0) {
        return undefined;
      }
      const synced = await this.awaitLocalSync(proposal.slotNumber, 'force archiver sync', () =>
        this.blockSource.getBlockData({ archive: parentArchive }),
      );
      if (synced === undefined) {
        this.log.debug(`Timed out getting parent block by archive root`, { parentArchive });
      }
      return synced;
    } catch (err) {
      this.log.error('Error getting parent block by archive root', err, { parentArchive });
      return undefined;
    }
  }

  /**
   * Resolves whether a block genuinely already exists at `blockNumber`. Returns the existing block only if
   * it is a true duplicate of the proposal (matching archive). During a reorg the archiver can still hold a
   * stale fork at this number (different archive) that is about to be pruned; in that case this forces L1
   * sync and waits, bounded by the re-execution deadline, for the prune to land, then returns `undefined` so
   * the rebuilt block proposal can be processed in time to attest. If the prune does not complete before the
   * deadline it returns the stale block, so the caller falls back to the safe `block_number_already_exists`
   * rejection.
   */
  private async resolveExistingBlockAtNumber(
    blockNumber: BlockNumber,
    proposalArchive: Fr,
    slotNumber: SlotNumber,
  ): Promise<BlockData | undefined> {
    const existingBlock = await this.blockSource.getBlockData({ number: blockNumber });
    if (!existingBlock || existingBlock.archive.root.equals(proposalArchive)) {
      return existingBlock;
    }

    // A different block already occupies this number: it may be a stale fork being pruned during a reorg, not a
    // genuine duplicate. Wait for the local prune rather than permanently rejecting the proposal.
    if (this.getReexecutionDeadline(slotNumber).getTime() - this.dateProvider.now() <= 0) {
      return existingBlock;
    }

    this.log.warn(`Block number ${blockNumber} already exists, awaiting potential prune`, {
      blockNumber,
      existingArchive: existingBlock.archive.root.toString(),
      proposalArchive: proposalArchive.toString(),
    });

    const pruned = await this.awaitLocalSync(slotNumber, `prune of stale block ${blockNumber}`, async () => {
      const block = await this.blockSource.getBlockData({ number: blockNumber });
      // Resolve once the existing block is gone (pruned) or has been replaced by one matching the
      // proposal — the same condition as the early return above. A matching block is returned so the
      // caller still treats it as a genuine duplicate; an `undefined` (pruned) block lets the proposal
      // be processed. Wrap in an object so the `undefined` case is still a truthy retry result.
      return block === undefined || block.archive.root.equals(proposalArchive) ? { block } : undefined;
    });
    if (pruned === undefined) {
      this.log.warn(`Timed out waiting for stale block ${blockNumber} to be pruned`, { blockNumber });
      return existingBlock;
    }
    return pruned.block;
  }

  private computeCheckpointNumber(
    proposal: BlockProposal,
    parentBlock: 'genesis' | BlockData,
    proposalInfo: object,
  ): CheckpointComputationResult {
    if (parentBlock === 'genesis') {
      // First block is in checkpoint 1
      if (proposal.indexWithinCheckpoint !== 0) {
        this.log.warn(`First block proposal has non-zero indexWithinCheckpoint`, proposalInfo);
        return { reason: 'invalid_proposal' };
      }
      return { checkpointNumber: CheckpointNumber.INITIAL };
    }

    if (proposal.indexWithinCheckpoint === 0) {
      // If this is the first block in a new checkpoint, increment the checkpoint number
      if (!(proposal.blockHeader.getSlot() > parentBlock.header.getSlot())) {
        this.log.warn(`Slot should be greater than parent block slot for first block in checkpoint`, proposalInfo);
        return { reason: 'invalid_proposal' };
      }
      return { checkpointNumber: CheckpointNumber(parentBlock.checkpointNumber + 1) };
    }

    // Otherwise it should follow the previous block in the same checkpoint
    if (proposal.indexWithinCheckpoint !== parentBlock.indexWithinCheckpoint + 1) {
      this.log.warn(`Non-sequential indexWithinCheckpoint`, proposalInfo);
      return { reason: 'invalid_proposal' };
    }
    if (proposal.blockHeader.getSlot() !== parentBlock.header.getSlot()) {
      this.log.warn(`Slot should be equal to parent block slot for non-first block in checkpoint`, proposalInfo);
      return { reason: 'invalid_proposal' };
    }

    // For non-first blocks in a checkpoint, validate global variables match parent (except blockNumber)
    const validationResult = this.validateNonFirstBlockInCheckpoint(proposal, parentBlock, proposalInfo);
    if (validationResult) {
      return validationResult;
    }

    return { checkpointNumber: parentBlock.checkpointNumber };
  }

  /**
   * Validates that a non-first block in a checkpoint has consistent global variables with its parent.
   * For blocks with indexWithinCheckpoint > 0, all global variables except blockNumber must match the parent.
   * @returns A failure result if validation fails, undefined if validation passes
   */
  private validateNonFirstBlockInCheckpoint(
    proposal: BlockProposal,
    parentBlock: BlockData,
    proposalInfo: object,
  ): CheckpointComputationResult | undefined {
    const proposalGlobals = proposal.blockHeader.globalVariables;
    const parentGlobals = parentBlock.header.globalVariables;

    // All global variables except blockNumber should match the parent
    // blockNumber naturally increments between blocks, and the caller has already compared the slot
    if (!proposalGlobals.chainId.equals(parentGlobals.chainId)) {
      this.log.warn(`Non-first block in checkpoint has mismatched chainId`, {
        ...proposalInfo,
        proposalChainId: proposalGlobals.chainId.toString(),
        parentChainId: parentGlobals.chainId.toString(),
      });
      return { reason: 'global_variables_mismatch' };
    }

    if (!proposalGlobals.version.equals(parentGlobals.version)) {
      this.log.warn(`Non-first block in checkpoint has mismatched version`, {
        ...proposalInfo,
        proposalVersion: proposalGlobals.version.toString(),
        parentVersion: parentGlobals.version.toString(),
      });
      return { reason: 'global_variables_mismatch' };
    }

    if (proposalGlobals.timestamp !== parentGlobals.timestamp) {
      this.log.warn(`Non-first block in checkpoint has mismatched timestamp`, {
        ...proposalInfo,
        proposalTimestamp: proposalGlobals.timestamp.toString(),
        parentTimestamp: parentGlobals.timestamp.toString(),
      });
      return { reason: 'global_variables_mismatch' };
    }

    if (!proposalGlobals.coinbase.equals(parentGlobals.coinbase)) {
      this.log.warn(`Non-first block in checkpoint has mismatched coinbase`, {
        ...proposalInfo,
        proposalCoinbase: proposalGlobals.coinbase.toString(),
        parentCoinbase: parentGlobals.coinbase.toString(),
      });
      return { reason: 'global_variables_mismatch' };
    }

    if (!proposalGlobals.feeRecipient.equals(parentGlobals.feeRecipient)) {
      this.log.warn(`Non-first block in checkpoint has mismatched feeRecipient`, {
        ...proposalInfo,
        proposalFeeRecipient: proposalGlobals.feeRecipient.toString(),
        parentFeeRecipient: parentGlobals.feeRecipient.toString(),
      });
      return { reason: 'global_variables_mismatch' };
    }

    if (!proposalGlobals.gasFees.equals(parentGlobals.gasFees)) {
      this.log.warn(`Non-first block in checkpoint has mismatched gasFees`, {
        ...proposalInfo,
        proposalGasFees: proposalGlobals.gasFees.toInspect(),
        parentGasFees: parentGlobals.gasFees.toInspect(),
      });
      return { reason: 'global_variables_mismatch' };
    }

    return undefined;
  }

  /**
   * Compares the gas fees of a checkpoint's first block with the price this node reads from L1 for a checkpoint at the
   * proposal's slot built on `parent`. While the local view lacks the data for the exact price (the parent's checkpoint
   * proposal is not processed yet, or the checkpointed tip has not reached the parent's parent checkpoint), this waits
   * through forced archiver syncs until the attestation deadline instead of settling for an approximate price.
   * @returns The rejection reason, or undefined when the fees match.
   */
  private async checkCheckpointOpeningGasFees(
    proposal: BlockProposal,
    parent: L2BlockId,
    proposalInfo: LogData,
  ): Promise<'gas_fees_mismatch' | 'gas_fees_unavailable' | undefined> {
    const slot = proposal.slotNumber;
    const proposedGasFees = proposal.blockHeader.globalVariables.gasFees;
    const deadline = this.getReexecutionDeadline(slot);

    // Every attempt's read failure is kept so the final rejection reports the latest one, without a warning per retry.
    let lastReadError: string | undefined;
    const readPrice = async (): Promise<GasFees | undefined> => {
      const waitMs = Math.max(deadline.getTime() - this.dateProvider.now(), FIRST_BLOCK_FEE_MIN_WAIT_MS);
      try {
        return await executeTimeout(
          () => this.checkpointFeeSource.getCheckpointOpeningGasFees(slot, parent),
          waitMs,
          'checkpoint gas fees read',
        );
      } catch (err) {
        lastReadError = String(err);
        this.log.debug(`Failed to read the L1 price of the checkpoint opened by a block proposal`, {
          ...proposalInfo,
          err: lastReadError,
        });
        return undefined;
      }
    };

    const awaitPrice = async (): Promise<GasFees | undefined> => {
      try {
        return await this.awaitLocalSync(slot, 'checkpoint gas fees', () => readPrice());
      } catch (err) {
        // A forced archiver sync that fails is this node's own inability to check, not a reason to escape the check.
        lastReadError = String(err);
        return undefined;
      }
    };
    const expectedGasFees = (await readPrice()) ?? (await awaitPrice());
    if (!expectedGasFees) {
      this.log.warn(`Could not determine the L1 price of the checkpoint opened by a block proposal, rejecting it`, {
        ...proposalInfo,
        parentBlockNumber: parent.number,
        parentBlockHash: parent.hash,
        proposedGasFees: proposedGasFees.toInspect(),
        lastReadError,
      });
      return 'gas_fees_unavailable';
    }

    if (!expectedGasFees.equals(proposedGasFees)) {
      this.log.warn(`First block in checkpoint has gas fees that differ from the L1 price, rejecting it`, {
        ...proposalInfo,
        parentBlockNumber: parent.number,
        parentBlockHash: parent.hash,
        expectedGasFees: expectedGasFees.toInspect(),
        proposedGasFees: proposedGasFees.toInspect(),
      });
      return 'gas_fees_mismatch';
    }
    return undefined;
  }

  /**
   * Hard re-execution/validation deadline for any block or checkpoint proposal targeting `slotNumber`:
   * the single consensus `attestation_deadline` (`target_slot_start + S - 2E`). This is the latest the
   * checkpoint can land on L1 in the target slot; all nodes agree on it. Loosened from the previous
   * next-wall-clock-slot-boundary bound (see the timetable spec / refactor notes).
   */
  private getReexecutionDeadline(slotNumber: SlotNumber): Date {
    return new Date(this.timetable.getAttestationDeadline(slotNumber) * 1000);
  }

  private getReexecuteFailureReason(err: any): BlockProposalValidationFailureReason {
    if (err instanceof TransactionsNotAvailableError) {
      return 'txs_not_available';
    } else if (err instanceof ReExInitialStateMismatchError) {
      return 'initial_state_mismatch';
    } else if (err instanceof ReExStateMismatchError) {
      return 'state_mismatch';
    } else if (err instanceof ReExFailedTxsError) {
      return 'failed_txs';
    } else if (err instanceof ReExTimeoutError) {
      return 'timeout';
    } else if (isErrorClass(err, AvmProcessDiedError)) {
      return 'simulator_failure';
    } else {
      return 'unknown_error';
    }
  }

  /**
   * Classifies a re-execution failure, demoting a `state_mismatch` to a local-view disagreement when this node's
   * Inbox view no longer confirms the prefix the block was checked against. The bundle handed to re-execution was
   * authenticated against the signed reference, so a genuine mismatch with the same inputs is the proposer's; but if
   * the local prefix at the block's end count has moved since (a reorg this node followed mid-validation), the
   * proposer may well be the one holding canonical L1 and the verdict must not reach slashing. An appended message
   * leaves the prefix hash at that count intact, so unrelated L1 activity cannot suppress a real offense.
   */
  private async classifyReexecutionFailure(
    error: unknown,
    proposal: BlockProposal,
    streamingMetadata: StreamingBlockMetadataCheckResult & { accepted: true },
    proposalInfo: LogData,
  ): Promise<BlockProposalValidationFailureReason> {
    const reason = this.getReexecuteFailureReason(error);
    if (reason !== 'state_mismatch') {
      return reason;
    }
    const current = await this.l1ToL2MessageSource.getMessagePosition(streamingMetadata.endTotalMsgCount);
    if (current === undefined) {
      this.log.warn(`Re-execution mismatch while the local Inbox prefix became unavailable, not attributing it`, {
        ...proposalInfo,
        endTotalMsgCount: streamingMetadata.endTotalMsgCount,
      });
      return 'inbox_prefix_unavailable';
    }
    if (!current.rollingHash.equals(proposal.inboxPrefixRef.inboxRollingHash)) {
      this.log.warn(`Re-execution mismatch while the local Inbox prefix changed, not attributing it`, {
        ...proposalInfo,
        endTotalMsgCount: streamingMetadata.endTotalMsgCount,
        signed: proposal.inboxPrefixRef.inboxRollingHash.toString(),
        local: current.rollingHash.toString(),
      });
      return 'inbox_prefix_mismatch';
    }
    return reason;
  }

  /**
   * Reads the block's message bundle together with the prefix hash it ends at and confirms that hash against the
   * signed reference, waiting out a local sync lag the same way {@link awaitStreamingBlockMetadata} does.
   *
   * The metadata check confirmed the prefix as a point lookup; a content-changing message replacement can commit
   * between it and this read. {@link readStreamingBlockBundle} reads the leaves and the ending hash from one snapshot,
   * so a replacement landing before the read shows up as an unconfirmed prefix rather than as leaves the proposer
   * never saw. The retry re-runs the whole read (metadata plus range) on each attempt rather than reusing a range
   * from an earlier view, because the parent and checkpoint-start counts it derives can move while a reorg is being
   * followed.
   *
   * Every attempt's unexpected error is kept, not only the first one's. A read that starts as ordinary sync lag and
   * later hits a store fault or a broken provider is the case worth reporting, and reporting only the first attempt
   * discards exactly that: the diagnosis a node whose retries ran out has to offer is its latest failure.
   */
  private async awaitStreamingBlockBundle(
    proposal: BlockProposal,
    blockNumber: BlockNumber,
    parentBlock: 'genesis' | BlockData,
    proposalInfo: LogData,
  ): Promise<StreamingBlockCheckResult> {
    let latestUnexpectedError: string | undefined;
    const readBundle = async (): Promise<StreamingBlockCheckResult> => {
      const metadata = await this.checkStreamingBlockMetadata(proposal, blockNumber, parentBlock);
      const result: StreamingBlockCheckResult = metadata.accepted
        ? await readStreamingBlockBundle(this.l1ToL2MessageSource, metadata)
        : metadata;
      if (!result.accepted && result.error !== undefined) {
        latestUnexpectedError = result.error;
      }
      return result;
    };

    const slotNumber = proposal.slotNumber;
    return await this.awaitLocalViewCheck({
      slot: slotNumber,
      what: `inbox bundle for block ${blockNumber}`,
      first: await readBundle(),
      check: readBundle,
      isRetryable: isRetryableStreamingBlockRejection<StreamingBlockCheckResult>,
      onWait: first =>
        this.log.info(`Inbox bundle read did not confirm the signed prefix, awaiting archiver sync`, {
          reason: first.reason,
          ...proposalInfo,
        }),
      onTimeout: (first, waitedMs) => {
        this.log.warn(`Timed out reading a consistent Inbox bundle, rejecting proposal`, {
          reason: 'inbox_prefix_sync_timeout',
          firstReason: first.reason,
          // Set only when the message source failed for a reason the checks did not anticipate, rather than sync lag.
          // The latest such failure, since a later store fault says more about why this node gave up than the first
          // attempt's lag does.
          error: latestUnexpectedError,
          slot: slotNumber,
          waitedMs,
          ...proposalInfo,
        });
        return { ...first, error: latestUnexpectedError };
      },
    });
  }

  /**
   * Runs the streaming-Inbox metadata checks, waiting out a local sync lag. The messages the proposer consumed were
   * observed on L1 by its archiver, so a prefix this node cannot confirm at the block's signed end count is usually
   * its own archiver trailing L1, or this node being the stale side of an L1 reorg, which the forced sync rolls back.
   *
   * Both prefix outcomes are waited out, not just the missing one. A node that has not yet followed a reorg holds a
   * *present* prefix hash at that count which simply is not canonical any more, and from here that is
   * indistinguishable from a proposer naming a prefix that never existed. Hard-rejecting the mismatch would drop an
   * attestation this node would have made moments later, so both it and the unavailable case (and the equivalent one
   * where the block before the checkpoint's first block has not synced) force an archiver sync and re-check every
   * half second until the prefix resolves or the attestation deadline passes. Neither is ever attributed to the
   * proposer. Every other reason is a structural rejection and returns immediately.
   *
   * The wait is bounded by the same consensus deadline as the other sync waits here, so a proposer referencing a
   * prefix that never appears can at most make validators poll their own archiver for the remainder of its own
   * slot, which it could waste anyway by not proposing.
   */
  private async awaitStreamingBlockMetadata(
    proposal: BlockProposal,
    blockNumber: BlockNumber,
    parentBlock: 'genesis' | BlockData,
    proposalInfo: LogData,
  ): Promise<StreamingBlockMetadataCheckResult> {
    const first = await this.checkStreamingBlockMetadata(proposal, blockNumber, parentBlock);
    if (this.observers.onFirstInboxMetadataCheck !== undefined) {
      this.observers.onFirstInboxMetadataCheck({
        ...(await this.observedProposal(proposal)),
        accepted: first.accepted,
        reason: first.accepted ? undefined : first.reason,
      });
    }

    const slotNumber = proposal.slotNumber;
    const inboxRollingHash = proposal.inboxPrefixRef.inboxRollingHash.toString();
    return await this.awaitLocalViewCheck({
      slot: slotNumber,
      what: `inbox prefix ${inboxRollingHash}`,
      first,
      check: () => this.checkStreamingBlockMetadata(proposal, blockNumber, parentBlock),
      isRetryable: isRetryableStreamingBlockRejection<StreamingBlockMetadataCheckResult>,
      onWait: firstRejection =>
        this.log.info(`Referenced Inbox prefix ${inboxRollingHash} unconfirmed locally, awaiting archiver sync`, {
          reason: firstRejection.reason,
          inboxRollingHash,
          ...proposalInfo,
        }),
      onTimeout: (firstRejection, waitedMs) => {
        this.log.warn(`Timed out waiting for Inbox prefix ${inboxRollingHash} to sync, rejecting proposal`, {
          reason: 'inbox_prefix_sync_timeout',
          firstReason: firstRejection.reason,
          slot: slotNumber,
          inboxRollingHash,
          waitedMs,
          ...proposalInfo,
        });
        return firstRejection;
      },
    });
  }

  /**
   * Runs the streaming-Inbox per-block metadata checks for a block proposal, returning the cumulative message-count
   * range its bundle derives from or a rejection reason. The block's end total comes from its own signed header, and
   * the parent's and the checkpoint's starting totals from the L1-to-L2 tree leaf counts of the local chain.
   */
  private async checkStreamingBlockMetadata(
    proposal: BlockProposal,
    blockNumber: BlockNumber,
    parentBlock: 'genesis' | BlockData,
  ): Promise<StreamingBlockMetadataCheckResult> {
    const parentTotalMsgCount = this.getConsumedMsgTotal(parentBlock);
    const checkpointStartTotalMsgCount = await this.resolveCheckpointStartTotal(
      blockNumber,
      proposal.indexWithinCheckpoint,
      parentTotalMsgCount,
    );
    if (checkpointStartTotalMsgCount === undefined) {
      // The block before the checkpoint's first block has not synced locally, so the per-checkpoint cap origin is
      // unavailable: treat it as an unresolvable local view. Like an unconfirmable prefix this is local lag rather
      // than a divergence, and `awaitStreamingBlockMetadata` waits it out by re-running the whole check after a sync.
      return { accepted: false, reason: 'inbox_prefix_unavailable' };
    }
    return checkStreamingBlockProposalMetadata({
      messageSource: this.l1ToL2MessageSource,
      inboxPrefixRef: proposal.inboxPrefixRef,
      endTotalMsgCount: this.headerLeafCount(proposal.blockHeader),
      parentTotalMsgCount,
      checkpointStartTotalMsgCount,
      perBlockCap: MAX_L1_TO_L2_MSGS_PER_BLOCK,
      perCheckpointCap: MAX_L1_TO_L2_MSGS_PER_CHECKPOINT,
    });
  }

  /** A block's L1-to-L2 message tree leaf count: the cumulative Inbox message count it consumed through. */
  private blockLeafCount(block: BlockData | L2Block): bigint {
    return this.headerLeafCount(block.header);
  }

  /** A block header's L1-to-L2 message tree leaf count, for the signed header a proposal carries. */
  private headerLeafCount(header: BlockHeader): bigint {
    return BigInt(header.state.l1ToL2MessageTree.nextAvailableLeafIndex);
  }

  /** The cumulative Inbox message count consumed through a block: its L1-to-L2 tree leaf count (0 at genesis). */
  private getConsumedMsgTotal(block: 'genesis' | BlockData): bigint {
    return block === 'genesis' ? 0n : this.blockLeafCount(block);
  }

  /**
   * The cumulative Inbox message count consumed as of the parent checkpoint (the per-checkpoint cap origin). For a
   * checkpoint's first block this is the parent block's total; for a later block it is the leaf count of the block
   * before the checkpoint's first block. Returns undefined when that block has not synced locally.
   */
  private resolveCheckpointStartTotal(
    blockNumber: BlockNumber,
    indexWithinCheckpoint: number,
    parentTotalMsgCount: bigint,
  ): Promise<bigint | undefined> {
    return indexWithinCheckpoint === 0
      ? Promise.resolve(parentTotalMsgCount)
      : this.getPreBlockConsumedTotal(blockNumber - indexWithinCheckpoint);
  }

  /**
   * The cumulative Inbox message count consumed as of the block immediately before `firstBlockNumber` (its L1-to-L2
   * tree leaf count): 0 when that block is genesis, undefined when it has not synced locally.
   */
  private async getPreBlockConsumedTotal(firstBlockNumber: number): Promise<bigint | undefined> {
    const preBlockNumber = firstBlockNumber - 1;
    if (preBlockNumber < INITIAL_L2_BLOCK_NUM) {
      return 0n;
    }
    const preBlock = await this.blockSource.getBlockData({ number: BlockNumber(preBlockNumber) });
    return preBlock === undefined ? undefined : this.blockLeafCount(preBlock);
  }

  /**
   * The out hashes of the checkpoints before `checkpointNumber` in its epoch, and the Inbox rolling hash the parent
   * checkpoint ended at, which a checkpoint's rebuild starts from. Mirrors the proposer-side fallback: under
   * pipelining the immediately-preceding checkpoint may not be on L1 yet, in which case the helpers graft in the
   * locally-known proposed checkpoint's values.
   */
  private async getCheckpointAncestryInputs(
    slot: SlotNumber,
    checkpointNumber: CheckpointNumber,
  ): Promise<{ previousCheckpointOutHashes: Fr[]; previousInboxRollingHash: Fr }> {
    const epoch = getEpochAtSlot(slot, this.epochCache.getL1Constants());
    const previousCheckpointOutHashes = await getPreviousCheckpointOutHashes({
      blockSource: this.blockSource,
      epoch,
      checkpointNumber,
      l1Constants: this.epochCache.getL1Constants(),
      pipeliningEnabled: true,
      log: this.log,
    });
    const previousInboxRollingHash = await getPreviousCheckpointInboxRollingHash({
      blockSource: this.blockSource,
      checkpointNumber,
      log: this.log,
    });
    return { previousCheckpointOutHashes, previousInboxRollingHash };
  }

  /**
   * Reads the ordered list of L1-to-L2 messages a checkpoint consumed across its blocks, the compact message-count
   * range between the parent checkpoint's consumed position and the checkpoint's last block, and confirms that the
   * prefix it ends at hashes to the checkpoint header's `inboxRollingHash`. Both are read from one snapshot of the
   * local message log, so the list handed to the checkpoint recomputation is exactly the one the header commits to.
   *
   * This is a content check, not an L1 endpoint oracle: whether the final position is a live Inbox bucket and
   * whether it satisfies L1's settlement and censorship rules is left to the proposer's publication preflight and
   * to `propose` itself, so a content-valid checkpoint the committee attests can still fail to publish. A range this
   * node cannot serve, or whose ending hash disagrees with the header, is a local-view outcome the caller retries
   * through a bounded sync and never attributes to the proposer; it is never turned into an empty bundle, which would
   * make a valid proposal fail its rolling-hash recomputation as a proposer offense.
   */
  private async readCheckpointConsumedMessages(
    checkpointStartTotal: bigint,
    lastBlockTotal: bigint,
    checkpointInboxRollingHash: Fr,
  ): Promise<CheckpointConsumedMessagesResult> {
    if (lastBlockTotal < checkpointStartTotal) {
      return { accepted: false, reason: 'inbox_prefix_mismatch' };
    }
    let messages: Fr[];
    let endRollingHash: Fr;
    try {
      ({
        messages,
        end: { rollingHash: endRollingHash },
      } = await this.l1ToL2MessageSource.getL1ToL2MessageRange(checkpointStartTotal, lastBlockTotal));
    } catch (err) {
      this.log.warn(`Cannot read the messages this checkpoint consumed: ${err}`, {
        checkpointStartTotal,
        lastBlockTotal,
      });
      return { accepted: false, reason: 'inbox_prefix_unavailable' };
    }
    if (!endRollingHash.equals(checkpointInboxRollingHash)) {
      return { accepted: false, reason: 'inbox_prefix_mismatch' };
    }
    return { accepted: true, messages };
  }

  /**
   * Reads the blocks of a slot as one snapshot for checkpoint validation, locating the checkpoint's last block by the
   * signed archive. Undefined when the archive is not among the slot's blocks, the blocks do not chain onto each
   * other, or they are not one checkpoint's blocks from its first one on. All of these are local state in motion:
   * the archiver replacing or pruning blocks while they were read, or skipping a block whose body it cannot load.
   * Checkpoint validation relies on `blocks[0]` being the checkpoint's first block to attribute a wrong
   * lastArchiveRoot to the proposer.
   */
  private async readCheckpointBlocksSnapshot(
    slot: SlotNumber,
    archive: Fr,
  ): Promise<CheckpointBlocksSnapshot | undefined> {
    const blocks = await this.blockSource.getBlocksForSlot(slot);
    const lastBlockIndex = blocks.findIndex(block => block.archive.root.equals(archive));
    if (lastBlockIndex === -1) {
      return undefined;
    }
    const contiguous = blocks.every(
      (block, i) =>
        block.checkpointNumber === blocks[0].checkpointNumber &&
        block.indexWithinCheckpoint === i &&
        (i === 0 ||
          (block.number === blocks[i - 1].number + 1 &&
            block.header.lastArchive.root.equals(blocks[i - 1].archive.root))),
    );
    return contiguous ? { blocks, lastBlockIndex } : undefined;
  }

  /**
   * Runs {@link readCheckpointConsumedMessages}, waiting out a local sync lag the way the per-block checks do: an
   * unavailable or mismatching prefix forces an archiver sync and re-reads until it resolves or the attestation
   * deadline passes. Neither outcome is proposer misconduct, so a timeout keeps the nonpunitive reason.
   */
  private async awaitCheckpointConsumedMessages(
    slot: SlotNumber,
    checkpointStartTotal: bigint,
    lastBlockTotal: bigint,
    checkpointInboxRollingHash: Fr,
    proposalInfo: LogData,
  ): Promise<CheckpointConsumedMessagesResult> {
    const read = () =>
      this.readCheckpointConsumedMessages(checkpointStartTotal, lastBlockTotal, checkpointInboxRollingHash);
    return await this.awaitLocalViewCheck({
      slot,
      what: `inbox prefix for checkpoint at slot ${slot}`,
      first: await read(),
      check: read,
      isRetryable: (result): result is Extract<CheckpointConsumedMessagesResult, { accepted: false }> =>
        !result.accepted,
      onWait: first =>
        this.log.info(`Checkpoint's consumed Inbox prefix unconfirmed locally, awaiting archiver sync`, {
          reason: first.reason,
          checkpointStartTotal,
          lastBlockTotal,
          ...proposalInfo,
        }),
      onTimeout: first => {
        this.log.warn(`Timed out waiting for the checkpoint's consumed Inbox prefix to sync, refusing to attest`, {
          reason: 'inbox_prefix_sync_timeout',
          firstReason: first.reason,
          checkpointStartTotal,
          lastBlockTotal,
          ...proposalInfo,
        });
        return first;
      },
    });
  }

  public async reexecuteTransactions(
    proposal: BlockProposal,
    blockNumber: BlockNumber,
    checkpointNumber: CheckpointNumber,
    txs: Tx[],
    l1ToL2Messages: Fr[],
    previousCheckpointOutHashes: Fr[],
    previousInboxRollingHash: Fr,
  ): Promise<ReexecuteTransactionsResult> {
    const { blockHeader, txHashes } = proposal;

    // If we do not have all of the transactions, then we should fail
    if (txs.length !== txHashes.length) {
      const foundTxHashes = txs.map(tx => tx.getTxHash());
      const missingTxHashes = txHashes.filter(txHash => !foundTxHashes.some(h => h.equals(txHash)));
      throw new TransactionsNotAvailableError(missingTxHashes);
    }

    const timer = new Timer();
    const slot = proposal.slotNumber;
    const config = this.checkpointsBuilder.getConfig();

    // Get prior blocks in this checkpoint (same slot before current block)
    const allBlocksInSlot = await this.blockSource.getBlocksForSlot(slot);
    const priorBlocks = allBlocksInSlot.filter(b => b.number < blockNumber && b.header.getSlot() === slot);

    // Fork before the block to be built
    const parentBlockNumber = BlockNumber(blockNumber - 1);
    await this.worldState.syncImmediate(parentBlockNumber);
    await using fork = await this.worldState.fork(parentBlockNumber);

    // Verify the fork's archive root matches the proposal's expected last archive.
    // If they don't match, our world state synced to a different chain and reexecution would fail.
    const forkArchiveRoot = new Fr((await fork.getTreeInfo(MerkleTreeId.ARCHIVE)).root);
    if (!forkArchiveRoot.equals(proposal.blockHeader.lastArchive.root)) {
      throw new ReExInitialStateMismatchError(proposal.blockHeader.lastArchive.root, forkArchiveRoot);
    }

    // Build checkpoint constants from proposal (excludes blockNumber which is per-block)
    const constants: CheckpointGlobalVariables = {
      chainId: new Fr(config.l1ChainId),
      version: new Fr(config.rollupVersion),
      slotNumber: slot,
      timestamp: blockHeader.globalVariables.timestamp,
      coinbase: blockHeader.globalVariables.coinbase,
      feeRecipient: blockHeader.globalVariables.feeRecipient,
      gasFees: blockHeader.globalVariables.gasFees,
    };

    // Create checkpoint builder with prior blocks. The messages the prior blocks consumed are not needed: this path
    // only re-executes and compares the new block, never completing the checkpoint (whose rolling hash they seed).
    const checkpointBuilder = await this.checkpointsBuilder.openCheckpoint(
      checkpointNumber,
      constants,
      0n, // only takes effect in the following checkpoint.
      [],
      previousCheckpointOutHashes,
      previousInboxRollingHash,
      fork,
      priorBlocks,
      this.log.getBindings(),
    );

    // Build the new block
    const deadline = this.getReexecutionDeadline(slot);
    const maxBlockGas =
      this.config.validateMaxL2BlockGas !== undefined || this.config.validateMaxDABlockGas !== undefined
        ? new Gas(this.config.validateMaxDABlockGas ?? Infinity, this.config.validateMaxL2BlockGas ?? Infinity)
        : undefined;
    const result = await checkpointBuilder.buildBlock(txs, blockNumber, blockHeader.globalVariables.timestamp, {
      isBuildingProposal: false,
      minValidTxs: 0,
      deadline,
      expectedEndState: blockHeader.state,
      maxTransactions: this.config.validateMaxTxsPerBlock,
      maxBlockGas,
      l1ToL2Messages,
    });

    const { block, failedTxs } = result;
    const numFailedTxs = failedTxs.length;

    this.log.verbose(`Block proposal ${blockNumber} at slot ${slot} transaction re-execution complete`, {
      numFailedTxs,
      numProposalTxs: txHashes.length,
      numProcessedTxs: block.body.txEffects.length,
      blockNumber,
      slot,
    });

    if (numFailedTxs > 0) {
      this.metrics?.recordFailedReexecution(proposal);
      throw new ReExFailedTxsError(numFailedTxs);
    }

    if (block.body.txEffects.length !== txHashes.length) {
      this.metrics?.recordFailedReexecution(proposal);
      throw new ReExTimeoutError();
    }

    // Throw a ReExStateMismatchError error if state updates do not match
    // Compare the full block structure (archive and header) from the built block with the proposal
    const archiveMatches = proposal.archive.equals(block.archive.root);
    const headerMatches = proposal.blockHeader.equals(block.header);
    if (!archiveMatches || !headerMatches) {
      this.log.warn(`Re-execution state mismatch for slot ${slot}`, {
        expectedArchive: block.archive.root.toString(),
        actualArchive: proposal.archive.toString(),
        expectedHeader: block.header.toInspect(),
        actualHeader: proposal.blockHeader.toInspect(),
      });
      this.metrics?.recordFailedReexecution(proposal);
      throw new ReExStateMismatchError(proposal.archive, block.archive.root, !headerMatches, !archiveMatches);
    }

    const reexecutionTimeMs = timer.ms();
    const totalManaUsed = block.header.totalManaUsed.toNumber() / 1e6;

    this.metrics?.recordReex(reexecutionTimeMs, txs.length, totalManaUsed);

    return {
      block,
      failedTxs,
      reexecutionTimeMs,
      totalManaUsed,
    };
  }

  /**
   * Validates a checkpoint proposal's content, caches the verdict by signed-payload hash and uploads blobs if
   * configured, then gates a valid verdict on the live Inbox endpoint and records the outcome on the re-execution
   * tracker. A cached valid verdict is reused only while the checkpoint's last block is still local.
   * Used by both the all-nodes callback (via register) and the validator client (via delegation).
   * Expects the proposal to have already passed p2p ingress validation (expected proposer and receive-window
   * timeliness), which is not re-applied here.
   */
  public async handleCheckpointProposal(
    proposal: ValidatedCheckpointProposalCore,
    proposalInfo: LogData,
  ): Promise<CheckpointProposalValidationResult> {
    const slot = proposal.slotNumber;
    const payloadHash = proposal.getPayloadHash();

    // Check cache: same signed-payload hash means we already validated this exact proposal. A valid verdict rests
    // on blocks this node holds locally, and p2p makes two calls for one proposal (the all-nodes validation, then
    // the attestation), so an archiver rollback in between can prune those blocks. Re-reading the checkpoint's
    // last block confirms it is still there before a valid verdict is reused, or the attestation outlives what it
    // was based on. The same read gives the endpoint gate below the position the checkpoint finishes at, so it is
    // taken on either path.
    const cached =
      this.lastCheckpointValidationResult?.payloadHash === payloadHash
        ? this.lastCheckpointValidationResult.result
        : undefined;
    if (cached && !cached.isValid) {
      this.log.debug(`Returning cached validation result for checkpoint proposal at slot ${slot}`, proposalInfo);
      return cached;
    }

    let result: CheckpointProposalValidationResult | undefined;
    let lastBlock: BlockData | undefined;
    if (cached) {
      lastBlock = await this.blockSource.getBlockData({ archive: proposal.archive });
      if (lastBlock !== undefined) {
        this.log.debug(`Returning cached validation result for checkpoint proposal at slot ${slot}`, proposalInfo);
        result = cached;
      } else {
        // The blocks the verdict rested on are gone, so a confirmed endpoint for them cannot be inherited either.
        this.confirmedInboxEndpoint = undefined;
        this.log.warn(
          `Re-validating checkpoint proposal at slot ${slot}: its blocks are no longer local`,
          proposalInfo,
        );
      }
    }

    if (result === undefined) {
      result = await this.validateCheckpointProposal(proposal, proposalInfo);
      this.lastCheckpointValidationResult = { payloadHash, result };
      if (result.isValid) {
        lastBlock = await this.blockSource.getBlockData({ archive: proposal.archive });
        // Blobs follow the content verdict rather than the endpoint gate: the data is the same either way, and
        // tying it here uploads a checkpoint's blobs once, on the call that built the verdict (fire and forget).
        this.tryUploadBlobsForCheckpoint(proposal, proposalInfo);
      }
    }

    // A content verdict says the checkpoint is the one its signed payload describes and that this node holds the
    // messages it consumed. What it cannot say is whether the position the checkpoint finishes at is one L1
    // accepts, which is the last thing left before this becomes an accepted parent or an attestation. It is gated
    // here rather than inside the content validation so a refusal — which describes the L1 view of the moment and
    // nothing about the proposer — does not discard a verdict that cost a full rebuild: the next call reuses the
    // content verdict, re-reads L1 and can still accept the same payload once the view recovers.
    if (result.isValid) {
      const endpoint = await this.confirmInboxEndpoint(proposal, payloadHash, lastBlock, proposalInfo);
      if (!endpoint.accepted) {
        result = { isValid: false, reason: endpoint.reason, checkpointNumber: result.checkpointNumber };
      }
    }

    // Record the outcome on the re-execution tracker, except where a local inability would replace something this
    // node determined. p2p evaluates one proposal twice (all-nodes validation, then attestation) and the second
    // look can fail on something purely local, so an `unvalidated` outcome never overwrites a verdict.
    //
    // A recorded `valid` is protected for the very checkpoint that produced it — a different archive at the same
    // slot is a different question, and still records. A recorded `invalid` is protected for the slot outright:
    // the tracker keys its slot entry by slot alone, so an equivocating proposer whose second proposal this node
    // could not check would otherwise erase the first one's determination.
    //
    // The protected `valid` is matched by slot and archive as well as by checkpoint number, because the second look
    // can fail before the blocks are loaded and then carries no checkpoint number at all: pruning the block the
    // cached verdict rested on makes revalidation report `last_block_not_found`, which by checkpoint number alone
    // is indistinguishable from a first evaluation and would overwrite the verdict this node reached.
    const outcome = result.isValid ? ('valid' as const) : CHECKPOINT_VALIDATION_REASON_TO_OUTCOME[result.reason];
    const wouldForgetVerdict =
      outcome === 'unvalidated' &&
      (this.reexecutionTracker.getOutcomeForSlot(slot) === 'invalid' ||
        this.reexecutionTracker.hasValidOutcomeForSlot(slot, proposal.archive) ||
        (result.checkpointNumber !== undefined &&
          this.reexecutionTracker.hasReexecuted(result.checkpointNumber, proposal.archive)));
    if (outcome !== undefined && !wouldForgetVerdict) {
      this.reexecutionTracker.recordOutcome(slot, proposal.archive, outcome, result.checkpointNumber, {
        lastArchiveRoot: proposal.checkpointHeader.lastArchiveRoot,
        payloadHash,
        inboxTotalMsgCount: lastBlock !== undefined ? this.blockLeafCount(lastBlock) : undefined,
        inboxRollingHash: proposal.checkpointHeader.inboxRollingHash,
      });
    }

    // Drop tracker entries for checkpoints that have reached L1 finality.
    try {
      const tips = await this.blockSource.getL2Tips();
      const finalizedCheckpointNumber = tips.finalized.checkpoint.number;
      if (finalizedCheckpointNumber > 0) {
        this.reexecutionTracker.removeBefore(CheckpointNumber(finalizedCheckpointNumber + 1));
      }
    } catch (err) {
      this.log.error(`Error pruning reexecution tracker`, err, proposalInfo);
    }

    return result;
  }

  /**
   * Confirms through L1 that the position a checkpoint finishes at ends a live Inbox bucket committing to the
   * rolling hash it signed. The content checks authenticate what the checkpoint consumed against this node's own
   * message log; they cannot tell whether the position it ends at is one L1 will accept, and only a checkpoint's
   * final position has to be a bucket boundary. Whether that bucket has settled stays an L1-only check.
   *
   * A view that disagrees, and one that cannot be read at all, are both refusals rather than verdicts about the
   * proposer: a provider trailing the head has not seen the message that closed the bucket yet, an eviction or a
   * reorg can move the ring after the proposal was signed, and none of that is visible from here. Both are re-read
   * within {@link INBOX_ENDPOINT_CHECK_WINDOW_MS} and whatever is left of the slot's attestation window, whichever
   * is shorter, so a view that recovers in time still yields a valid verdict. That window races the whole stage
   * rather than spacing its attempts, so a read that never settles is abandoned at it instead of keeping this
   * local operation alive; a result that arrives after it has no reader left and commits nothing.
   *
   * A confirmation is handed to the attestation callback p2p runs straight after the all-nodes one for the same
   * signed payload, which is the only reuse there is: everything else asks L1 once for itself.
   */
  private async confirmInboxEndpoint(
    proposal: CheckpointProposalCore,
    payloadHash: CheckpointProposalHash,
    lastBlock: BlockData | undefined,
    proposalInfo: LogData,
  ): Promise<{ accepted: true } | { accepted: false; reason: CheckpointEndpointReason }> {
    if (lastBlock === undefined) {
      // The block carrying the signed archive went missing between the content verdict and this read, so the
      // position to ask L1 about is unknown. That is a local uncertainty like an unreadable view, not misconduct.
      this.log.warn(`Cannot read the checkpoint's last block to confirm its final message position`, proposalInfo);
      return { accepted: false, reason: 'inbox_endpoint_unavailable' };
    }

    const slot = proposal.slotNumber;
    const finalTotalMsgCount = this.blockLeafCount(lastBlock);
    const handoff = this.confirmedInboxEndpoint;
    this.confirmedInboxEndpoint = undefined;
    if (handoff?.payloadHash === payloadHash && handoff.finalTotalMsgCount === finalTotalMsgCount) {
      this.log.debug(`Reusing the confirmed live Inbox endpoint for slot ${slot}`, {
        ...proposalInfo,
        finalTotalMsgCount,
      });
      return { accepted: true };
    }

    const inboxRollingHash = proposal.checkpointHeader.inboxRollingHash;
    const timer = new Timer();
    let last: InboxEndpointCheckResult | undefined;
    const signal = AbortSignal.timeout(this.getInboxEndpointWindowMs(slot));
    try {
      const verified = await execWithSignal(
        abort =>
          retryUntil(
            async () => {
              abort.throwIfAborted();
              last = await checkInboxEndpoint(this.inbox, finalTotalMsgCount, inboxRollingHash);
              return last.verified ? last : undefined;
            },
            `live Inbox endpoint at message ${finalTotalMsgCount}`,
            0,
            INBOX_ENDPOINT_CHECK_INTERVAL_S,
          ),
        signal,
        () => new TimeoutError(`Timed out confirming the live Inbox endpoint for slot ${slot}`),
      );
      this.confirmedInboxEndpoint = { payloadHash, finalTotalMsgCount };
      this.log.debug(`Checkpoint's final message position confirmed as a live Inbox endpoint`, {
        ...proposalInfo,
        finalTotalMsgCount,
        bucketSeq: verified.bucketSeq,
        l1BlockNumber: verified.l1BlockNumber,
        waitedMs: timer.ms(),
      });
      return { accepted: true };
    } catch (err) {
      if (!(err instanceof TimeoutError)) {
        throw err;
      }
      const { reason, context } = describeEndpointFailure(last);
      this.log.warn(`Cannot confirm the checkpoint's final message position as a live Inbox endpoint`, {
        ...proposalInfo,
        reason,
        ...context,
        finalTotalMsgCount,
        inboxRollingHash: inboxRollingHash.toString(),
        waitedMs: timer.ms(),
      });
      return { accepted: false, reason };
    }
  }

  /**
   * Demotes a checkpoint rejection when the checkpoint's last block is no longer found by the signed archive.
   * Validation reads the slot's blocks once, but reads the block before the checkpoint and the parent checkpoint by
   * number afterwards, and the archiver can prune those and insert other blocks at the same numbers while the
   * checkpoint is rebuilt. A prune removes the pruned blocks' archive entries, and the last block's archive commits to
   * its whole history, so a last block still found by archive means the chain below it is still its own ancestry.
   */
  private async checkLastBlockStillLocal(
    proposal: CheckpointProposalCore,
    result: CheckpointProposalValidationFailureResult,
    proposalInfo: LogData,
  ): Promise<CheckpointProposalValidationFailureResult> {
    if ((await this.blockSource.getBlockData({ archive: proposal.archive })) !== undefined) {
      return result;
    }
    this.log.warn(`Checkpoint's last block was pruned while validating the proposal, not attributing the rejection`, {
      ...proposalInfo,
      originalReason: result.reason,
    });
    return { ...result, reason: 'last_block_pruned_during_validation' };
  }

  /**
   * The endpoint gate's own ceiling, narrowed by a slot whose attestation window is nearly spent.
   *
   * The floor survives past the attestation deadline on purpose, and is bounded at
   * {@link INBOX_ENDPOINT_CHECK_MIN_WINDOW_MS} for it: a late node still wants the content verdict for telemetry,
   * and reaching one costs one bounded local L1 read. What the floor must not buy is a signature, which is why
   * {@link getAttestationDeadline} is re-read at the signing boundary rather than here — a window is not a
   * permission to attest.
   */
  private getInboxEndpointWindowMs(slot: SlotNumber): number {
    const remainingMs = this.getReexecutionDeadline(slot).getTime() - this.dateProvider.now();
    return Math.min(INBOX_ENDPOINT_CHECK_WINDOW_MS, Math.max(INBOX_ENDPOINT_CHECK_MIN_WINDOW_MS, remainingMs));
  }

  /** The consensus attestation deadline for a slot: the last moment an attestation for it may be signed. */
  public getAttestationDeadline(slot: SlotNumber): Date {
    return this.getReexecutionDeadline(slot);
  }

  /**
   * The verdict on a checkpoint proposal's signed content, before the live Inbox endpoint gate: the signature and fee
   * modifier checks on the payload, then the checkpoint rebuilt from this node's blocks and compared with it. A
   * slashable rebuild verdict is demoted when the checkpoint's last block was pruned while it was computed; the two
   * payload checks do not read the local chain, so their rejections never are.
   */
  public async validateCheckpointProposal(
    proposal: CheckpointProposalCore,
    proposalInfo: LogData,
  ): Promise<CheckpointProposalValidationResult> {
    if (!proposal.getSender()) {
      this.log.warn(`Received checkpoint proposal with invalid signature for slot ${proposal.slotNumber}`);
      return { isValid: false, reason: 'invalid_signature' };
    }
    if (!validateFeeAssetPriceModifier(proposal.feeAssetPriceModifier)) {
      this.log.warn(
        `Received checkpoint proposal with invalid feeAssetPriceModifier ${proposal.feeAssetPriceModifier} for slot ${proposal.slotNumber}`,
      );
      return { isValid: false, reason: 'invalid_fee_asset_price_modifier' };
    }
    // The rebuild's fork is disposed when it returns, before the demotion reads the local chain again.
    const content = await this.validateCheckpointContent(proposal, proposalInfo);
    return isSlashableCheckpointProposalResult(content)
      ? await this.checkLastBlockStillLocal(proposal, content, proposalInfo)
      : content;
  }

  /**
   * Validates a checkpoint proposal's content against the blocks its signed archive covers. When this node already
   * stored later blocks of the same slot, the proposal leaves them out: a content failure of the covered blocks is
   * still reported as such, and anything else, a valid rebuild or a local inability to check included, is reported as
   * last_block_archive_mismatch.
   */
  private async validateCheckpointContent(
    proposal: CheckpointProposalCore,
    proposalInfo: LogData,
  ): Promise<CheckpointProposalValidationResult> {
    const located = await this.locateCheckpointBlocks(proposal, proposalInfo);
    if (isCheckpointValidationFailure(located)) {
      return located;
    }
    if (located.laterBlockNumbers.length === 0) {
      return await this.validateCoveredBlocks(proposal, located, proposalInfo);
    }

    // A local failure to check the covered blocks, a thrown one included, must not erase the omission: the proposer
    // is still accountable for leaving out signed blocks, whatever this node could verify about the rest.
    let coveredBlocksResult: string;
    try {
      const result = await this.validateCoveredBlocks(proposal, located, proposalInfo);
      if (!result.isValid && SLASHABLE_CHECKPOINT_PROPOSAL_VALIDATION_RESULT[result.reason]) {
        return result;
      }
      coveredBlocksResult = result.isValid ? 'valid' : result.reason;
    } catch (err) {
      this.log.warn(`Failed to check the covered blocks of a checkpoint proposal that leaves blocks out`, {
        ...proposalInfo,
        err,
      });
      coveredBlocksResult = 'error';
    }
    this.log.warn(`Rejecting checkpoint proposal that leaves later blocks of its slot out`, {
      ...proposalInfo,
      coveredBlocksResult,
      laterBlockNumbers: located.laterBlockNumbers,
    });
    return { isValid: false, reason: 'last_block_archive_mismatch', checkpointNumber: located.checkpointNumber };
  }

  /**
   * Validates the blocks a checkpoint proposal covers by building the full checkpoint and comparing it with the
   * proposal. The stages run in order, each on the previous one's output; the fork stays here so its disposal waits
   * for the comparisons, and so the errors its narrow `try` turns into a verdict stay next to the ones that must escape.
   */
  private async validateCoveredBlocks(
    proposal: CheckpointProposalCore,
    located: LocatedCheckpointBlocks,
    proposalInfo: LogData,
  ): Promise<CheckpointProposalValidationResult> {
    const slot = proposal.slotNumber;

    const coveredBlocksFailure = this.checkCoveredBlocks(proposal, located, proposalInfo);
    if (coveredBlocksFailure) {
      return coveredBlocksFailure;
    }
    const inputs = await this.awaitCheckpointRebuildInputs(proposal, located, proposalInfo);
    if (isCheckpointValidationFailure(inputs)) {
      return inputs;
    }
    const { checkpointNumber } = inputs;

    // Fork world state at the block before the first block. getFork syncs world state to the parent block
    // first (see its doc): the block source (archiver) can already hold the block while world state still
    // trails it by one, and forking a not-yet-applied block throws a raw tree error that would otherwise
    // escape as an uncaught gossipsub error. We pass the parent's expected block hash so the sync detects a
    // world-state reorg (undefined for the genesis parent, where no block exists to pin). On failure we map
    // to a clean validation result rather than letting it escape.
    const parentBlockNumber = BlockNumber(inputs.firstBlock.number - 1);
    let forkResult: MerkleTreeWriteOperations;
    try {
      const parentBlockHash = (await this.blockSource.getBlockData({ number: parentBlockNumber }))?.blockHash;
      forkResult = await this.checkpointsBuilder.getFork(parentBlockNumber, parentBlockHash);
    } catch (err) {
      this.log.warn(`Failed to fork world state at block ${parentBlockNumber} for checkpoint proposal`, {
        ...proposalInfo,
        parentBlockNumber,
        err,
      });
      return { isValid: false, reason: 'world_state_not_synced', checkpointNumber };
    }
    await using fork = forkResult;

    // World state must be on the same chain as the archiver blocks being rebuilt; otherwise the rebuild would disagree
    // with an honest proposal. This is a local race (e.g. a reorg between the hash-pinned sync and the fork), never a
    // proposer offense. It mirrors the block-proposal re-execution check.
    const expectedLastArchiveRoot = inputs.firstBlock.header.lastArchive.root;
    const forkArchiveRoot = new Fr((await fork.getTreeInfo(MerkleTreeId.ARCHIVE)).root);
    if (!forkArchiveRoot.equals(expectedLastArchiveRoot)) {
      this.log.warn(`Fork archive root does not match the checkpoint's first block last archive`, {
        ...proposalInfo,
        forkArchiveRoot: forkArchiveRoot.toString(),
        expectedLastArchiveRoot: expectedLastArchiveRoot.toString(),
      });
      return { isValid: false, reason: 'initial_archive_mismatch', checkpointNumber };
    }

    // Create checkpoint builder with all existing blocks
    const checkpointBuilder = await this.checkpointsBuilder.openCheckpoint(
      checkpointNumber,
      inputs.constants,
      proposal.feeAssetPriceModifier,
      inputs.l1ToL2Messages,
      inputs.previousCheckpointOutHashes,
      inputs.previousInboxRollingHash,
      fork,
      inputs.blocks,
      this.log.getBindings(),
    );

    // Complete the checkpoint to get computed values
    const computedCheckpoint = await checkpointBuilder.completeCheckpoint();

    const mismatch = this.compareRebuiltCheckpoint(computedCheckpoint, proposal, inputs, proposalInfo);
    if (mismatch) {
      return mismatch;
    }

    this.log.verbose(`Checkpoint proposal validation successful for slot ${slot}`, proposalInfo);

    return { isValid: true, checkpointNumber };
  }

  /**
   * Waits for the checkpoint's blocks to sync, forcing archiver syncs until the slot's attestation deadline, then
   * rejects a checkpoint already on L1. Returns the blocks the signed archive covers, and the later blocks of the same
   * slot this node already stored.
   */
  private async locateCheckpointBlocks(
    proposal: CheckpointProposalCore,
    proposalInfo: LogData,
  ): Promise<LocatedCheckpointBlocks | CheckpointProposalValidationFailureResult> {
    const slot = proposal.slotNumber;

    // Block-sync/validation deadline = the single consensus attestation_deadline (target_slot_start + S
    // - 2E): the latest moment the proposer can submit this checkpoint and still have it land on L1 in
    // the target slot. Keeping validation/attestation alive until then lets validators keep attesting
    // right up to the proposer's real publish cutoff.
    const deadline = this.getReexecutionDeadline(slot);

    // Wait for the checkpoint's blocks to sync. One read of the slot's blocks is the snapshot the whole validation
    // runs on: the block carrying the signed archive is the checkpoint's last block, and the slot's blocks before it
    // are the checkpoint's. Reading the last block by archive and the slot's blocks separately would let a local prune
    // between the two reads look like a proposer offense; a slot read without the signed archive, or one that is not
    // a contiguous chain of one checkpoint's blocks starting at its first, is local state in motion and is retried.
    // The deadline is passed to retryUntil as an absolute date so the remaining budget is derived from the date
    // provider; a deadline already in the past times out after a single attempt instead of looping (the
    // immediate-timeout semantics of the deadline overload).
    let snapshot: CheckpointBlocksSnapshot;
    try {
      snapshot = await retryUntil(
        async () => {
          await this.blockSource.syncImmediate();
          return await this.readCheckpointBlocksSnapshot(slot, proposal.archive);
        },
        `waiting for block with archive ${proposal.archive.toString()} for slot ${slot}`,
        { deadline, dateProvider: this.dateProvider },
        0.5,
      );
    } catch (err) {
      if (err instanceof TimeoutError) {
        this.log.warn(`Timed out waiting for block with archive matching checkpoint proposal`, proposalInfo);
        await this.recordInvalidCheckpointIfBoundToRejectedBlock(proposal, proposalInfo);
        return { isValid: false, reason: 'last_block_not_found' };
      }
      this.log.error(`Error fetching last block for checkpoint proposal`, err, proposalInfo);
      return { isValid: false, reason: 'block_fetch_error' };
    }

    const { blocks, lastBlockIndex } = snapshot;
    const lastBlock = blocks[lastBlockIndex];

    // Refuse to attest if the block's enclosing checkpoint has already been published to L1.
    const existingCheckpoint = await this.blockSource.getCheckpointData({ number: lastBlock.checkpointNumber });
    if (existingCheckpoint) {
      this.log.warn(`Refusing to attest to checkpoint proposal whose checkpoint is already on L1`, {
        ...proposalInfo,
        checkpointNumber: lastBlock.checkpointNumber,
      });
      return {
        isValid: false,
        reason: 'checkpoint_already_published',
        checkpointNumber: lastBlock.checkpointNumber,
      };
    }

    // The signed archive names a block of the slot that is followed by more of the proposer's blocks for the same
    // slot: the proposal leaves signed blocks of its own slot out. Whether this node stored those blocks before the
    // proposal arrived is a matter of timing, so the covered blocks are still validated on their own.
    const coveredBlocks = blocks.slice(0, lastBlockIndex + 1);
    const laterBlockNumbers = blocks.slice(lastBlockIndex + 1).map(b => b.number);
    if (laterBlockNumbers.length > 0) {
      this.log.debug(`Checkpoint proposal leaves later blocks of its slot out`, {
        ...proposalInfo,
        lastBlockNumber: lastBlock.number,
        laterBlockNumbers,
      });
    }

    this.log.debug(`Found ${coveredBlocks.length} blocks for slot ${slot}`, {
      ...proposalInfo,
      blockNumbers: coveredBlocks.map(b => b.number),
    });

    const firstBlock = coveredBlocks[0];
    return { blocks: coveredBlocks, firstBlock, checkpointNumber: firstBlock.checkpointNumber, laterBlockNumbers };
  }

  /** Rejects a checkpoint over the block cap, or whose header names another last archive than its first block. */
  private checkCoveredBlocks(
    proposal: CheckpointProposalCore,
    located: LocatedCheckpointBlocks,
    proposalInfo: LogData,
  ): CheckpointProposalValidationFailureResult | undefined {
    const { blocks, firstBlock, checkpointNumber } = located;

    // The checkpoint root circuit caps how many blocks a checkpoint may contain, and L1 cannot check it when the
    // checkpoint is proposed (`ProposedHeader` carries no block count, only `blockHeadersHash`). An over-cap
    // checkpoint would therefore be accepted on L1 and then be unprovable, forcing an epoch reorg, so validators
    // reject it before attesting. An operator-configured limit may only tighten the protocol cap, never relax it.
    const maxBlocksPerCheckpoint = Math.min(
      this.config.maxBlocksPerCheckpoint ?? MAX_BLOCKS_PER_CHECKPOINT,
      MAX_BLOCKS_PER_CHECKPOINT,
    );
    if (blocks.length > maxBlocksPerCheckpoint) {
      this.log.warn(`Checkpoint proposal exceeds maxBlocksPerCheckpoint`, {
        ...proposalInfo,
        blocksInProposal: blocks.length,
        maxBlocksPerCheckpoint,
      });
      return { isValid: false, reason: 'too_many_blocks_in_checkpoint', checkpointNumber };
    }

    // The rebuild derives the header's lastArchiveRoot from the first block's lastArchive (as does the checkpoint
    // circuit), so any other claimed value is an unprovable header; reject it before the Inbox waits and the rebuild.
    const expectedLastArchiveRoot = firstBlock.header.lastArchive.root;
    if (!proposal.checkpointHeader.lastArchiveRoot.equals(expectedLastArchiveRoot)) {
      this.log.warn(`Checkpoint proposal's last archive root does not match its first block`, {
        ...proposalInfo,
        expectedLastArchiveRoot: expectedLastArchiveRoot.toString(),
        proposalLastArchiveRoot: proposal.checkpointHeader.lastArchiveRoot.toString(),
      });
      return { isValid: false, reason: 'last_archive_root_mismatch', checkpointNumber };
    }

    return undefined;
  }

  /**
   * Gathers what the checkpoint rebuild consumes besides the fork: the checkpoint constants, the consumed L1-to-L2
   * messages (waiting out a local sync lag through forced archiver syncs) and the parent checkpoints' out hashes and
   * Inbox rolling hash. Reads that fail unexpectedly propagate.
   */
  private async awaitCheckpointRebuildInputs(
    proposal: CheckpointProposalCore,
    located: LocatedCheckpointBlocks,
    proposalInfo: LogData,
  ): Promise<CheckpointRebuildInputs | CheckpointProposalValidationFailureResult> {
    const slot = proposal.slotNumber;
    const { blocks, firstBlock, checkpointNumber } = located;

    // Get checkpoint constants from first block
    const constants = this.extractCheckpointConstants(firstBlock);

    // The checkpoint's Inbox consumption starts at the leaf count of the block before its first block. Without that
    // block the consumed bundle cannot be derived; an empty bundle would make a valid proposal fail its rolling-hash
    // recomputation and be classified as a proposer offense, so a missing parent is a local fetch failure instead.
    const checkpointStartTotal = await this.getPreBlockConsumedTotal(firstBlock.number);
    if (checkpointStartTotal === undefined) {
      this.log.warn(`Block before checkpoint proposal's first block ${firstBlock.number} is unavailable locally`, {
        ...proposalInfo,
        checkpointNumber,
      });
      return { isValid: false, reason: 'block_fetch_error', checkpointNumber };
    }

    // Streaming Inbox: read the checkpoint's consumed L1-to-L2 message list from the count range between the parent
    // checkpoint's consumed position and the last block's, and confirm it ends at the header's rolling hash. The
    // messages are already in the db from per-block validation; this list drives the checkpoint's rolling-hash
    // recomputation in completeCheckpoint. No bucket or L1 endpoint is resolved here: that is the proposer's and
    // L1's publication check.
    const consumed = await this.awaitCheckpointConsumedMessages(
      slot,
      checkpointStartTotal,
      this.blockLeafCount(blocks[blocks.length - 1]),
      proposal.checkpointHeader.inboxRollingHash,
      proposalInfo,
    );
    if (!consumed.accepted) {
      this.log.warn(`Streaming Inbox checkpoint content check failed, refusing to attest`, {
        ...proposalInfo,
        reason: consumed.reason,
        checkpointNumber,
      });
      return { isValid: false, reason: consumed.reason, checkpointNumber };
    }

    return {
      ...located,
      constants,
      l1ToL2Messages: consumed.messages,
      ...(await this.getCheckpointAncestryInputs(slot, checkpointNumber)),
    };
  }

  /**
   * Compares the rebuilt checkpoint with the proposal: header, archive root and epoch out hash, then the checkpoint's
   * own limits. Returns the first mismatch, or undefined when everything matches.
   */
  private compareRebuiltCheckpoint(
    computedCheckpoint: Checkpoint,
    proposal: CheckpointProposalCore,
    inputs: CheckpointRebuildInputs,
    proposalInfo: LogData,
  ): CheckpointProposalValidationFailureResult | undefined {
    const { checkpointNumber, previousCheckpointOutHashes } = inputs;

    // Compare checkpoint header with proposal
    if (!computedCheckpoint.header.equals(proposal.checkpointHeader)) {
      this.log.warn(`Checkpoint header mismatch`, {
        ...proposalInfo,
        computed: computedCheckpoint.header.toInspect(),
        proposal: proposal.checkpointHeader.toInspect(),
      });
      return { isValid: false, reason: 'checkpoint_header_mismatch', checkpointNumber };
    }

    // Compare archive root with proposal
    if (!computedCheckpoint.archive.root.equals(proposal.archive)) {
      this.log.warn(`Archive root mismatch`, {
        ...proposalInfo,
        computed: computedCheckpoint.archive.root.toString(),
        proposal: proposal.archive.toString(),
      });
      return { isValid: false, reason: 'archive_mismatch', checkpointNumber };
    }

    // Check that the accumulated epoch out hash matches the value in the proposal.
    // The epoch out hash is the accumulated hash of all checkpoint out hashes in the epoch.
    const checkpointOutHash = computedCheckpoint.getCheckpointOutHash();
    const computedEpochOutHash = accumulateCheckpointOutHashes([...previousCheckpointOutHashes, checkpointOutHash]);
    const proposalEpochOutHash = proposal.checkpointHeader.epochOutHash;
    if (!computedEpochOutHash.equals(proposalEpochOutHash)) {
      this.log.warn(`Epoch out hash mismatch`, {
        proposalEpochOutHash: proposalEpochOutHash.toString(),
        computedEpochOutHash: computedEpochOutHash.toString(),
        checkpointOutHash: checkpointOutHash.toString(),
        previousCheckpointOutHashes: previousCheckpointOutHashes.map(h => h.toString()),
        ...proposalInfo,
      });
      return { isValid: false, reason: 'out_hash_mismatch', checkpointNumber };
    }

    // Final round of validations on the checkpoint, just in case. The mana limit is the tracker's live value, which can
    // trail a governance increase on L1 by a polling interval.
    try {
      validateCheckpoint(computedCheckpoint, {
        rollupManaLimit: Number(this.checkpointsBuilder.getFeeConfigProvider().getFeeConfig().manaLimit),
        maxDABlockGas: this.config.validateMaxDABlockGas,
        maxL2BlockGas: this.config.validateMaxL2BlockGas,
        maxTxsPerBlock: this.config.validateMaxTxsPerBlock,
        maxTxsPerCheckpoint: this.config.validateMaxTxsPerCheckpoint,
      });
    } catch (err) {
      this.log.warn(`Checkpoint validation failed: ${err}`, proposalInfo);
      return { isValid: false, reason: 'checkpoint_validation_failed', checkpointNumber };
    }

    return undefined;
  }

  /** Extracts checkpoint global variables from a block. */
  private extractCheckpointConstants(block: L2Block): CheckpointGlobalVariables {
    return pick(
      block.header.globalVariables,
      'chainId',
      'version',
      'slotNumber',
      'timestamp',
      'coinbase',
      'feeRecipient',
      'gasFees',
    );
  }

  /** Triggers blob upload for a checkpoint if the blob client can upload (fire and forget). */
  protected tryUploadBlobsForCheckpoint(proposal: CheckpointProposalCore, proposalInfo: LogData): void {
    if (this.blobClient.canUpload()) {
      void this.uploadBlobsForCheckpoint(proposal, proposalInfo);
    }
  }

  /** Uploads blobs for a checkpoint to the filestore. */
  protected async uploadBlobsForCheckpoint(proposal: CheckpointProposalCore, proposalInfo: LogData): Promise<void> {
    try {
      const lastBlockHeader = (await this.blockSource.getBlockData({ archive: proposal.archive }))?.header;
      if (!lastBlockHeader) {
        this.log.warn(`Failed to get last block header for blob upload`, proposalInfo);
        return;
      }

      const blocks = await this.blockSource.getBlocksForSlot(proposal.slotNumber);
      if (blocks.length === 0) {
        this.log.warn(`No blocks found for blob upload`, proposalInfo);
        return;
      }

      const blockBlobData = blocks.map(b => b.toBlockBlobData());
      const blobFields = encodeCheckpointBlobDataFromBlocks(blockBlobData);
      const blobs: Blob[] = await getBlobsPerL1Block(blobFields);
      if (!(await this.blobClient.sendBlobsToFilestore(blobs))) {
        return;
      }
      this.log.debug(`Uploaded ${blobs.length} blobs to filestore for checkpoint at slot ${proposal.slotNumber}`, {
        ...proposalInfo,
        numBlobs: blobs.length,
      });
    } catch (err) {
      this.log.warn(`Failed to upload blobs for checkpoint: ${err}`, proposalInfo);
    }
  }

  /**
   * Derives proposed checkpoint data from validated blocks and sets it on the archiver, so this node can
   * pipeline building on top of the checkpoint. Does not retry, since validation already waited for the
   * last block to sync.
   */
  private async setProposedCheckpoint(proposal: CheckpointProposalCore): Promise<boolean> {
    if (!this.archiver) {
      return false;
    }
    const blockData = await this.blockSource.getBlockData({ archive: proposal.archive });
    if (!blockData) {
      this.log.debug(`Block data not found for checkpoint proposal archive, cannot set proposed checkpoint`, {
        archive: proposal.archive.toString(),
      });
      return false;
    }

    await this.archiver.addProposedCheckpoint({
      header: proposal.checkpointHeader,
      checkpointNumber: blockData.checkpointNumber,
      startBlock: BlockNumber(blockData.header.getBlockNumber() - blockData.indexWithinCheckpoint),
      blockCount: blockData.indexWithinCheckpoint + 1,
      totalManaUsed: proposal.checkpointHeader.totalManaUsed.toBigInt(),
      feeAssetPriceModifier: proposal.feeAssetPriceModifier,
      signer: proposal.getSender(),
    });
    return true;
  }
}
