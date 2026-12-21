import { MAX_L2_TO_L1_MSGS_PER_TX } from '@aztec-labs/constants';
import { EpochNumber } from '@aztec-labs/foundation/branded-types';
import { padArrayEnd, sum, times } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { createLogger } from '@aztec-labs/foundation/log';
import { promiseWithResolvers } from '@aztec-labs/foundation/promise';
import { SerialQueue } from '@aztec-labs/foundation/queue';
import { sleep } from '@aztec-labs/foundation/sleep';
import type { ServerCircuitProver } from '@aztec-labs/stdlib/interfaces/server';
import { L1ToL2MessageSponge, ScopedL2ToL1Message, computeBlockOutHash } from '@aztec-labs/stdlib/messaging';
import type { CheckpointConstantData } from '@aztec-labs/stdlib/rollup';
import { makeScopedL2ToL1Message } from '@aztec-labs/stdlib/testing';
import { BlockHeader } from '@aztec-labs/stdlib/tx';
import { jest } from '@jest/globals';
import { createHash } from 'node:crypto';

import { TestContext, makeTestDeferredJobQueue } from '../mocks/test_context.js';
import { CheckpointSubTreeOrchestrator } from './checkpoint-sub-tree-orchestrator.js';
import { ChonkCache } from './chonk-cache.js';

const logger = createLogger('prover-client:test:checkpoint-sub-tree-orchestrator');

/** A full tx-worth of L2-to-L1 messages, padded to the per-tx maximum. */
const makeL2ToL1Messages = (count: number) =>
  padArrayEnd(
    times(count, i => makeScopedL2ToL1Message((i + 1) * 789)),
    ScopedL2ToL1Message.empty(),
    MAX_L2_TO_L1_MSGS_PER_TX,
  );

describe('prover/orchestrator/checkpoint-sub-tree', () => {
  let context: TestContext;
  let chonkCache: ChonkCache;

  beforeEach(async () => {
    context = await TestContext.new(logger);
    chonkCache = new ChonkCache();
  });

  afterEach(async () => {
    await context.cleanup();
  });

  it.each([
    ['header', 'Block header hash mismatch.'],
    ['archive', 'New archive mismatch.'],
  ])('rejects block completion on %s mismatch after proofs resolve', async (mismatch, expectedError) => {
    const { constants, blocks, l1ToL2Messages, previousBlockHeader } = await context.makeCheckpoint(1, {
      numTxsPerBlock: 0,
    });
    const proveBlock = context.prover.getBlockRootNoTxsRollupProof.bind(context.prover);
    jest.spyOn(context.prover, 'getBlockRootNoTxsRollupProof').mockImplementation(async (...args) => {
      const result = await proveBlock(...args);
      if (mismatch === 'header') {
        result.inputs.timestamp += 1n;
      } else {
        result.inputs.newArchive.root = Fr.ZERO;
      }
      return result;
    });

    const subTree = await CheckpointSubTreeOrchestrator.start(
      context.worldState,
      context.prover,
      EthAddress.ZERO,
      chonkCache,
      EpochNumber(1),
      false,
      makeTestDeferredJobQueue(),
      constants,
      l1ToL2Messages,
      Fr.ZERO,
      1,
      previousBlockHeader,
    );
    try {
      const block = blocks[0];
      const { blockNumber, timestamp } = block.header.globalVariables;
      await subTree.startNewBlock(blockNumber, timestamp, 0, l1ToL2Messages);
      await subTree.getSubTreeResult();

      await expect(subTree.setBlockCompleted(blockNumber, block.header)).rejects.toThrow(
        `Block proving failed: ${expectedError}`,
      );
    } finally {
      await subTree.stop();
    }
  });

  it('resolves the sub-tree result with block-level proofs for a single-block checkpoint', async () => {
    const numBlocks = 1;
    const numTxsPerBlock = 1;
    const { constants, blocks, l1ToL2Messages, previousBlockHeader } = await context.makeCheckpoint(numBlocks, {
      numTxsPerBlock,
    });
    const computeTxEffectsTreeLeaf = jest.spyOn(blocks[0].txs[0].txEffect, 'computeTxEffectsTreeLeaf');

    const subTree = await CheckpointSubTreeOrchestrator.start(
      context.worldState,
      context.prover,
      EthAddress.ZERO,
      chonkCache,
      EpochNumber(1),
      false,
      makeTestDeferredJobQueue(),
      constants,
      l1ToL2Messages,
      Fr.ZERO,
      numBlocks,
      previousBlockHeader,
    );
    try {
      const resultPromise = subTree.getSubTreeResult();

      for (const [blockIndex, block] of blocks.entries()) {
        const { blockNumber, timestamp } = block.header.globalVariables;
        await subTree.startNewBlock(blockNumber, timestamp, block.txs.length, blockIndex === 0 ? l1ToL2Messages : []);
        if (block.txs.length > 0) {
          await subTree.addTxs(block.txs);
        }
        await subTree.setBlockCompleted(blockNumber, block.header);
      }

      const result = await resultPromise;
      expect(result.blockProofOutputs).toHaveLength(1);
      expect(result.blockProofOutputs[0].proof).toBeDefined();
      expect(computeTxEffectsTreeLeaf).toHaveBeenCalledTimes(1);
      // Parity gates the checkpoint root: the sub-tree proves it once per checkpoint and surfaces it for the top tree
      // to feed into the checkpoint root rollup.
      expect(result.inboxParityProof).toBeDefined();
      expect(result.inboxParityProof.proof).toBeDefined();
      expect(result.previousArchiveSiblingPath).toBeDefined();
    } finally {
      await subTree.stop();
    }
  });

  it('resolves with two block proofs for a two-block checkpoint', async () => {
    const numBlocks = 2;
    const numTxsPerBlock = 1;
    const { constants, blocks, l1ToL2Messages, previousBlockHeader } = await context.makeCheckpoint(numBlocks, {
      numTxsPerBlock,
    });

    const subTree = await CheckpointSubTreeOrchestrator.start(
      context.worldState,
      context.prover,
      EthAddress.ZERO,
      chonkCache,
      EpochNumber(1),
      false,
      makeTestDeferredJobQueue(),
      constants,
      l1ToL2Messages,
      Fr.ZERO,
      numBlocks,
      previousBlockHeader,
    );
    try {
      const resultPromise = subTree.getSubTreeResult();

      for (const [blockIndex, block] of blocks.entries()) {
        const { blockNumber, timestamp } = block.header.globalVariables;
        await subTree.startNewBlock(blockNumber, timestamp, block.txs.length, blockIndex === 0 ? l1ToL2Messages : []);
        if (block.txs.length > 0) {
          await subTree.addTxs(block.txs);
        }
        await subTree.setBlockCompleted(blockNumber, block.header);
      }

      const result = await resultPromise;
      expect(result.blockProofOutputs).toHaveLength(2);
      // A single parity root proof covers the whole checkpoint, regardless of block count.
      expect(result.inboxParityProof).toBeDefined();
    } finally {
      await subTree.stop();
    }
  });

  describe('blocks-only sub-tree', () => {
    /**
     * Records every proof the agents compute, as its method name and a hash of its inputs. The sub-trees below
     * request proofs through the broker, as a prover node does, so a request the broker has already served does
     * not reach an agent and is not recorded again. Returns a function that lists the proofs computed so far, in order.
     */
    function recordComputedProofs(): () => string[] {
      const { prover } = context;
      const proofMethods = Object.getOwnPropertyNames(Object.getPrototypeOf(prover)).filter(
        (name): name is keyof ServerCircuitProver => name in prover && name.startsWith('get') && name.endsWith('Proof'),
      );
      const spies = proofMethods.map(method => ({ method, spy: jest.spyOn(prover, method) }));
      return () =>
        spies
          .flatMap(({ method, spy }) =>
            spy.mock.calls.map(([inputs], i) => {
              if (!inputs) {
                throw new Error(`${method} was called without inputs`);
              }
              const inputsHash = createHash('sha256').update(inputs.toBuffer()).digest('hex');
              return { order: spy.mock.invocationCallOrder[i], proof: `${method}:${inputsHash}` };
            }),
          )
          .sort((a, b) => a.order - b.order)
          .map(({ proof }) => proof);
    }

    const methodsOf = (proofs: string[]) => proofs.map(proof => proof.split(':')[0]);

    it('leaves the sub-tree of the landed checkpoint nothing to prove for the blocks it proved', async () => {
      const numBlocks = 3;
      const { constants, blocks, l1ToL2Messages, previousBlockHeader } = await context.makeCheckpoint(numBlocks, {
        numTxsPerBlock: 2,
      });
      const messagesOf = (blockIndex: number) => (blockIndex === 0 ? l1ToL2Messages : []);
      const getComputedProofs = recordComputedProofs();

      // The first two blocks are proven as they are proposed, before the checkpoint's block count is known.
      const early = await CheckpointSubTreeOrchestrator.startBlocksOnly(
        context.worldState,
        context.brokerProverFacade,
        EthAddress.ZERO,
        chonkCache,
        EpochNumber(1),
        makeTestDeferredJobQueue(),
        constants,
        previousBlockHeader,
      );
      const proposed = blocks.slice(0, 2);
      for (const [blockIndex, block] of proposed.entries()) {
        const { blockNumber, timestamp } = block.header.globalVariables;
        await early.startNewBlock(blockNumber, timestamp, block.txs.length, messagesOf(blockIndex));
        await early.addTxs(block.txs);
        await early.setBlockCompleted(blockNumber, block.header);
      }
      await Promise.all(proposed.map(block => early.whenBlockRootProven(block.header.globalVariables.blockNumber)));
      await early.stop();
      const computedEarly = getComputedProofs();

      // The early run stops at the block roots: merges and parity need the final checkpoint.
      expect(methodsOf(computedEarly).filter(method => method.startsWith('getBlockRoot'))).toHaveLength(2);
      expect(methodsOf(computedEarly)).not.toContain('getBlockMergeRollupProof');
      expect(methodsOf(computedEarly)).not.toContain('getInboxParityProof');

      // The checkpoint lands with three blocks and is proven by a regular sub-tree, which executes all three.
      const subTree = await CheckpointSubTreeOrchestrator.start(
        context.worldState,
        context.brokerProverFacade,
        EthAddress.ZERO,
        chonkCache,
        EpochNumber(1),
        false,
        makeTestDeferredJobQueue(),
        constants,
        l1ToL2Messages,
        Fr.ZERO,
        numBlocks,
        previousBlockHeader,
      );
      try {
        for (const [blockIndex, block] of blocks.entries()) {
          const { blockNumber, timestamp } = block.header.globalVariables;
          await subTree.startNewBlock(blockNumber, timestamp, block.txs.length, messagesOf(blockIndex));
          await subTree.addTxs(block.txs);
          await subTree.setBlockCompleted(blockNumber, block.header);
        }
        const result = await subTree.getSubTreeResult();
        expect(result.blockProofOutputs).toBeDefined();
      } finally {
        await subTree.stop();
      }
      const computed = getComputedProofs();
      const computedAfterLanding = computed.slice(computedEarly.length);

      // Every job of the two early blocks was requested again with the same id, so no agent proved it twice. Only
      // the third block, the block merges and the inbox parity proof were left.
      expect(computedAfterLanding.filter(proof => computedEarly.includes(proof))).toEqual([]);
      expect(new Set(computed).size).toBe(computed.length);
      expect(methodsOf(computedAfterLanding).filter(method => method.startsWith('getBlockRoot'))).toHaveLength(1);
      expect(methodsOf(computedAfterLanding)).toContain('getBlockMergeRollupProof');
      expect(methodsOf(computedAfterLanding)).toContain('getInboxParityProof');
    });
  });

  describe('a blocks-only sub-tree that does not finish a block', () => {
    const startBlocksOnly = (
      constants: CheckpointConstantData,
      previousBlockHeader: BlockHeader,
      deferredJobQueue = makeTestDeferredJobQueue(),
    ) =>
      CheckpointSubTreeOrchestrator.startBlocksOnly(
        context.worldState,
        context.prover,
        EthAddress.ZERO,
        chonkCache,
        EpochNumber(1),
        deferredJobQueue,
        constants,
        previousBlockHeader,
      );

    it('does not request a proof that was waiting to be sent when the sub-tree was cancelled', async () => {
      const { constants, blocks, previousBlockHeader } = await context.makeCheckpoint(1, { numTxsPerBlock: 0 });
      const { blockNumber, timestamp } = blocks[0].header.globalVariables;
      const proveBlock = jest.spyOn(context.prover, 'getBlockRootNoTxsRollupProof');
      // Not started yet, so the block root request stays queued.
      const deferredJobQueue = new SerialQueue();

      const subTree = await startBlocksOnly(constants, previousBlockHeader, deferredJobQueue);
      await subTree.startNewBlock(blockNumber, timestamp, 0, []);
      await subTree.stop();
      deferredJobQueue.start(1);
      await deferredJobQueue.syncPoint();

      expect(proveBlock).not.toHaveBeenCalled();
      await deferredJobQueue.end();
    });

    it('does not report a block root as proven when the block fails its header check', async () => {
      const { constants, blocks, previousBlockHeader } = await context.makeCheckpoint(1, { numTxsPerBlock: 0 });
      const { blockNumber, timestamp } = blocks[0].header.globalVariables;
      const proveBlock = context.prover.getBlockRootNoTxsRollupProof.bind(context.prover);
      const blockRootProof = promiseWithResolvers<void>();
      jest.spyOn(context.prover, 'getBlockRootNoTxsRollupProof').mockImplementation(async (...args) => {
        const result = await proveBlock(...args);
        blockRootProof.resolve();
        return result;
      });

      const subTree = await startBlocksOnly(constants, previousBlockHeader);
      try {
        const proven = subTree.whenBlockRootProven(blockNumber).then(() => 'proven');
        await subTree.startNewBlock(blockNumber, timestamp, 0, []);
        // The root proof of an empty block is requested when the block starts, and returns before the block completes.
        await blockRootProof.promise;
        await sleep(100);

        await expect(subTree.setBlockCompleted(blockNumber, BlockHeader.empty())).rejects.toThrow(
          'Block header mismatch',
        );
        expect(await Promise.race([proven, sleep(100).then(() => 'pending')])).toEqual('pending');
      } finally {
        await subTree.stop();
      }
    });

    it('does not report a block root as proven when the sub-tree is cancelled while the block is checked', async () => {
      const { constants, blocks, previousBlockHeader } = await context.makeCheckpoint(1, { numTxsPerBlock: 0 });
      const { blockNumber, timestamp } = blocks[0].header.globalVariables;
      const proveBlock = context.prover.getBlockRootNoTxsRollupProof.bind(context.prover);
      const blockRootProof = promiseWithResolvers<void>();
      jest.spyOn(context.prover, 'getBlockRootNoTxsRollupProof').mockImplementation(async (...args) => {
        const result = await proveBlock(...args);
        blockRootProof.resolve();
        return result;
      });

      const subTree = await startBlocksOnly(constants, previousBlockHeader);
      const proven = subTree.whenBlockRootProven(blockNumber).then(() => 'proven');
      await subTree.startNewBlock(blockNumber, timestamp, 0, []);
      await blockRootProof.promise;
      await sleep(100);

      // The check compares the built archive with the synced one, which it reads from a world state snapshot.
      const getSnapshot = context.worldState.getSnapshot.bind(context.worldState);
      const checking = promiseWithResolvers<void>();
      const cancelled = promiseWithResolvers<void>();
      jest.spyOn(context.worldState, 'getSnapshot').mockImplementation(snapshotBlock => {
        const snapshot = getSnapshot(snapshotBlock);
        const getTreeInfo = snapshot.getTreeInfo.bind(snapshot);
        jest.spyOn(snapshot, 'getTreeInfo').mockImplementation(async treeId => {
          checking.resolve();
          await cancelled.promise;
          return getTreeInfo(treeId);
        });
        return snapshot;
      });
      const completing = subTree.setBlockCompleted(blockNumber, blocks[0].header);
      await checking.promise;
      await subTree.stop();
      cancelled.resolve();
      // The block itself passes its check, so the call gets past it and returns the header.
      await expect(completing).resolves.toEqual(blocks[0].header);

      expect(await Promise.race([proven, sleep(100).then(() => 'pending')])).toEqual('pending');
    });

    it('closes a world state fork that arrives after the sub-tree is cancelled', async () => {
      const { constants, blocks, previousBlockHeader } = await context.makeCheckpoint(2, { numTxsPerBlock: 0 });
      const [first, second] = blocks.map(block => block.header.globalVariables);
      const subTree = await startBlocksOnly(constants, previousBlockHeader);
      await subTree.startNewBlock(first.blockNumber, first.timestamp, 0, []);

      const fork = context.worldState.fork.bind(context.worldState);
      const forkRequested = promiseWithResolvers<void>();
      const cancelled = promiseWithResolvers<void>();
      const closed = promiseWithResolvers<void>();
      jest.spyOn(context.worldState, 'fork').mockImplementationOnce(async (...args) => {
        forkRequested.resolve();
        await cancelled.promise;
        const db = await fork(...args);
        const close = db.close.bind(db);
        jest.spyOn(db, 'close').mockImplementation(async () => {
          await close();
          closed.resolve();
        });
        return db;
      });

      const starting = subTree.startNewBlock(second.blockNumber, second.timestamp, 0, []);
      await forkRequested.promise;
      await subTree.stop();
      cancelled.resolve();

      await expect(starting).rejects.toThrow('cancelled');
      expect(await Promise.race([closed.promise.then(() => 'closed'), sleep(100).then(() => 'open')])).toEqual(
        'closed',
      );
    });
  });

  it('proves a checkpoint carrying L1-to-L2 messages', async () => {
    // Cross-chain messages flow into the checkpoint's first block via the L1-to-L2
    // message tree; the sub-tree must prove them through without error (A-1039).
    const numBlocks = 1;
    const { constants, blocks, l1ToL2Messages, previousBlockHeader } = await context.makeCheckpoint(numBlocks, {
      numTxsPerBlock: 1,
      numL1ToL2Messages: 3,
    });
    expect(l1ToL2Messages.length).toBe(3);

    const subTree = await CheckpointSubTreeOrchestrator.start(
      context.worldState,
      context.prover,
      EthAddress.ZERO,
      chonkCache,
      EpochNumber(1),
      false,
      makeTestDeferredJobQueue(),
      constants,
      l1ToL2Messages,
      Fr.ZERO,
      numBlocks,
      previousBlockHeader,
    );
    try {
      const resultPromise = subTree.getSubTreeResult();

      for (const [blockIndex, block] of blocks.entries()) {
        const { blockNumber, timestamp } = block.header.globalVariables;
        await subTree.startNewBlock(blockNumber, timestamp, block.txs.length, blockIndex === 0 ? l1ToL2Messages : []);
        if (block.txs.length > 0) {
          await subTree.addTxs(block.txs);
        }
        await subTree.setBlockCompleted(blockNumber, block.header);
      }

      const result = await resultPromise;
      expect(result.blockProofOutputs).toHaveLength(1);
      expect(result.blockProofOutputs[0].proof).toBeDefined();
    } finally {
      await subTree.stop();
    }
  });

  it('proves a checkpoint whose txs emit L2-to-L1 messages', async () => {
    // L2-to-L1 (cross-chain) messages are carried on the public tx effects; the sub-tree
    // must prove them through the base/block rollups without error (A-1039).
    const numBlocks = 1;
    const { constants, blocks, l1ToL2Messages, previousBlockHeader } = await context.makeCheckpoint(numBlocks, {
      numTxsPerBlock: 1,
      makeProcessedTxOpts: () => ({
        privateOnly: false,
        avmAccumulatedData: { l2ToL1Msgs: makeL2ToL1Messages(2) },
      }),
    });
    // Confirm the fixture actually attached the messages.
    expect(blocks[0].txs[0].txEffect.l2ToL1Msgs.length).toBe(2);

    const subTree = await CheckpointSubTreeOrchestrator.start(
      context.worldState,
      context.prover,
      EthAddress.ZERO,
      chonkCache,
      EpochNumber(1),
      false,
      makeTestDeferredJobQueue(),
      constants,
      l1ToL2Messages,
      Fr.ZERO,
      numBlocks,
      previousBlockHeader,
    );
    try {
      const resultPromise = subTree.getSubTreeResult();

      for (const [blockIndex, block] of blocks.entries()) {
        const { blockNumber, timestamp } = block.header.globalVariables;
        await subTree.startNewBlock(blockNumber, timestamp, block.txs.length, blockIndex === 0 ? l1ToL2Messages : []);
        if (block.txs.length > 0) {
          await subTree.addTxs(block.txs);
        }
        await subTree.setBlockCompleted(blockNumber, block.header);
      }

      const result = await resultPromise;
      expect(result.blockProofOutputs).toHaveLength(1);
      expect(result.blockProofOutputs[0].proof).toBeDefined();

      // The messages flow through the base/block rollups and end up in the block's outHash.
      const messagesPerTx = blocks[0].txs.map(tx => tx.txEffect.l2ToL1Msgs);
      const expectedOutHash = computeBlockOutHash(messagesPerTx);
      expect(expectedOutHash.isZero()).toBe(false); // sanity: the fixture really did carry messages
      expect(result.blockProofOutputs[0].inputs.outHash).toEqual(expectedOutHash);
    } finally {
      await subTree.stop();
    }
  });

  it('slices L1-to-L2 messages per block across a multi-block checkpoint', async () => {
    // A checkpoint whose messages span more than one block: the first block carries a bundle, a middle block
    // carries none (txs only), and the last block carries a bundle with zero txs (a message-only block, proven by
    // the msgs-only block root). The sub-tree must append each block's own slice at compact indices with
    // contiguous, non-overlapping per-block snapshots, and thread the message sponge across the blocks.
    // The sub-tree result surfaces post-merge top-level nodes (at most two, for the binary
    // checkpoint root), not one output per block.
    const l1ToL2MessagesPerBlock = [[new Fr(1001), new Fr(1002)], [], [new Fr(1003), new Fr(1004), new Fr(1005)]];
    const numBlocks = l1ToL2MessagesPerBlock.length;
    const { constants, blocks, l1ToL2Messages, previousBlockHeader } = await context.makeCheckpointWithMessagesPerBlock(
      l1ToL2MessagesPerBlock,
      { numTxsPerBlock: [1, 1, 0] },
    );
    expect(l1ToL2Messages.length).toBe(5);

    const subTree = await CheckpointSubTreeOrchestrator.start(
      context.worldState,
      context.prover,
      EthAddress.ZERO,
      chonkCache,
      EpochNumber(1),
      false,
      makeTestDeferredJobQueue(),
      constants,
      l1ToL2Messages,
      Fr.ZERO,
      numBlocks,
      previousBlockHeader,
    );
    try {
      const resultPromise = subTree.getSubTreeResult();

      for (const [blockIndex, block] of blocks.entries()) {
        const { blockNumber, timestamp } = block.header.globalVariables;
        await subTree.startNewBlock(blockNumber, timestamp, block.txs.length, l1ToL2MessagesPerBlock[blockIndex]);
        if (block.txs.length > 0) {
          await subTree.addTxs(block.txs);
        }
        await subTree.setBlockCompleted(blockNumber, block.header);
      }

      const result = await resultPromise;
      // Three block roots reduce to two top-level outputs: a block-merge over blocks 0-1 and block 2's msgs-only
      // root. Merge public inputs span their range: is_first_block propagates from the left child, the start
      // sponge/state come from the left child and the end sponge/state from the right.
      const expectedOutputBlockRanges = [[0, 1], [2]];
      expect(result.blockProofOutputs).toHaveLength(expectedOutputBlockRanges.length);

      // Order the outputs by position in the checkpoint (the archive tree grows by one leaf per block).
      const ordered = [...result.blockProofOutputs].sort(
        (a, b) => a.inputs.previousArchive.nextAvailableLeafIndex - b.inputs.previousArchive.nextAvailableLeafIndex,
      );

      // Walk the outputs in order, asserting the L1-to-L2 message tree partitions cleanly into per-output slices,
      // with each output's start snapshot equal to the previous output's end snapshot (the "threaded" per-block
      // L1-to-L2 tree state).
      const baseLeaf = ordered[0].inputs.startState.l1ToL2MessageTree.nextAvailableLeafIndex;
      let expectedStartLeaf = baseLeaf;
      // The message sponge threads across the checkpoint's blocks: the first block starts from the empty sponge and
      // each block absorbs exactly its own slice (the block merge and checkpoint root circuits assert this
      // continuity against the InboxParity sponge).
      const expectedSponge = L1ToL2MessageSponge.empty();
      for (const [i, output] of ordered.entries()) {
        const inputs = output.inputs;
        const blockIndexes = expectedOutputBlockRanges[i];
        const startLeaf = inputs.startState.l1ToL2MessageTree.nextAvailableLeafIndex;
        const endLeaf = inputs.endState.l1ToL2MessageTree.nextAvailableLeafIndex;
        const sliceLen = sum(blockIndexes.map(b => l1ToL2MessagesPerBlock[b].length));

        // Contiguous, non-overlapping slices: this output starts where the previous one ended (no gap/overlap).
        expect(startLeaf).toBe(expectedStartLeaf);
        // The tree grows by exactly the covered blocks' bundle sizes.
        expect(endLeaf - startLeaf).toBe(sliceLen);
        expectedStartLeaf = endLeaf;

        // Sponge continuity: this output starts from the previous one's end sponge and absorbs its blocks' slices.
        expect(inputs.startMsgSponge.toBuffer()).toEqual(expectedSponge.toBuffer());
        for (const blockIndex of blockIndexes) {
          await expectedSponge.absorb(l1ToL2MessagesPerBlock[blockIndex]);
        }
        expect(inputs.endMsgSponge.toBuffer()).toEqual(expectedSponge.toBuffer());
      }

      // Every message is accounted for with no gap or overlap across the checkpoint's blocks.
      expect(expectedStartLeaf - baseLeaf).toBe(l1ToL2Messages.length);
      // The last block's end sponge equals the checkpoint's InboxParity end sponge.
      expect(result.inboxParityProof.inputs.endSponge.toBuffer()).toEqual(expectedSponge.toBuffer());
    } finally {
      await subTree.stop();
    }
  });
});
