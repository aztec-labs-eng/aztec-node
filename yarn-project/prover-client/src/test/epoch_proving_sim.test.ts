import { PROOF_DELAY_MS, WITGEN_DELAY_MS } from '@aztec-labs/bb-prover/test';
import { insertIntoSortedArray } from '@aztec-labs/foundation/array';
import { EpochNumber, SlotNumber } from '@aztec-labs/foundation/branded-types';
import { times } from '@aztec-labs/foundation/collection';
import { ProvingRequestType } from '@aztec-labs/stdlib/proofs';

import { PROOF_TYPES_IN_PRIORITY_ORDER, pickNextProvingJob } from '../proving_broker/proving_broker.js';

// Job represents a proving task with its hierarchical context
type Job = {
  checkpoint: number;
  block: number;
  type: ProvingRequestType;
  // For merge tree tracking (level 0 = root, higher = leaves)
  level?: number;
  index?: number;
  // Custom duration override (used for PUBLIC_VM variance)
  durationMs?: number;
};

/** Queued jobs, indexed by {@link ProvingRequestType}. */
type Queues = Job[][];

// Worker represents an active proving job
type Worker = {
  job: Job;
  start: number;
  end: number;
};

// A finished job together with the window the simulated worker held it for.
type Completion = Job & { start: number; end: number };

// New type definitions for flexible test configuration
// Each public tx group: [count, avmDuration in ms]
type PublicTxGroup = [count: number, avmDurationMs: number];
// Block: [privateTxs, [publicCount, avmDuration], [publicCount, avmDuration], ...]
type Block = [privateTxs: number, ...publicGroups: PublicTxGroup[]];
// Checkpoint is an array of blocks
type Checkpoint = Block[];

type TestConfig = {
  name: string;
  workers: number;
  checkpoints: Checkpoint[];
  /**
   * How many of the leading checkpoints already have their block proofs and inbox parity proof when the simulation
   * starts. Models a partial epoch proof requested mid-epoch: the earlier checkpoints were proven as they arrived,
   * so their checkpoint roots are all runnable at once, while the newest checkpoint starts from its transactions.
   */
  provenSubTrees?: number;
  /**
   * How many of the leading checkpoints the epoch proof covers. The rest only have their blocks proven, as
   * checkpoints that land after a partial proof was requested do. Defaults to all of them.
   */
  requestedCheckpoints?: number;
  /** When each checkpoint lands, by checkpoint index. A checkpoint with no entry is there from the start. */
  arrivalMs?: number[];
  /**
   * Whether the epoch was already over when the prover node started on its checkpoints, as when a node catches up.
   * Every job then carries the epoch's last slot. Otherwise a block-level job carries the slot of its checkpoint
   * and a top-tree job the slot of the last checkpoint its proof covers.
   */
  epochComplete?: boolean;
  /**
   * How long after a proof finishes its dependent jobs are enqueued. The agent that finished takes its next job at
   * once, and the producer only learns of the result when it next polls the broker. Defaults to 0.
   */
  producerDelayMs?: number;
};

// State tracking for dependency resolution
type SimState = {
  // Parity tracking: one InboxParity proof per checkpoint. It is proven from the start of the checkpoint and feeds
  // the checkpoint root rollup, so it runs alongside block production rather than gating any block root.
  inboxParityComplete: Map<number, boolean>;

  // Public tx dependency tracking (aggregate per block)
  // Key format: "checkpoint-block"
  vmComplete: Map<string, number>;
  chonkComplete: Map<string, number>;
  publicBaseEnqueued: Map<string, number>;

  // TX merge tree tracking per block
  // Key format: "checkpoint-block-level"
  txTreeNodes: Map<string, Map<number, boolean>>; // levelKey -> index -> completed
  txTreeComplete: Map<string, boolean>; // block's tx tree root complete
  txTreeLeafCount: Map<string, number>; // total leaves (txs) per block
  txTreeNextLeafIndex: Map<string, number>; // next leaf index to assign per block

  // Per-block guard so a block root is queued exactly once, whichever dependency completes last
  blockRootEnqueued: Map<string, boolean>;

  // Block merge tree tracking per checkpoint
  // Key format: "checkpoint-level"
  blockTreeNodes: Map<string, Map<number, boolean>>;
  blockRootComplete: Map<number, boolean>;

  // Per-checkpoint guard so the checkpoint root is queued exactly once, whichever of its two dependencies lands last
  checkpointRootEnqueued: Map<number, boolean>;

  // Checkpoint merge tree tracking
  checkpointTreeNodes: Map<number, Map<number, boolean>>; // level -> index -> completed
  checkpointRootComplete: Map<number, boolean>;

  // Epoch level
  rootRollupComplete: boolean;

  // Block configuration for determining proof types
  blockConfigs: Map<string, Block>;
  blocksPerCheckpoint: Map<number, number>;
  totalCheckpoints: number;
};

function blockKey(checkpoint: number, block: number): string {
  return `${checkpoint}-${block}`;
}

function treeKey(checkpoint: number, block: number, level: number): string {
  return `${checkpoint}-${block}-${level}`;
}

function checkpointTreeKey(checkpoint: number, level: number): string {
  return `${checkpoint}-${level}`;
}

// ============================================================================
// Unbalanced Tree Functions - Ported from foundation/src/trees/unbalanced_merkle_tree.ts
// ============================================================================

// Get the depth of the maximum balanced tree that can be created with the given number of leaves.
function getMaxBalancedSubtreeDepth(numLeaves: number): number {
  if (numLeaves <= 0) {
    return 0;
  }
  return Math.floor(Math.log2(numLeaves));
}

// Get the maximum depth of an unbalanced tree that can be created with the given number of leaves.
function getMaxUnbalancedTreeDepth(numLeaves: number): number {
  if (numLeaves <= 0) {
    return 0;
  }
  return Math.ceil(Math.log2(numLeaves));
}

function findPosition(
  rootLevel: number,
  leafLevel: number,
  numLeaves: number,
  indexOffset: number,
  targetIndex: number,
): { level: number; indexAtLevel: number } {
  if (numLeaves <= 1) {
    // Single leaf.
    return { level: rootLevel, indexAtLevel: indexOffset };
  }

  // The largest balanced tree that can be created with the given number of leaves.
  const maxBalancedTreeDepth = getMaxBalancedSubtreeDepth(numLeaves);
  const numBalancedLeaves = 2 ** maxBalancedTreeDepth;
  const numRemainingLeaves = numLeaves - numBalancedLeaves;

  if (targetIndex < numBalancedLeaves) {
    // Target is in the balanced tree.
    // - If numRemainingLeaves is 0: this balanced tree is grown from the current root.
    // - If numRemainingLeaves is not 0: the remaining leaves will form another tree, which will become the right child of the root.
    //   And the balanced tree will be the left child of the root.
    //   There will be an extra level between the root of the balanced tree and the current root.
    const extraLevel = numRemainingLeaves ? 1 : 0;
    return { level: rootLevel + maxBalancedTreeDepth + extraLevel, indexAtLevel: indexOffset + targetIndex };
  } else {
    // Target is in the right branch.
    const rightBranchMaxLevel = getMaxUnbalancedTreeDepth(numRemainingLeaves);
    const shiftedUp = leafLevel - rootLevel - rightBranchMaxLevel - 1;
    const nextLeafLevel = leafLevel - shiftedUp;
    const newIndexOffset = (indexOffset + numBalancedLeaves) >> shiftedUp;
    const shiftedTargetIndex = targetIndex - numBalancedLeaves;
    return findPosition(rootLevel + 1, nextLeafLevel, numRemainingLeaves, newIndexOffset, shiftedTargetIndex);
  }
}

// Find the level and index for a leaf in an unbalanced tree.
// This is the key function that places leaves at different levels based on the tree structure.
function findLeafLevelAndIndex(numLeaves: number, leafIndex: number): { level: number; indexAtLevel: number } {
  if (numLeaves <= 0) {
    return { level: 0, indexAtLevel: 0 };
  }
  const maxLevel = getMaxUnbalancedTreeDepth(numLeaves);
  return findPosition(0, maxLevel, numLeaves, 0, leafIndex);
}

// ============================================================================
// Basic Tree Helper Functions
// ============================================================================

// Get parent index from child index
function getParentIndex(index: number): number {
  return Math.floor(index / 2);
}

// Get sibling index
function getSiblingIndex(index: number): number {
  return index % 2 === 0 ? index + 1 : index - 1;
}

function getJobDuration(job: Job): number {
  if (job.durationMs !== undefined) {
    return job.durationMs;
  }
  return WITGEN_DELAY_MS[job.type] + PROOF_DELAY_MS[job.type];
}

function getBlockRootType(txCount: number): ProvingRequestType {
  if (txCount === 0) {
    return ProvingRequestType.BLOCK_ROOT_NO_TXS_ROLLUP;
  }
  if (txCount === 1) {
    return ProvingRequestType.BLOCK_ROOT_SINGLE_TX_ROLLUP;
  }
  return ProvingRequestType.BLOCK_ROOT_ROLLUP;
}

function getCheckpointRootType(blockCount: number): ProvingRequestType {
  return blockCount === 1
    ? ProvingRequestType.CHECKPOINT_ROOT_SINGLE_BLOCK_ROLLUP
    : ProvingRequestType.CHECKPOINT_ROOT_ROLLUP;
}

function createJob(
  checkpoint: number,
  block: number,
  type: ProvingRequestType,
  level?: number,
  index?: number,
  durationMs?: number,
): Job {
  return { checkpoint, block, type, level, index, durationMs };
}

// Helper to calculate total txs from a block
function getBlockTxCount(block: Block): { privateTxs: number; publicTxs: number; totalTxs: number } {
  const privateTxs = block[0];
  const publicGroups = block.slice(1) as PublicTxGroup[];
  const publicTxs = publicGroups.reduce((sum, [count]) => sum + count, 0);
  return { privateTxs, publicTxs, totalTxs: privateTxs + publicTxs };
}

function initializeState(checkpoints: Checkpoint[]): SimState {
  const state: SimState = {
    inboxParityComplete: new Map(),
    vmComplete: new Map(),
    chonkComplete: new Map(),
    publicBaseEnqueued: new Map(),
    txTreeNodes: new Map(),
    txTreeComplete: new Map(),
    txTreeLeafCount: new Map(),
    txTreeNextLeafIndex: new Map(),
    blockRootEnqueued: new Map(),
    blockTreeNodes: new Map(),
    blockRootComplete: new Map(),
    checkpointRootEnqueued: new Map(),
    checkpointTreeNodes: new Map(),
    checkpointRootComplete: new Map(),
    rootRollupComplete: false,
    blockConfigs: new Map(),
    blocksPerCheckpoint: new Map(),
    totalCheckpoints: checkpoints.length,
  };

  // Initialize per-checkpoint and per-block state
  for (let cp = 1; cp <= checkpoints.length; cp++) {
    const blocks = checkpoints[cp - 1];
    state.blocksPerCheckpoint.set(cp, blocks.length);
    state.inboxParityComplete.set(cp, false);
    state.blockRootComplete.set(cp, false);
    state.checkpointRootEnqueued.set(cp, false);
    state.checkpointRootComplete.set(cp, false);

    for (let b = 1; b <= blocks.length; b++) {
      const key = blockKey(cp, b);
      const block = blocks[b - 1];
      const { totalTxs } = getBlockTxCount(block);

      state.blockConfigs.set(key, block);
      state.blockRootEnqueued.set(key, false);
      state.vmComplete.set(key, 0);
      state.chonkComplete.set(key, 0);
      state.publicBaseEnqueued.set(key, 0);
      state.txTreeLeafCount.set(key, totalTxs);
      state.txTreeNextLeafIndex.set(key, 0);
      state.txTreeComplete.set(key, totalTxs === 0); // Empty blocks are immediately complete
    }
  }

  return state;
}

function enqueueCheckpoint(
  cp: number,
  queues: Queues,
  checkpoints: Checkpoint[],
  state: SimState,
  provenSubTrees: number,
): void {
  const blocks = checkpoints[cp - 1];

  if (cp <= provenSubTrees) {
    state.inboxParityComplete.set(cp, true);
    state.blockRootComplete.set(cp, true);
    tryEnqueueCheckpointRoot(cp, state, queues);
    return;
  }

  // assume every checkpoint includes cross-chain messages: one InboxParity proof per checkpoint
  queues[ProvingRequestType.INBOX_PARITY].push(createJob(cp, 1, ProvingRequestType.INBOX_PARITY));

  for (let b = 1; b <= blocks.length; b++) {
    const block = blocks[b - 1];
    const privateTxs = block[0];
    const publicGroups = block.slice(1) as PublicTxGroup[];

    // A block with no txs has no base or merge proof whose completion would queue its block root, so it is queued
    // as soon as the block starts. This holds wherever the block sits in the checkpoint.
    if (getBlockTxCount(block).totalTxs === 0) {
      tryEnqueueBlockRoot(cp, b, state, queues);
    }

    // Add private tx base rollups
    if (privateTxs > 0) {
      queues[ProvingRequestType.PRIVATE_TX_BASE_ROLLUP].push(
        ...times(privateTxs, () => createJob(cp, b, ProvingRequestType.PRIVATE_TX_BASE_ROLLUP)),
      );
    }

    // Add public tx jobs (VM + Chonk for each group)
    for (const [count, avmDuration] of publicGroups) {
      queues[ProvingRequestType.PUBLIC_VM].push(
        ...times(count, () => createJob(cp, b, ProvingRequestType.PUBLIC_VM, undefined, undefined, avmDuration)),
      );
      queues[ProvingRequestType.PUBLIC_CHONK_VERIFIER].push(
        ...times(count, () => createJob(cp, b, ProvingRequestType.PUBLIC_CHONK_VERIFIER)),
      );
    }
  }
}

function enqueueDependentJobs(job: Job, state: SimState, queues: Queues, checkpointCount: number): void {
  const { checkpoint, block, type } = job;
  const key = blockKey(checkpoint, block);

  switch (type) {
    case ProvingRequestType.INBOX_PARITY: {
      state.inboxParityComplete.set(checkpoint, true);
      tryEnqueueCheckpointRoot(checkpoint, state, queues);
      break;
    }

    case ProvingRequestType.PUBLIC_VM: {
      const vmCount = (state.vmComplete.get(key) ?? 0) + 1;
      state.vmComplete.set(key, vmCount);
      tryEnqueuePublicBase(checkpoint, block, state, queues);
      break;
    }

    case ProvingRequestType.PUBLIC_CHONK_VERIFIER: {
      const chonkCount = (state.chonkComplete.get(key) ?? 0) + 1;
      state.chonkComplete.set(key, chonkCount);
      tryEnqueuePublicBase(checkpoint, block, state, queues);
      break;
    }

    case ProvingRequestType.PUBLIC_TX_BASE_ROLLUP:
    case ProvingRequestType.PRIVATE_TX_BASE_ROLLUP: {
      handleBaseRollupComplete(checkpoint, block, state, queues);
      break;
    }

    case ProvingRequestType.TX_MERGE_ROLLUP: {
      handleTxMergeComplete(checkpoint, block, job.level!, job.index!, state, queues);
      break;
    }

    case ProvingRequestType.BLOCK_ROOT_ROLLUP:
    case ProvingRequestType.BLOCK_ROOT_SINGLE_TX_ROLLUP:
    case ProvingRequestType.BLOCK_ROOT_NO_TXS_ROLLUP: {
      handleBlockRootComplete(checkpoint, block, state, queues);
      break;
    }

    case ProvingRequestType.BLOCK_MERGE_ROLLUP: {
      handleBlockMergeComplete(checkpoint, job.level!, job.index!, state, queues);
      break;
    }

    case ProvingRequestType.CHECKPOINT_ROOT_ROLLUP:
    case ProvingRequestType.CHECKPOINT_ROOT_SINGLE_BLOCK_ROLLUP: {
      handleCheckpointRootComplete(checkpoint, state, queues, checkpointCount);
      break;
    }

    case ProvingRequestType.CHECKPOINT_MERGE_ROLLUP: {
      handleCheckpointMergeComplete(job.level!, job.index!, state, queues);
      break;
    }

    case ProvingRequestType.CHECKPOINT_PADDING_ROLLUP: {
      // Padding complete, can now do root rollup
      queues[ProvingRequestType.ROOT_ROLLUP].push(createJob(1, 1, ProvingRequestType.ROOT_ROLLUP));
      break;
    }

    case ProvingRequestType.ROOT_ROLLUP: {
      state.rootRollupComplete = true;
      break;
    }
  }
}

function tryEnqueuePublicBase(checkpoint: number, block: number, state: SimState, queue: Queues): void {
  const key = blockKey(checkpoint, block);
  const vmCount = state.vmComplete.get(key) ?? 0;
  const chonkCount = state.chonkComplete.get(key) ?? 0;
  const alreadyEnqueued = state.publicBaseEnqueued.get(key) ?? 0;

  const canEnqueue = Math.min(vmCount, chonkCount) - alreadyEnqueued;
  if (canEnqueue > 0) {
    queue[ProvingRequestType.PUBLIC_TX_BASE_ROLLUP].push(
      ...times(canEnqueue, () => createJob(checkpoint, block, ProvingRequestType.PUBLIC_TX_BASE_ROLLUP)),
    );
    state.publicBaseEnqueued.set(key, alreadyEnqueued + canEnqueue);
  }
}

function handleBaseRollupComplete(checkpoint: number, blk: number, state: SimState, queues: Queues): void {
  const key = blockKey(checkpoint, blk);
  const blockConfig = state.blockConfigs.get(key)!;
  const { totalTxs } = getBlockTxCount(blockConfig);

  // Get the next leaf index and use findLeafLevelAndIndex to determine its position
  const leafIndex = state.txTreeNextLeafIndex.get(key)!;
  state.txTreeNextLeafIndex.set(key, leafIndex + 1);

  // Use the unbalanced tree algorithm to find where this leaf goes
  const { level, indexAtLevel } = findLeafLevelAndIndex(totalTxs, leafIndex);

  // Get or create the level tracking
  const levelKey = treeKey(checkpoint, blk, level);
  if (!state.txTreeNodes.has(levelKey)) {
    state.txTreeNodes.set(levelKey, new Map());
  }
  state.txTreeNodes.get(levelKey)!.set(indexAtLevel, true);

  // Special case: single tx block goes straight to block root
  if (totalTxs === 1) {
    state.txTreeComplete.set(key, true);
    tryEnqueueBlockRoot(checkpoint, blk, state, queues);
    return;
  }

  // Check if sibling exists to create merge
  tryEnqueueTxMerge(checkpoint, blk, level, indexAtLevel, state, queues);
}

function tryEnqueueTxMerge(
  checkpoint: number,
  block: number,
  level: number,
  index: number,
  state: SimState,
  queues: Queues,
): void {
  const key = blockKey(checkpoint, block);

  // At root level, we're done
  if (level === 0) {
    state.txTreeComplete.set(key, true);
    tryEnqueueBlockRoot(checkpoint, block, state, queues);
    return;
  }

  const levelKey = treeKey(checkpoint, block, level);
  const nodes = state.txTreeNodes.get(levelKey) ?? new Map();

  const siblingIndex = getSiblingIndex(index);

  // Check if sibling exists
  if (nodes.has(siblingIndex)) {
    const parentLevel = level - 1;
    // The two nodes under the root go into the block root directly, as in the orchestrator: no merge at level 0.
    if (parentLevel === 0) {
      tryEnqueueTxMerge(checkpoint, block, 0, 0, state, queues);
      return;
    }
    // Both children ready, enqueue merge at parent level
    const parentIndex = getParentIndex(index);
    queues[ProvingRequestType.TX_MERGE_ROLLUP].push(
      createJob(checkpoint, block, ProvingRequestType.TX_MERGE_ROLLUP, parentLevel, parentIndex),
    );
  }
}

function handleTxMergeComplete(
  checkpoint: number,
  blk: number,
  level: number,
  index: number,
  state: SimState,
  queues: Queues,
): void {
  const levelKey = treeKey(checkpoint, blk, level);

  // Mark this node as complete
  if (!state.txTreeNodes.has(levelKey)) {
    state.txTreeNodes.set(levelKey, new Map());
  }
  state.txTreeNodes.get(levelKey)!.set(index, true);

  // Check for next merge or completion
  tryEnqueueTxMerge(checkpoint, blk, level, index, state, queues);
}

function tryEnqueueBlockRoot(checkpoint: number, blk: number, state: SimState, queue: Queues): void {
  const key = blockKey(checkpoint, blk);

  if (state.blockRootEnqueued.get(key)) {
    return;
  }

  // A block root depends only on its own tx tree. The checkpoint's parity proof is not a dependency.
  if (!state.txTreeComplete.get(key)) {
    return;
  }

  const { totalTxs } = getBlockTxCount(state.blockConfigs.get(key)!);
  state.blockRootEnqueued.set(key, true);

  const blockRootType = getBlockRootType(totalTxs);
  queue[blockRootType].push(createJob(checkpoint, blk, blockRootType));
}

function handleBlockRootComplete(checkpoint: number, block: number, state: SimState, queues: Queues): void {
  const numBlocks = state.blocksPerCheckpoint.get(checkpoint)!;
  const leafIndex = block - 1; // 0-indexed

  // Use the unbalanced tree algorithm to find where this block goes
  const { level, indexAtLevel } = findLeafLevelAndIndex(numBlocks, leafIndex);

  // Track at computed level
  const levelKey = checkpointTreeKey(checkpoint, level);
  if (!state.blockTreeNodes.has(levelKey)) {
    state.blockTreeNodes.set(levelKey, new Map());
  }
  state.blockTreeNodes.get(levelKey)!.set(indexAtLevel, true);

  // Single block goes straight to checkpoint root
  if (numBlocks === 1) {
    state.blockRootComplete.set(checkpoint, true);
    tryEnqueueCheckpointRoot(checkpoint, state, queues);
    return;
  }

  // Check for block merge
  tryEnqueueBlockMerge(checkpoint, level, indexAtLevel, state, queues);
}

function tryEnqueueBlockMerge(checkpoint: number, level: number, index: number, state: SimState, queue: Queues): void {
  // At root level, we're done with block tree
  if (level === 0) {
    state.blockRootComplete.set(checkpoint, true);
    tryEnqueueCheckpointRoot(checkpoint, state, queue);
    return;
  }

  const levelKey = checkpointTreeKey(checkpoint, level);
  const nodes = state.blockTreeNodes.get(levelKey) ?? new Map();

  const siblingIndex = getSiblingIndex(index);

  if (nodes.has(siblingIndex)) {
    const parentLevel = level - 1;
    // The two nodes under the root go into the checkpoint root directly: no merge at level 0.
    if (parentLevel === 0) {
      tryEnqueueBlockMerge(checkpoint, 0, 0, state, queue);
      return;
    }
    const parentIndex = getParentIndex(index);
    queue[ProvingRequestType.BLOCK_MERGE_ROLLUP].push(
      createJob(checkpoint, 0, ProvingRequestType.BLOCK_MERGE_ROLLUP, parentLevel, parentIndex),
    );
  }
}

function handleBlockMergeComplete(
  checkpoint: number,
  level: number,
  index: number,
  state: SimState,
  queues: Queues,
): void {
  const levelKey = checkpointTreeKey(checkpoint, level);
  if (!state.blockTreeNodes.has(levelKey)) {
    state.blockTreeNodes.set(levelKey, new Map());
  }
  state.blockTreeNodes.get(levelKey)!.set(index, true);

  tryEnqueueBlockMerge(checkpoint, level, index, state, queues);
}

// The checkpoint root joins the two independent branches of a checkpoint: its reduced block tree and its single
// InboxParity proof. Called whenever either lands, so whichever is last drives the enqueue.
function tryEnqueueCheckpointRoot(checkpoint: number, state: SimState, queues: Queues): void {
  if (state.checkpointRootEnqueued.get(checkpoint)) {
    return;
  }

  if (!state.blockRootComplete.get(checkpoint) || !state.inboxParityComplete.get(checkpoint)) {
    return;
  }

  // A checkpoint beyond the requested ones is not part of the epoch proof: only its blocks are proven.
  if (checkpoint > state.totalCheckpoints) {
    return;
  }

  state.checkpointRootEnqueued.set(checkpoint, true);

  const numBlocks = state.blocksPerCheckpoint.get(checkpoint)!;
  const checkpointRootType = getCheckpointRootType(numBlocks);
  queues[checkpointRootType].push(createJob(checkpoint, 0, checkpointRootType));
}

function handleCheckpointRootComplete(
  checkpoint: number,
  state: SimState,
  queues: Queues,
  checkpointCount: number,
): void {
  state.checkpointRootComplete.set(checkpoint, true);

  const leafIndex = checkpoint - 1; // 0-indexed

  // Use the unbalanced tree algorithm to find where this checkpoint goes
  const { level, indexAtLevel } = findLeafLevelAndIndex(checkpointCount, leafIndex);

  // Initialize checkpoint tree level tracking
  if (!state.checkpointTreeNodes.has(level)) {
    state.checkpointTreeNodes.set(level, new Map());
  }
  state.checkpointTreeNodes.get(level)!.set(indexAtLevel, true);

  // Single checkpoint needs padding before root rollup
  if (checkpointCount === 1) {
    queues[ProvingRequestType.CHECKPOINT_PADDING_ROLLUP].push(
      createJob(1, 0, ProvingRequestType.CHECKPOINT_PADDING_ROLLUP),
    );
    return;
  }

  tryEnqueueCheckpointMerge(level, indexAtLevel, state, queues);
}

function tryEnqueueCheckpointMerge(level: number, index: number, state: SimState, queues: Queues): void {
  // At root level, enqueue root rollup
  if (level === 0) {
    queues[ProvingRequestType.ROOT_ROLLUP].push(createJob(1, 0, ProvingRequestType.ROOT_ROLLUP));
    return;
  }

  const nodes = state.checkpointTreeNodes.get(level) ?? new Map();
  const siblingIndex = getSiblingIndex(index);

  if (nodes.has(siblingIndex)) {
    const parentLevel = level - 1;
    // The two nodes under the root go into the root rollup directly: no merge at level 0.
    if (parentLevel === 0) {
      tryEnqueueCheckpointMerge(0, 0, state, queues);
      return;
    }
    const parentIndex = getParentIndex(index);
    queues[ProvingRequestType.CHECKPOINT_MERGE_ROLLUP].push(
      createJob(0, 0, ProvingRequestType.CHECKPOINT_MERGE_ROLLUP, parentLevel, parentIndex),
    );
  }
}

function handleCheckpointMergeComplete(level: number, index: number, state: SimState, queues: Queues): void {
  if (!state.checkpointTreeNodes.has(level)) {
    state.checkpointTreeNodes.set(level, new Map());
  }
  state.checkpointTreeNodes.get(level)!.set(index, true);

  tryEnqueueCheckpointMerge(level, index, state, queues);
}

const TOP_TREE_TYPES = [
  ProvingRequestType.CHECKPOINT_ROOT_ROLLUP,
  ProvingRequestType.CHECKPOINT_ROOT_SINGLE_BLOCK_ROLLUP,
  ProvingRequestType.CHECKPOINT_MERGE_ROLLUP,
  ProvingRequestType.CHECKPOINT_PADDING_ROLLUP,
  ProvingRequestType.ROOT_ROLLUP,
];

/**
 * Picks jobs with the broker's `pickNextProvingJob`. As in the broker, each proof type offers the job of its queue
 * with the lowest priority slot.
 */
function assignWork(
  queues: Queues,
  workers: Worker[],
  start: number,
  availableWorkers: number,
  prioritySlotOf: (job: Job) => SlotNumber,
): void {
  const schedulable = (job: Job) => ({
    job,
    type: job.type,
    epochNumber: EpochNumber(1),
    prioritySlot: prioritySlotOf(job),
  });
  while (workers.length < availableWorkers) {
    const heads = PROOF_TYPES_IN_PRIORITY_ORDER.flatMap(proofType => {
      const queue = queues[proofType].map(schedulable);
      const lowestSlot = Math.min(...queue.map(job => job.prioritySlot));
      return queue.filter(job => job.prioritySlot === lowestSlot).slice(0, 1);
    });
    const selected = pickNextProvingJob(heads);
    if (!selected) {
      break;
    }
    const queue = queues[selected.job.type];
    queue.splice(queue.indexOf(selected.job), 1);
    insertIntoSortedArray(
      workers,
      { job: selected.job, start, end: start + getJobDuration(selected.job) },
      cmpWorkerByEnd,
    );
  }
}

function cmpWorkerByEnd(a: Worker, b: Worker): -1 | 0 | 1 {
  return a.end < b.end ? -1 : a.end === b.end ? 0 : 1;
}

type WorkerActivityPoint = {
  time: number;
  activeWorkers: number;
  jobsRemaining: number;
  cumulativeWorkerMs: number;
};

type SimulationResult = {
  config: {
    name: string;
    workerCount: number;
    checkpointCount: number;
    totalTxs: number;
  };
  results: {
    totalTimeMs: number;
    totalJobs: number;
    workerUtilization: number;
    jobBreakdown: Record<string, number>;
    workerActivity: WorkerActivityPoint[];
    completions: Completion[];
  };
};

/** Simulates proving the checkpoints as one epoch. Workers take jobs in the broker's priority order. */
function runSimulationWithConfig(config: TestConfig): SimulationResult {
  const { name, workers: workerCount, checkpoints } = config;
  const requested = config.requestedCheckpoints ?? checkpoints.length;
  const state = initializeState(checkpoints);
  state.totalCheckpoints = requested;
  const queues: Queues = times(Object.values(ProvingRequestType).length, () => []);
  const workerPool: Worker[] = [];
  const completed: Completion[] = [];

  // The slot the producer sends with each job, see `TestConfig.epochComplete`. Checkpoint `n` is in slot `n`.
  const prioritySlotOf = (job: Job) => {
    if (config.epochComplete) {
      return SlotNumber(checkpoints.length);
    }
    return SlotNumber(TOP_TREE_TYPES.includes(job.type) ? requested : job.checkpoint);
  };

  // Jobs enter the queues at these times: when a checkpoint lands, and when the producer learns that a proof
  // finished and enqueues the jobs that depend on it.
  const arrivals: { time: number; enqueue: () => void }[] = [];
  const addArrival = (time: number, enqueue: () => void) =>
    insertIntoSortedArray(arrivals, { time, enqueue }, (a, b) => (a.time < b.time ? -1 : a.time === b.time ? 0 : 1));
  for (let cp = 1; cp <= checkpoints.length; cp++) {
    addArrival(config.arrivalMs?.[cp - 1] ?? 0, () =>
      enqueueCheckpoint(cp, queues, checkpoints, state, config.provenSubTrees ?? 0),
    );
  }
  const enqueueArrivalsUpTo = (now: number) => {
    while (arrivals.length > 0 && arrivals[0].time <= now) {
      arrivals.shift()!.enqueue();
    }
  };
  enqueueArrivalsUpTo(0);

  let time = 0;
  let totalWorkerTime = 0;
  let cumulativeWorkerMs = 0;
  const workerActivity: WorkerActivityPoint[] = [];

  // Initial assignment
  assignWork(queues, workerPool, time, workerCount, prioritySlotOf);

  // Record initial worker activity
  workerActivity.push({
    time,
    activeWorkers: workerPool.length,
    jobsRemaining: 0,
    cumulativeWorkerMs: 0,
  });

  while (workerPool.length > 0 || arrivals.length > 0) {
    // Find the next completion or the next checkpoint to land
    const nextTime = Math.min(workerPool[0]?.end ?? Infinity, arrivals[0]?.time ?? Infinity);

    // Calculate worker utilization for this time slice
    const timeSlice = nextTime - time;
    totalWorkerTime += workerPool.length * timeSlice;
    cumulativeWorkerMs += workerPool.length * timeSlice;
    time = nextTime;

    // Collect all workers that complete at this time
    const justCompleted: Worker[] = [];
    while (workerPool.length > 0 && workerPool[0].end === time) {
      justCompleted.push(workerPool.shift()!);
    }

    // Process completions and enqueue dependent jobs
    for (const worker of justCompleted) {
      completed.push({ ...worker.job, start: worker.start, end: worker.end });
      addArrival(time + (config.producerDelayMs ?? 0), () =>
        enqueueDependentJobs(worker.job, state, queues, requested),
      );
    }
    enqueueArrivalsUpTo(time);

    // Assign available workers to new jobs
    assignWork(queues, workerPool, time, workerCount, prioritySlotOf);

    // Record worker activity at this time step
    workerActivity.push({
      time,
      activeWorkers: workerPool.length,
      jobsRemaining: 0,
      cumulativeWorkerMs,
    });
  }

  // Calculate job breakdown
  const jobBreakdown: Record<string, number> = {};
  for (const job of completed) {
    const typeName = ProvingRequestType[job.type];
    jobBreakdown[typeName] = (jobBreakdown[typeName] ?? 0) + 1;
  }

  // Worker utilization = actual worker time / (total time * worker count)
  const maxWorkerTime = time * workerCount;
  const workerUtilization = maxWorkerTime > 0 ? totalWorkerTime / maxWorkerTime : 0;

  // Calculate total txs
  let totalTxs = 0;
  for (const checkpoint of checkpoints) {
    for (const blk of checkpoint) {
      const { totalTxs: blockTxs } = getBlockTxCount(blk);
      totalTxs += blockTxs;
    }
  }

  return {
    config: {
      name,
      workerCount,
      checkpointCount: checkpoints.length,
      totalTxs,
    },
    results: {
      totalTimeMs: time,
      totalJobs: completed.length,
      workerUtilization,
      jobBreakdown,
      workerActivity,
      completions: completed,
    },
  };
}

// Helper to create N empty checkpoints (1 block each, 0 txs)
function emptyCheckpoints(n: number): Checkpoint[] {
  return times(n, () => [[0]]);
}

function cheapPublicTxs(epochSize: number, ...txsCounts: number[]): Checkpoint[] {
  const checkpoints: Checkpoint[] = txsCounts.map(count => [[0, [count, 15_000]]]); // chonk-verify takes approx 16s so AVM takign less than 16s will not matter
  if (epochSize > checkpoints.length) {
    checkpoints.push(...times(epochSize - checkpoints.length, (): Checkpoint => [[0]]));
  }

  return checkpoints;
}

function expensivePublicTxs(epochSize: number, ...txsCounts: number[]): Checkpoint[] {
  const checkpoints: Checkpoint[] = txsCounts.map(count => [[0, [count, 150_000]]]); // 2.5 minutes
  if (epochSize > checkpoints.length) {
    checkpoints.push(...times(epochSize - checkpoints.length, (): Checkpoint => [[0]]));
  }

  return checkpoints;
}

const testConfigs: TestConfig[] = [
  {
    name: 'ignition (with checkpoints + messages)',
    workers: 4,
    checkpoints: emptyCheckpoints(32),
  },
  {
    name: 'next-net (with messages)',
    workers: 4,
    checkpoints: cheapPublicTxs(32, 1, 1, 1, 1, 1),
  },

  // falls below performance target
  //{
  //  name: 'alpha 1tps public txs, 100 workers, with messages',
  //  workers: 100,
  //  checkpoints: cheapPublicTxs(30, ...times(30, () => 72)),
  //  messages: true,
  //},

  {
    name: 'alpha 1tps public txs, 250 workers, with messages',
    workers: 250,
    checkpoints: cheapPublicTxs(32, ...times(32, () => 72)),
  },

  // falls below performance target
  //{
  //  name: 'alpha 1tps expensive public txs, 250 workers, with messages',
  //  workers: 250,
  //  checkpoints: expensivePublicTxs(32, ...times(32, () => 72)),
  //},

  {
    name: 'alpha 1tps public txs, 500 workers, with messages',
    workers: 500,
    checkpoints: cheapPublicTxs(32, ...times(32, () => 72)),
  },

  {
    name: 'alpha 1tps expensive public txs, 500 workers, with messages',
    workers: 500,
    checkpoints: expensivePublicTxs(32, ...times(32, () => 72)),
  },

  {
    name: 'alpha 1tps public txs 1000 workers, with messages',
    workers: 1000,
    checkpoints: cheapPublicTxs(32, ...times(32, () => 72)),
  },

  {
    name: 'alpha 1tps expensive public txs 1000 workers, with messages',
    workers: 1000,
    checkpoints: expensivePublicTxs(32, ...times(32, () => 72)),
  },
];

describe('epoch proving simulation', () => {
  const allResults: SimulationResult[] = [];

  // Every checkpoint is queued at the start, which is what a node catching up on a finished epoch does.
  it.each(testConfigs)('$name', config => {
    const result = runSimulationWithConfig({ ...config, epochComplete: true });
    allResults.push(result);

    //console.log(`=== ${config.name} ===`);
    //console.log(`Total Time: ${(result.results.totalTimeMs / 1000 / 60).toFixed(2)} minutes`);
    //console.log(`Total Jobs: ${result.results.totalJobs}`);

    expect(result.results.jobBreakdown['ROOT_ROLLUP']).toBe(1);
    expect(result.results.totalTimeMs).toBeLessThan(30 * 72 * 1000); // targeting root rollup in less than 30 slots
  });

  // Ordered by their own slots, the short jobs of early checkpoints go ahead of the long AVM proofs of later ones,
  // and the epoch proof waits for those.
  it('proves an epoch queued at once sooner under one shared slot than under each checkpoint slot', () => {
    const config = testConfigs.find(c => c.name === 'alpha 1tps expensive public txs 1000 workers, with messages')!;
    const sharedSlot = runSimulationWithConfig({ ...config, epochComplete: true }).results.totalTimeMs;
    const ownSlots = runSimulationWithConfig(config).results.totalTimeMs;

    expect(sharedSlot).toBeLessThan(ownSlots);
  });
});

const BLOCK_ROOT_TYPES = [
  ProvingRequestType.BLOCK_ROOT_ROLLUP,
  ProvingRequestType.BLOCK_ROOT_SINGLE_TX_ROLLUP,
  ProvingRequestType.BLOCK_ROOT_NO_TXS_ROLLUP,
];

const CHECKPOINT_ROOT_TYPES = [
  ProvingRequestType.CHECKPOINT_ROOT_ROLLUP,
  ProvingRequestType.CHECKPOINT_ROOT_SINGLE_BLOCK_ROLLUP,
];

function simulate(name: string, checkpoints: Checkpoint[], workers: number): SimulationResult {
  return runSimulationWithConfig({ name, workers, checkpoints });
}

function completionsOf(result: SimulationResult, types: ProvingRequestType[]): Completion[] {
  return result.results.completions.filter(c => types.includes(c.type));
}

function soleCompletion(result: SimulationResult, types: ProvingRequestType[]): Completion {
  const found = completionsOf(result, types);
  expect(found).toHaveLength(1);
  return found[0];
}

// The moment a checkpoint's block tree is fully reduced: the last block root or block merge to finish for it.
function blockTreeReadyAt(result: SimulationResult, checkpoint: number): number {
  const ends = completionsOf(result, [...BLOCK_ROOT_TYPES, ProvingRequestType.BLOCK_MERGE_ROLLUP])
    .filter(c => c.checkpoint === checkpoint)
    .map(c => c.end);
  return Math.max(...ends);
}

const TX_LEVEL_TYPES = [
  ProvingRequestType.PUBLIC_CHONK_VERIFIER,
  ProvingRequestType.PUBLIC_VM,
  ProvingRequestType.PUBLIC_TX_BASE_ROLLUP,
  ProvingRequestType.PRIVATE_TX_BASE_ROLLUP,
  ProvingRequestType.TX_MERGE_ROLLUP,
];

// A partial epoch proof is requested mid-epoch. The earlier checkpoints were proven as they arrived, so all their
// checkpoint roots become runnable together. The newest checkpoint has only just landed.
describe('partial epoch proof requested mid-epoch', () => {
  const provenCheckpoints = 15;
  const newest = provenCheckpoints + 1;
  const workers = 4;

  it('starts on the newest checkpoint transactions without waiting for the other checkpoint roots', () => {
    const result = runSimulationWithConfig({
      name: 'newest checkpoint with transactions',
      workers,
      checkpoints: [...emptyCheckpoints(provenCheckpoints), [[1, [3, 15_000]]]],
      provenSubTrees: provenCheckpoints,
    });

    const txJobs = completionsOf(result, TX_LEVEL_TYPES).filter(c => c.checkpoint === newest);
    expect(Math.min(...txJobs.map(c => c.start))).toBe(0);
    // The newest checkpoint is the last one whose root can start, so its block tree bounds the whole request.
    const otherRootsDone = Math.max(
      ...completionsOf(result, CHECKPOINT_ROOT_TYPES)
        .filter(c => c.checkpoint !== newest)
        .map(c => c.end),
    );
    expect(blockTreeReadyAt(result, newest)).toBeLessThan(otherRootsDone);
  });

  // Checkpoints keep landing in the epoch after the request. Their blocks are not part of the requested proof.
  describe('with checkpoints landing after the request', () => {
    const laterCheckpoints = 4;
    const slotMs = 72_000;
    const busyCheckpoint: Checkpoint = [[4, [3, 15_000]]];
    const run = (later: number, everyMs = slotMs) =>
      runSimulationWithConfig({
        name: `${later} checkpoints after the request`,
        workers,
        checkpoints: [...emptyCheckpoints(provenCheckpoints), busyCheckpoint, ...times(later, () => busyCheckpoint)],
        provenSubTrees: provenCheckpoints,
        requestedCheckpoints: newest,
        arrivalMs: [...times(newest, () => 0), ...times(later, i => (i + 1) * everyMs)],
        producerDelayMs: 1000,
      });
    const requestDoneAt = (result: SimulationResult) => soleCompletion(result, [ProvingRequestType.ROOT_ROLLUP]).end;

    // An agent that finishes a job of the proof takes its next job before the producer has enqueued the job that
    // follows, so a later checkpoint can take that agent. It cannot do more than that. Every later checkpoint lands
    // before the proof is done.
    it.each([
      [laterCheckpoints, slotMs],
      [3 * laterCheckpoints, slotMs / 2],
    ])('delays the requested proof by less than a slot when %s more checkpoints land', (later, everyMs) => {
      expect(later * everyMs).toBeLessThan(requestDoneAt(run(0)));
      expect(requestDoneAt(run(later, everyMs)) - requestDoneAt(run(0))).toBeLessThan(slotMs);
    });

    it('still proves the blocks of the later checkpoints', () => {
      const result = run(laterCheckpoints);
      const provenCheckpointsWithBlocks = new Set(completionsOf(result, BLOCK_ROOT_TYPES).map(c => c.checkpoint));
      expect(provenCheckpointsWithBlocks).toEqual(new Set(times(laterCheckpoints + 1, i => newest + i)));
      expect(completionsOf(result, CHECKPOINT_ROOT_TYPES)).toHaveLength(newest);
    });
  });

  // With many agents the roots of the proven checkpoints finish long before the newest checkpoint's blocks do. The
  // later checkpoints must still wait for the newest one. An agent with nothing else to do
  // takes a job of a later checkpoint and finishes it, so the proof can wait for one such job, and no longer.
  describe('with a slow newest checkpoint and checkpoints landing after the request', () => {
    const slotMs = 72_000;
    const avmMs = 150_000;
    const slowCheckpoint: Checkpoint = [[8, [8, avmMs]]];
    const run = (later: number) =>
      runSimulationWithConfig({
        name: `slow newest checkpoint, ${later} checkpoints after the request`,
        workers: 16,
        checkpoints: [...emptyCheckpoints(provenCheckpoints), slowCheckpoint, ...times(later, () => slowCheckpoint)],
        provenSubTrees: provenCheckpoints,
        requestedCheckpoints: newest,
        arrivalMs: [...times(newest, () => 0), ...times(later, i => (i + 1) * slotMs)],
        producerDelayMs: 1000,
      });
    const requestDoneAt = (result: SimulationResult) => soleCompletion(result, [ProvingRequestType.ROOT_ROLLUP]).end;

    it.each([4, 12])('delays the requested proof by less than its longest job when %s more land', later => {
      expect(requestDoneAt(run(later)) - requestDoneAt(run(0))).toBeLessThan(avmMs);
    });
  });

  // The proof covers one checkpoint, the first of its epoch, so no checkpoint root exists until its blocks are
  // proven. The lower slot of its block-level jobs is what keeps the second checkpoint behind it.
  it('keeps the next checkpoint behind a proof of the first checkpoint of an epoch', () => {
    const avmMs = 150_000;
    const slowCheckpoint: Checkpoint = [[8, [8, avmMs]]];
    const run = (later: number) =>
      runSimulationWithConfig({
        name: `first checkpoint, ${later} checkpoints after the request`,
        workers: 8,
        checkpoints: times(1 + later, () => slowCheckpoint),
        requestedCheckpoints: 1,
        arrivalMs: times(1 + later, i => i * 72_000),
        producerDelayMs: 1000,
      });
    const requestDoneAt = (result: SimulationResult) => soleCompletion(result, [ProvingRequestType.ROOT_ROLLUP]).end;

    expect(requestDoneAt(run(4)) - requestDoneAt(run(0))).toBeLessThan(avmMs);
  });

  it('starts the newest checkpoint inbox parity without waiting for the other checkpoint roots', () => {
    const result = runSimulationWithConfig({
      name: 'newest checkpoint without transactions',
      workers,
      checkpoints: emptyCheckpoints(newest),
      provenSubTrees: provenCheckpoints,
    });

    const parity = soleCompletion(result, [ProvingRequestType.INBOX_PARITY]);
    expect(parity.checkpoint).toBe(newest);
    expect(parity.start).toBe(0);
  });
});

describe('checkpoint dependency model', () => {
  it('proves an empty block root without waiting for inbox parity', () => {
    const result = simulate('no transactions', [[[0]]], 16);

    const blockRoot = soleCompletion(result, BLOCK_ROOT_TYPES);
    const parity = soleCompletion(result, [ProvingRequestType.INBOX_PARITY]);

    expect(blockRoot.type).toBe(ProvingRequestType.BLOCK_ROOT_NO_TXS_ROLLUP);
    expect(blockRoot.start).toBe(0);
    expect(parity.start).toBe(0);
    expect(blockRoot.end).toBeLessThan(parity.end);
  });

  it('holds the checkpoint root until parity lands when parity finishes last', () => {
    const result = simulate('parity last', [[[0], [0]]], 1);

    const parity = soleCompletion(result, [ProvingRequestType.INBOX_PARITY]);
    const checkpointRoot = soleCompletion(result, CHECKPOINT_ROOT_TYPES);

    expect(checkpointRoot.type).toBe(ProvingRequestType.CHECKPOINT_ROOT_ROLLUP);
    expect(blockTreeReadyAt(result, 1)).toBeLessThan(parity.end);
    expect(checkpointRoot.start).toBe(parity.end);
  });

  it('holds the checkpoint root until the block tree lands when parity finishes first', () => {
    const result = simulate('parity first', [[[2]]], 16);

    const parity = soleCompletion(result, [ProvingRequestType.INBOX_PARITY]);
    const checkpointRoot = soleCompletion(result, CHECKPOINT_ROOT_TYPES);
    const blockTreeReady = blockTreeReadyAt(result, 1);

    expect(parity.end).toBeLessThan(blockTreeReady);
    expect(checkpointRoot.start).toBe(blockTreeReady);
  });

  it('routes a single-transaction block through the single-tx block root', () => {
    const result = simulate('one transaction', [[[1]]], 16);

    const blockRoot = soleCompletion(result, BLOCK_ROOT_TYPES);
    const base = soleCompletion(result, [ProvingRequestType.PRIVATE_TX_BASE_ROLLUP]);

    expect(blockRoot.type).toBe(ProvingRequestType.BLOCK_ROOT_SINGLE_TX_ROLLUP);
    expect(completionsOf(result, [ProvingRequestType.TX_MERGE_ROLLUP])).toEqual([]);
    expect(blockRoot.start).toBeGreaterThanOrEqual(base.end);
  });

  it('reduces a multi-transaction block before its block root', () => {
    const result = simulate('multiple transactions', [[[4]]], 16);

    const blockRoot = soleCompletion(result, BLOCK_ROOT_TYPES);
    const bases = completionsOf(result, [ProvingRequestType.PRIVATE_TX_BASE_ROLLUP]);

    expect(blockRoot.type).toBe(ProvingRequestType.BLOCK_ROOT_ROLLUP);
    expect(bases).toHaveLength(4);
    expect(blockRoot.start).toBeGreaterThanOrEqual(Math.max(...bases.map(b => b.end)));
  });

  it('gives the two nodes under a root to the root circuit without a merge', () => {
    // Two checkpoints of two blocks of two transactions: every tree has exactly two leaves.
    const result = simulate(
      'two leaves in every tree',
      [
        [[2], [2]],
        [[2], [2]],
      ],
      4,
    );

    const merges = [
      ProvingRequestType.TX_MERGE_ROLLUP,
      ProvingRequestType.BLOCK_MERGE_ROLLUP,
      ProvingRequestType.CHECKPOINT_MERGE_ROLLUP,
    ];
    expect(completionsOf(result, merges)).toEqual([]);
    expect(completionsOf(result, [ProvingRequestType.BLOCK_ROOT_ROLLUP])).toHaveLength(4);
    expect(completionsOf(result, CHECKPOINT_ROOT_TYPES)).toHaveLength(2);
    soleCompletion(result, [ProvingRequestType.ROOT_ROLLUP]);
  });

  it('proves zero-transaction blocks at any position in a checkpoint', () => {
    const result = simulate('mixed empty blocks', [[[0], [2], [0], [1]]], 16);

    const blockRoots = completionsOf(result, BLOCK_ROOT_TYPES).sort((a, b) => a.block - b.block);
    const parity = soleCompletion(result, [ProvingRequestType.INBOX_PARITY]);
    const checkpointRoot = soleCompletion(result, CHECKPOINT_ROOT_TYPES);

    expect(blockRoots.map(r => [r.block, r.type])).toEqual([
      [1, ProvingRequestType.BLOCK_ROOT_NO_TXS_ROLLUP],
      [2, ProvingRequestType.BLOCK_ROOT_ROLLUP],
      [3, ProvingRequestType.BLOCK_ROOT_NO_TXS_ROLLUP],
      [4, ProvingRequestType.BLOCK_ROOT_SINGLE_TX_ROLLUP],
    ]);
    // Neither empty block waits on parity or on the blocks around it.
    expect(blockRoots.filter(r => r.type === ProvingRequestType.BLOCK_ROOT_NO_TXS_ROLLUP).map(r => r.start)).toEqual([
      0, 0,
    ]);
    expect(checkpointRoot.start).toBe(Math.max(parity.end, blockTreeReadyAt(result, 1)));
  });
});
