import type { Archiver } from '@aztec-labs/archiver';
import type { BlobClientInterface } from '@aztec-labs/blob-client/client';
import { INITIAL_L2_BLOCK_NUM, MAX_BLOCKS_PER_CHECKPOINT } from '@aztec-labs/constants';
import type { EpochCache } from '@aztec-labs/epoch-cache';
import { makeEscapeHatchLookup, makeProposerLookup } from '@aztec-labs/epoch-cache/test';
import { MAX_FEE_ASSET_PRICE_MODIFIER_BPS } from '@aztec-labs/ethereum/contracts';
import {
  BlockNumber,
  CheckpointNumber,
  EpochNumber,
  IndexWithinCheckpoint,
  SlotNumber,
  TreeLeafIndex,
} from '@aztec-labs/foundation/branded-types';
import { times } from '@aztec-labs/foundation/collection';
import { Secp256k1Signer } from '@aztec-labs/foundation/crypto/secp256k1-signer';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { type Logger, createLogger } from '@aztec-labs/foundation/log';
import { TestDateProvider, Timer } from '@aztec-labs/foundation/timer';
import { type FieldsOf, unfreeze } from '@aztec-labs/foundation/types';
import type { P2P, PeerId } from '@aztec-labs/p2p';
import { BlockHash } from '@aztec-labs/stdlib/block';
import type { BlockData, L2Block, L2BlockSink, L2BlockSource } from '@aztec-labs/stdlib/block';
import {
  type Checkpoint,
  type CheckpointData,
  CheckpointReexecutionTracker,
  type ProposedCheckpointData,
} from '@aztec-labs/stdlib/checkpoint';
import type { L1RollupConstants } from '@aztec-labs/stdlib/epoch-helpers';
import { GasFees, TestRollupFeeConfigProvider } from '@aztec-labs/stdlib/gas';
import type {
  ITxProvider,
  ValidatorClientFullConfig,
  WorldStateSynchronizer,
} from '@aztec-labs/stdlib/interfaces/server';
import type { InboxMessagePosition, L1ToL2MessageSource } from '@aztec-labs/stdlib/messaging';
import { InboxMessagePrefixRef, accumulateCheckpointOutHashes } from '@aztec-labs/stdlib/messaging';
import { ValidatedBlockProposal, ValidatedCheckpointProposalCore } from '@aztec-labs/stdlib/p2p';
import { CheckpointHeader, computeBlockHeadersHash } from '@aztec-labs/stdlib/rollup';
import {
  TEST_COORDINATION_SIGNATURE_CONTEXT,
  makeBlockProposal,
  makeCheckpointHeader,
  makeCheckpointProposal,
  makeBlockHeader as makeRandomBlockHeader,
} from '@aztec-labs/stdlib/testing';
import { ConsensusTimetable } from '@aztec-labs/stdlib/timetable';
import { AppendOnlyTreeSnapshot } from '@aztec-labs/stdlib/trees';
import { GlobalVariables, TX_ERROR_INVALID_PROOF, TxHash } from '@aztec-labs/stdlib/tx';
import {
  InvalidBlockProposalTxsError,
  ReExFailedTxsError,
  ReExStateMismatchError,
} from '@aztec-labs/stdlib/validators';
import { describe, expect, it, jest } from '@jest/globals';
import { type MockProxy, mock } from 'jest-mock-extended';

import type { CheckpointBuilder, FullNodeCheckpointsBuilder } from './checkpoint_builder.js';
import { type FakeInbox, makeFakeInbox } from './fake_inbox_test_helper.js';
import type { ValidatorMetrics } from './metrics.js';
import {
  type BlockProposalObservers,
  type CheckpointOpeningFeeSource,
  type CheckpointProposalValidationResult,
  ProposalHandler,
  SLASHABLE_BLOCK_PROPOSAL_VALIDATION_RESULT,
  SLASHABLE_CHECKPOINT_PROPOSAL_VALIDATION_RESULT,
} from './proposal_handler.js';

/** A block header consuming no Inbox messages (leaf count zero), so the streaming checks see an empty bundle. */
function makeBlockHeader(...args: Parameters<typeof makeRandomBlockHeader>) {
  const header = makeRandomBlockHeader(...args);
  header.state.l1ToL2MessageTree.nextAvailableLeafIndex = TreeLeafIndex(0);
  return header;
}

/** The position after `totalMessageCount` messages, with the given rolling hash. */
const position = (totalMessageCount: bigint, rollingHash: Fr): InboxMessagePosition => ({
  totalMessageCount,
  rollingHash,
});

/** Mocks a local Inbox view holding no messages: only position zero resolves, and only the empty range reads. */
function mockEmptyInboxView(source: MockProxy<L1ToL2MessageSource>) {
  source.getMessagePosition.mockImplementation(count =>
    Promise.resolve(count === 0n ? position(0n, Fr.ZERO) : undefined),
  );
  source.getL1ToL2MessageRange.mockImplementation((start, end) =>
    start === 0n && end === 0n
      ? Promise.resolve({ messages: [], start: position(0n, Fr.ZERO), end: position(0n, Fr.ZERO) })
      : Promise.reject(new Error(`Inbox message range [${start}, ${end}) is not fully synced`)),
  );
}

/**
 * The blocks of slot 1 for checkpoint 1, one per archive root, numbered from 1 and each chaining onto the previous
 * one's archive, consuming no Inbox messages.
 */
function makeSlotBlocks(archiveRoots: Fr[]): L2Block[] {
  return archiveRoots.map(
    (root, i) =>
      ({
        archive: new AppendOnlyTreeSnapshot(root, TreeLeafIndex(i + 1)),
        number: BlockNumber(i + 1),
        checkpointNumber: CheckpointNumber(1),
        indexWithinCheckpoint: IndexWithinCheckpoint(i),
        header: makeBlockHeader(0, {
          lastArchive: new AppendOnlyTreeSnapshot(i === 0 ? Fr.ZERO : archiveRoots[i - 1], TreeLeafIndex(i)),
          slotNumber: SlotNumber(1),
          blockNumber: BlockNumber(i + 1),
        }),
      }) as unknown as L2Block,
  );
}

/** Serves `blocks` as the slot's local blocks, each also found by its archive as the archiver would serve it. */
function mockLocalSlotBlocks(source: MockProxy<L2BlockSource & L2BlockSink>, blocks: L2Block[]) {
  source.getBlocksForSlot.mockResolvedValue(blocks);
  source.getBlockData.mockImplementation(query =>
    Promise.resolve(
      'archive' in query
        ? (blocks.find(block => block.archive.root.equals(query.archive)) as unknown as BlockData | undefined)
        : undefined,
    ),
  );
}

/** Creates a checkpoint proposal core with the given overrides. */
async function makeProposal(overrides: Parameters<typeof makeCheckpointProposal>[0] = {}) {
  return ValidatedCheckpointProposalCore(
    (
      await makeCheckpointProposal({
        checkpointHeader: makeCheckpointHeader(0, { slotNumber: SlotNumber(1) }),
        ...overrides,
      })
    ).toCore(),
  );
}

describe('ProposalHandler checkpoint validation', () => {
  let handler: ProposalHandler;
  let blockSource: MockProxy<L2BlockSource & L2BlockSink>;
  let l1ToL2MessageSource: MockProxy<L1ToL2MessageSource>;
  let inbox: FakeInbox;
  let epochCache: MockProxy<EpochCache>;
  let checkpointsBuilder: MockProxy<FullNodeCheckpointsBuilder>;
  let feeConfigProvider: TestRollupFeeConfigProvider;
  let dateProvider: TestDateProvider;
  let metrics: MockProxy<ValidatorMetrics>;
  let config: ValidatorClientFullConfig;
  let consensusTimetable: ConsensusTimetable;
  let reexecutionTracker: CheckpointReexecutionTracker;
  let checkpointFeeSource: MockProxy<CheckpointOpeningFeeSource>;

  const proposalInfo = {};

  beforeEach(() => {
    blockSource = mock<L2BlockSource & L2BlockSink>();
    blockSource.getCheckpointsData.mockResolvedValue([]);
    blockSource.getBlocksForSlot.mockResolvedValue([]);
    blockSource.syncImmediate.mockResolvedValue(undefined);

    l1ToL2MessageSource = mock<L1ToL2MessageSource>();
    mockEmptyInboxView(l1ToL2MessageSource);
    // An L1 Inbox that never received a message: its genesis bucket ends at zero, which is where the
    // consume-nothing checkpoints of these tests end too.
    inbox = makeFakeInbox();

    checkpointsBuilder = mock<FullNodeCheckpointsBuilder>();
    checkpointsBuilder.getConfig.mockReturnValue({
      l1GenesisTime: 1n,
      slotDuration: 24,
      l1ChainId: 1,
      rollupVersion: 1,
    });
    feeConfigProvider = new TestRollupFeeConfigProvider({ manaLimit: 200_000_000n });
    checkpointsBuilder.getFeeConfigProvider.mockReturnValue(feeConfigProvider);

    epochCache = mock<EpochCache>();
    epochCache.getL1Constants.mockReturnValue({
      l1GenesisTime: 0n,
      slotDuration: 24,
      ethereumSlotDuration: 4,
      epochDuration: 8,
    } as L1RollupConstants);
    epochCache.lookupEscapeHatchAtSlot.mockResolvedValue(makeEscapeHatchLookup(false));

    dateProvider = new TestDateProvider();
    metrics = mock<ValidatorMetrics>();

    config = {
      l1ChainId: TEST_COORDINATION_SIGNATURE_CONTEXT.chainId,
      rollupAddress: TEST_COORDINATION_SIGNATURE_CONTEXT.rollupAddress,
    } as ValidatorClientFullConfig;

    consensusTimetable = new ConsensusTimetable({ l1Constants: epochCache.getL1Constants(), blockDuration: 3 });
    reexecutionTracker = new CheckpointReexecutionTracker();
    checkpointFeeSource = mock<CheckpointOpeningFeeSource>();
    blockSource.getGenesisBlockHash.mockReturnValue(new BlockHash(new Fr(0x6e6e)));

    handler = new ProposalHandler(
      checkpointsBuilder,
      mock<WorldStateSynchronizer>(),
      blockSource,
      l1ToL2MessageSource,
      inbox,
      mock<ITxProvider>(),
      epochCache,
      consensusTimetable,
      config,
      mock<BlobClientInterface>(),
      reexecutionTracker,
      checkpointFeeSource,
      metrics,
      dateProvider,
    );
  });

  describe('handleCheckpointProposal', () => {
    it('rejects proposals with invalid signature', async () => {
      const proposal = await makeProposal();
      jest.spyOn(proposal, 'getSender').mockReturnValue(undefined);

      const result = await handler.handleCheckpointProposal(proposal, proposalInfo);
      expect(result).toEqual({ isValid: false, reason: 'invalid_signature' });
    });

    it('rejects proposals with invalid feeAssetPriceModifier (too negative)', async () => {
      const proposal = await makeProposal({ feeAssetPriceModifier: -MAX_FEE_ASSET_PRICE_MODIFIER_BPS - 1n });

      const result = await handler.handleCheckpointProposal(proposal, proposalInfo);
      expect(result).toEqual({ isValid: false, reason: 'invalid_fee_asset_price_modifier' });
    });

    it('rejects proposals with invalid feeAssetPriceModifier (too positive)', async () => {
      const proposal = await makeProposal({ feeAssetPriceModifier: MAX_FEE_ASSET_PRICE_MODIFIER_BPS + 1n });

      const result = await handler.handleCheckpointProposal(proposal, proposalInfo);
      expect(result).toEqual({ isValid: false, reason: 'invalid_fee_asset_price_modifier' });
    });

    it('reports an unsigned proposal as invalid_signature even when its feeAssetPriceModifier is also invalid', async () => {
      const proposal = await makeProposal({ feeAssetPriceModifier: MAX_FEE_ASSET_PRICE_MODIFIER_BPS + 1n });
      jest.spyOn(proposal, 'getSender').mockReturnValue(undefined);

      const result = await handler.handleCheckpointProposal(proposal, proposalInfo);
      expect(result).toEqual({ isValid: false, reason: 'invalid_signature' });
    });

    it('serves a repeated pre-check rejection from the cache without re-running the checks', async () => {
      const proposal = await makeProposal({ feeAssetPriceModifier: MAX_FEE_ASSET_PRICE_MODIFIER_BPS + 1n });
      // The signature check is the first thing evaluated, so its call count is the number of evaluations.
      const getSender = jest.spyOn(proposal, 'getSender');

      const first = await handler.handleCheckpointProposal(proposal, proposalInfo);
      const second = await handler.handleCheckpointProposal(proposal, proposalInfo);

      expect(second).toEqual(first);
      expect(getSender).toHaveBeenCalledTimes(1);
    });

    // The fee modifier is checked on the signed payload alone, so whether this node holds the checkpoint's blocks has no
    // bearing on it: the rejection is not one a prune under validation can explain.
    it('attributes an invalid feeAssetPriceModifier even when the last block is not local', async () => {
      blockSource.getBlockData.mockResolvedValue(undefined);
      const failures: CheckpointProposalValidationResult[] = [];
      handler.setCheckpointProposalValidationFailureCallback((_proposal, result) => {
        failures.push(result);
      });
      const p2p = mock<P2P>();
      let checkpointHandler: ((proposal: any, sender: any) => Promise<unknown>) | undefined;
      p2p.registerAllNodesCheckpointProposalHandler.mockImplementation(h => {
        checkpointHandler = h;
      });
      handler.register(p2p, true);

      await checkpointHandler!(
        await makeProposal({ feeAssetPriceModifier: MAX_FEE_ASSET_PRICE_MODIFIER_BPS + 1n }),
        {} as any,
      );

      expect(failures).toEqual([{ isValid: false, reason: 'invalid_fee_asset_price_modifier' }]);
      expect(SLASHABLE_CHECKPOINT_PROPOSAL_VALIDATION_RESULT.invalid_fee_asset_price_modifier).toBe(true);
      expect(reexecutionTracker.getOutcomeForSlot(SlotNumber(1))).toEqual('invalid');
      expect(handler.hasInvalidProposals(SlotNumber(1))).toBe(true);
    });

    it('returns last_block_not_found when block is not found before timeout', async () => {
      blockSource.getBlockData.mockResolvedValue(undefined);

      const result = await handler.handleCheckpointProposal(await makeProposal(), proposalInfo);
      expect(result).toEqual({ isValid: false, reason: 'last_block_not_found' });
    });

    // Local pruning between the archiver reads of a checkpoint validation is a local-view outcome: the proposer's
    // blocks may well be canonical, this node just no longer holds them. Neither shape may reach slashing, peer
    // penalties or the invalid-slot marker.
    describe('blocks pruned locally during validation', () => {
      const expectNonPunitive = (result: CheckpointProposalValidationResult) => {
        expect(result).toEqual({ isValid: false, reason: 'last_block_not_found' });
        if (result.isValid) {
          throw new Error('unreachable');
        }
        expect(SLASHABLE_CHECKPOINT_PROPOSAL_VALIDATION_RESULT[result.reason]).toBe(false);
        expect(reexecutionTracker.getOutcomeForSlot(SlotNumber(1))).toEqual('unvalidated');
        expect(handler.hasInvalidProposals(SlotNumber(1))).toBe(false);
      };

      it('refuses without punishing when every block of the slot is gone after the last block was found', async () => {
        // The by-archive lookup still serves the checkpoint's last block, but the slot read right after it comes back
        // empty: a full prune landed between the two.
        blockSource.getBlockData.mockResolvedValue({ header: makeBlockHeader() } as BlockData);
        blockSource.getBlocksForSlot.mockResolvedValue([]);

        expectNonPunitive(await handler.handleCheckpointProposal(await makeProposal(), proposalInfo));
      });

      it('refuses without punishing when the slot read no longer ends at the signed archive', async () => {
        // A partial prune took the checkpoint's last block and left the earlier ones of the slot in place.
        blockSource.getBlockData.mockResolvedValue({ header: makeBlockHeader() } as BlockData);
        blockSource.getBlocksForSlot.mockResolvedValue(makeSlotBlocks([Fr.random(), Fr.random()]));

        expectNonPunitive(
          await handler.handleCheckpointProposal(await makeProposal({ archiveRoot: Fr.random() }), proposalInfo),
        );
      });

      it('refuses without punishing when the slot read is not a contiguous chain', async () => {
        // A prune and a rebuild interleaved with the slot read: the blocks do not chain onto each other.
        const archiveRoot = Fr.random();
        const blocks = makeSlotBlocks([Fr.random(), archiveRoot]);
        blocks[1] = { ...blocks[1], header: makeBlockHeader(1, { slotNumber: SlotNumber(1) }) } as L2Block;
        blockSource.getBlocksForSlot.mockResolvedValue(blocks);

        expectNonPunitive(await handler.handleCheckpointProposal(await makeProposal({ archiveRoot }), proposalInfo));
      });
    });

    it('returns too_many_blocks_in_checkpoint when blocks exceed maxBlocksPerCheckpoint', async () => {
      config = { ...config, maxBlocksPerCheckpoint: 2 };
      handler = new ProposalHandler(
        checkpointsBuilder,
        mock<WorldStateSynchronizer>(),
        blockSource,
        l1ToL2MessageSource,
        inbox,
        mock<ITxProvider>(),
        epochCache,
        consensusTimetable,
        config,
        mock<BlobClientInterface>(),
        new CheckpointReexecutionTracker(),
        checkpointFeeSource,
        metrics,
        dateProvider,
      );

      const archiveRoot = Fr.random();
      mockLocalSlotBlocks(blockSource, makeSlotBlocks([Fr.random(), Fr.random(), archiveRoot]));

      const proposal = await makeProposal({ archiveRoot });
      const result = await handler.handleCheckpointProposal(proposal, proposalInfo);
      expect(result).toEqual({
        isValid: false,
        reason: 'too_many_blocks_in_checkpoint',
        checkpointNumber: CheckpointNumber(1),
      });
    });

    it('returns too_many_blocks_in_checkpoint when blocks exceed the protocol cap without an operator limit', async () => {
      // The checkpoint root circuit caps the blocks a checkpoint may contain; an over-cap checkpoint is unprovable,
      // and L1 cannot reject it at propose time, so the validator must not attest to it.
      expect(config.maxBlocksPerCheckpoint).toBeUndefined();

      const archiveRoot = Fr.random();
      const overCap = MAX_BLOCKS_PER_CHECKPOINT + 1;
      mockLocalSlotBlocks(
        blockSource,
        makeSlotBlocks(times(overCap, i => (i === overCap - 1 ? archiveRoot : Fr.random()))),
      );

      const proposal = await makeProposal({ archiveRoot });
      const result = await handler.handleCheckpointProposal(proposal, proposalInfo);
      expect(result).toEqual({
        isValid: false,
        reason: 'too_many_blocks_in_checkpoint',
        checkpointNumber: CheckpointNumber(1),
      });
    });

    it('caches validation result and returns it on second call', async () => {
      blockSource.getBlockData.mockResolvedValue(undefined);
      const proposal = await makeProposal();

      const result1 = await handler.handleCheckpointProposal(proposal, proposalInfo);
      expect(result1.isValid).toBe(false);

      // Reset mocks to verify they're NOT called again
      blockSource.getBlockData.mockClear();
      blockSource.syncImmediate.mockClear();

      const result2 = await handler.handleCheckpointProposal(proposal, proposalInfo);
      expect(result2).toEqual(result1);
      expect(blockSource.syncImmediate).not.toHaveBeenCalled();
    });

    it('does not use cache for a different proposal', async () => {
      blockSource.getBlockData.mockResolvedValue(undefined);

      await handler.handleCheckpointProposal(await makeProposal({ archiveRoot: Fr.random() }), proposalInfo);
      blockSource.syncImmediate.mockClear();

      await handler.handleCheckpointProposal(await makeProposal({ archiveRoot: Fr.random() }), proposalInfo);
      expect(blockSource.syncImmediate).toHaveBeenCalled();
    });

    // Regression for A-1013: cache used to key by (archive, slot) which let two proposals at the
    // same slot+archive but with a different feeAssetPriceModifier share the same cache entry.
    it('does not cache across proposals that share archive and slot but differ in feeAssetPriceModifier', async () => {
      blockSource.getBlockData.mockResolvedValue(undefined);
      const sharedHeader = makeCheckpointHeader(0, { slotNumber: SlotNumber(1) });
      const sharedArchive = Fr.random();

      const proposalA = await makeProposal({
        checkpointHeader: sharedHeader,
        archiveRoot: sharedArchive,
        feeAssetPriceModifier: 50n,
      });
      await handler.handleCheckpointProposal(proposalA, proposalInfo);
      blockSource.syncImmediate.mockClear();

      const proposalB = await makeProposal({
        checkpointHeader: sharedHeader,
        archiveRoot: sharedArchive,
        feeAssetPriceModifier: -50n,
      });
      await handler.handleCheckpointProposal(proposalB, proposalInfo);
      expect(blockSource.syncImmediate).toHaveBeenCalled();
    });

    it('returns block_fetch_error when reading the slot blocks throws', async () => {
      blockSource.getBlocksForSlot.mockRejectedValue(new Error('db connection failed'));

      const result = await handler.handleCheckpointProposal(await makeProposal(), proposalInfo);
      expect(result).toEqual({ isValid: false, reason: 'block_fetch_error' });
    });

    // Regression: a timeout of 0 means "never time out" in retryUntil. When the validation deadline is
    // already in the past, computing the timeout with Math.floor((deadline - now)/1000) yields 0 (or a
    // negative number), so the block-sync wait would loop forever past the consensus deadline. The
    // handler must instead fail fast without entering the retry loop after a single attempt.
    it('fails fast (does not hang) when the validation deadline is already in the past', async () => {
      blockSource.getBlockData.mockResolvedValue(undefined);

      // attestation_deadline(slot=1) = 1*24 + 24 - 8 = 40s. Hold wall-clock past it.
      dateProvider.setTime(41_000);

      const result = await handler.handleCheckpointProposal(await makeProposal(), proposalInfo);
      expect(result).toEqual({ isValid: false, reason: 'last_block_not_found' });
      // One immediate fetch attempt, then no retry loop (which would poll repeatedly past the deadline).
      expect(blockSource.syncImmediate).toHaveBeenCalledTimes(1);
    });

    // Even past the deadline, an already-synced block must still be accepted (the immediate fetch
    // succeeds before the fail-fast applies), rather than being abandoned for being late.
    it('returns an already-synced block even when the deadline is in the past', async () => {
      const archiveRoot = Fr.random();
      blockSource.getBlocksForSlot.mockResolvedValue(makeSlotBlocks([archiveRoot]));
      blockSource.getCheckpointData.mockResolvedValue({ checkpointNumber: CheckpointNumber(1) } as CheckpointData);
      dateProvider.setTime(41_000);

      const result = await handler.handleCheckpointProposal(await makeProposal({ archiveRoot }), proposalInfo);
      // Got past the block-sync wait (would be last_block_not_found if it failed fast unconditionally).
      expect(result).toEqual({
        isValid: false,
        reason: 'checkpoint_already_published',
        checkpointNumber: CheckpointNumber(1),
      });
    });

    // With <1s remaining the old Math.floor(...) timeout collapsed to 0 ("never time out"). The fix uses
    // a strictly-positive fractional timeout, so the wait still terminates instead of hanging.
    it('terminates with a fractional sub-second timeout when <1s remains before the deadline', async () => {
      blockSource.getBlockData.mockResolvedValue(undefined);

      // 39.7s: ~0.3s before the 40s deadline. Old code: floor(0.3) = 0 → never times out.
      dateProvider.setTime(39_700);

      const result = await handler.handleCheckpointProposal(await makeProposal(), proposalInfo);
      expect(result).toEqual({ isValid: false, reason: 'last_block_not_found' });
    });
  });

  describe('checkpoint proposal pipelining timing', () => {
    it('records receive-to-pipelined-state duration when proposed checkpoint is set from a foreign proposal', async () => {
      const proposal = await makeProposal();
      const p2p = mock<P2P>();
      let checkpointHandler: ((proposal: any, sender: any) => Promise<unknown>) | undefined;
      p2p.registerAllNodesCheckpointProposalHandler.mockImplementation(handler => {
        checkpointHandler = handler;
      });

      const archiver = mock<Pick<Archiver, 'addProposedCheckpoint' | 'getProposedCheckpointData' | 'getL1Constants'>>();
      archiver.addProposedCheckpoint.mockResolvedValue(undefined);

      const blockData = {
        checkpointNumber: CheckpointNumber(3),
        header: { getBlockNumber: () => 9 },
        indexWithinCheckpoint: 2,
      } as BlockData;
      blockSource.getBlockData.mockResolvedValue(blockData);

      jest
        .spyOn(handler, 'handleCheckpointProposal')
        .mockResolvedValue({ isValid: true, checkpointNumber: CheckpointNumber(3) });

      handler.register(p2p, true, archiver);
      await checkpointHandler!(proposal, {} as any);

      expect(archiver.addProposedCheckpoint).toHaveBeenCalled();
      expect(metrics.recordCheckpointProposalToPipelinedStateDuration).toHaveBeenCalledWith(expect.any(Number));
    });

    // The checkpoint-validation block-sync deadline is the L1 publish deadline (12s/one Ethereum
    // slot before the last L1 block of the target slot), which is later than the target-slot start
    // used for block re-execution. With slotDuration=24, ethereumSlotDuration=4 and proposal slot=1:
    //   target_start                = timestamp(1)                      = 24s
    //   old deadline (slot start)    = getReexecutionDeadline(1)         = 24s
    //   new deadline (publish)       = getLastL1SlotTimestampForL2Slot(1) - E = 24 + 20 - 4 = 40s
    // Holding wall-clock time at 30s (after the old deadline, before the new one) lets us tell the
    // two apart: under the new deadline the handler still has budget to wait for the block to sync,
    // so it gets past the sync wait; under the old deadline it would immediately time out.
    it('uses the L1 publish deadline (not the target-slot start) for the block-sync wait', async () => {
      const proposal = await makeProposal({ checkpointHeader: makeCheckpointHeader(0, { slotNumber: SlotNumber(1) }) });

      // 30s into the epoch: past the old target-slot-start deadline (24s), before the publish one (40s).
      dateProvider.setTime(30_000);

      // The slot's blocks are unavailable for the first couple of polls, then sync in. Under the new (later)
      // deadline the retry budget covers this; under the old deadline the wait would time out first.
      blockSource.getBlocksForSlot
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        .mockResolvedValue(makeSlotBlocks([proposal.archive]));
      // The checkpoint is already published, so validation stops right after the sync wait with a distinct reason.
      blockSource.getCheckpointData.mockResolvedValue({ checkpointNumber: CheckpointNumber(1) } as CheckpointData);

      const result = await handler.handleCheckpointProposal(proposal, proposalInfo);

      // Got past the block-sync wait (would be `last_block_not_found` under the old deadline).
      expect(result).toEqual({
        isValid: false,
        reason: 'checkpoint_already_published',
        checkpointNumber: CheckpointNumber(1),
      });
    });
  });

  describe('own checkpoint proposal handling', () => {
    /** Registers the handler with the given own-validator addresses and returns the captured callback. */
    function registerWithOwnAddresses(
      addresses: string[],
      archiver: MockProxy<Pick<Archiver, 'addProposedCheckpoint' | 'getProposedCheckpointData'>>,
    ) {
      const p2p = mock<P2P>();
      let checkpointHandler: ((proposal: any, sender: any) => Promise<unknown>) | undefined;
      p2p.registerAllNodesCheckpointProposalHandler.mockImplementation(h => {
        checkpointHandler = h;
      });
      handler.register(p2p, true, archiver, () => addresses);
      return checkpointHandler!;
    }

    it('takes the idempotent fast path when a matching proposed checkpoint already exists', async () => {
      // True local proposer: its sequencer job already pushed a proposed checkpoint with this exact
      // archive. The all-nodes handler must not re-validate or re-add it.
      const signer = Secp256k1Signer.random();
      const proposal = await makeProposal({ signer });

      const archiver = mock<Pick<Archiver, 'addProposedCheckpoint' | 'getProposedCheckpointData'>>();
      archiver.getProposedCheckpointData.mockResolvedValue({
        archive: new AppendOnlyTreeSnapshot(proposal.archive, TreeLeafIndex(1)),
      } as ProposedCheckpointData);
      const handleSpy = jest.spyOn(handler, 'handleCheckpointProposal');

      const checkpointHandler = registerWithOwnAddresses([signer.address.toString()], archiver);
      await checkpointHandler(proposal, {} as any);

      expect(handleSpy).not.toHaveBeenCalled();
      expect(archiver.addProposedCheckpoint).not.toHaveBeenCalled();
    });

    it('validates and hydrates when no proposed checkpoint exists yet (HA peer)', async () => {
      // HA peer that shares the proposer's keys but never built the checkpoint: it has nothing stored, so
      // it falls through to the normal validate-then-persist path to hydrate the proposed-checkpoint
      // metadata it needs to build the next slot.
      const signer = Secp256k1Signer.random();
      const checkpointHeader = makeCheckpointHeader(0, { slotNumber: SlotNumber(1), totalManaUsed: new Fr(4242) });
      const proposal = await makeProposal({ signer, checkpointHeader, feeAssetPriceModifier: 7n });

      const archiver = mock<Pick<Archiver, 'addProposedCheckpoint' | 'getProposedCheckpointData'>>();
      archiver.getProposedCheckpointData.mockResolvedValue(undefined);
      archiver.addProposedCheckpoint.mockResolvedValue(undefined);

      const blockData = {
        checkpointNumber: CheckpointNumber(3),
        header: { getBlockNumber: () => 9 },
        indexWithinCheckpoint: 2,
      } as BlockData;
      blockSource.getBlockData.mockResolvedValue(blockData);

      const handleSpy = jest
        .spyOn(handler, 'handleCheckpointProposal')
        .mockResolvedValue({ isValid: true, checkpointNumber: CheckpointNumber(3) });

      const checkpointHandler = registerWithOwnAddresses([signer.address.toString()], archiver);
      await checkpointHandler(proposal, {} as any);

      // Own-but-missing falls through to full checkpoint validation, then persists the derived metadata:
      // checkpoint number, start block (blockNumber - index), block count (index + 1), total mana from the
      // proposal header, and fee modifier from the proposal.
      expect(handleSpy).toHaveBeenCalled();
      expect(archiver.addProposedCheckpoint).toHaveBeenCalledWith({
        header: proposal.checkpointHeader,
        checkpointNumber: CheckpointNumber(3),
        startBlock: BlockNumber(7),
        blockCount: 3,
        totalManaUsed: 4242n,
        feeAssetPriceModifier: 7n,
        signer: signer.address,
      });
    });

    it('validates (no special-casing) when an existing proposed checkpoint has a different archive', async () => {
      // Own proposal whose stored proposed checkpoint has a different archive root: there is no conflict
      // special-case, so it falls through to the normal validate path like any other proposal.
      const signer = Secp256k1Signer.random();
      const proposal = await makeProposal({ signer });

      const archiver = mock<Pick<Archiver, 'addProposedCheckpoint' | 'getProposedCheckpointData'>>();
      archiver.getProposedCheckpointData.mockResolvedValue({
        archive: new AppendOnlyTreeSnapshot(Fr.random(), TreeLeafIndex(1)),
      } as ProposedCheckpointData);
      archiver.addProposedCheckpoint.mockResolvedValue(undefined);

      const blockData = {
        checkpointNumber: CheckpointNumber(3),
        header: { getBlockNumber: () => 9 },
        indexWithinCheckpoint: 2,
      } as BlockData;
      blockSource.getBlockData.mockResolvedValue(blockData);

      const handleSpy = jest
        .spyOn(handler, 'handleCheckpointProposal')
        .mockResolvedValue({ isValid: true, checkpointNumber: CheckpointNumber(3) });

      const checkpointHandler = registerWithOwnAddresses([signer.address.toString()], archiver);
      await checkpointHandler(proposal, {} as any);

      expect(handleSpy).toHaveBeenCalled();
    });

    it('still validates and sets the proposed checkpoint for foreign proposals', async () => {
      // A proposal signed by a key this node does not own follows the normal validate-then-persist path.
      const proposal = await makeProposal();

      const archiver = mock<Pick<Archiver, 'addProposedCheckpoint' | 'getProposedCheckpointData'>>();
      archiver.addProposedCheckpoint.mockResolvedValue(undefined);

      const blockData = {
        checkpointNumber: CheckpointNumber(3),
        header: { getBlockNumber: () => 9 },
        indexWithinCheckpoint: 2,
      } as BlockData;
      blockSource.getBlockData.mockResolvedValue(blockData);

      const handleSpy = jest
        .spyOn(handler, 'handleCheckpointProposal')
        .mockResolvedValue({ isValid: true, checkpointNumber: CheckpointNumber(3) });

      // Own-validator addresses that do NOT match the proposal signer, so the proposal is foreign.
      const checkpointHandler = registerWithOwnAddresses([Secp256k1Signer.random().address.toString()], archiver);
      await checkpointHandler(proposal, {} as any);

      expect(handleSpy).toHaveBeenCalled();
      expect(archiver.getProposedCheckpointData).not.toHaveBeenCalled();
      expect(archiver.addProposedCheckpoint).toHaveBeenCalled();
    });
  });

  describe('deep validation (openCheckpoint + completeCheckpoint)', () => {
    const archiveRoot = Fr.random();
    const checkpointOutHash = Fr.random();
    let mockCheckpointBuilder: MockProxy<CheckpointBuilder>;
    let mockDispose: jest.Mock;

    /**
     * Sets up mocks so the handler passes all early checks and reaches the checkpoint rebuild path.
     * `firstBlockLastArchiveRoot` is the archive the checkpoint's first block builds on, which the proposal header's
     * lastArchiveRoot must repeat (default Fr.ZERO, as CheckpointHeader.empty). `forkArchiveRoot` is the archive root
     * the forked world state reports, which must match the first block's to pass the fork archive check.
     */
    function setupDeepValidationMocks(
      computedCheckpoint: Partial<Checkpoint>,
      {
        forkArchiveRoot = Fr.ZERO,
        firstBlockLastArchiveRoot = forkArchiveRoot,
      }: { forkArchiveRoot?: Fr; firstBlockLastArchiveRoot?: Fr } = {},
    ) {
      // Block with matching archive so the early archive check passes
      const block = {
        archive: new AppendOnlyTreeSnapshot(archiveRoot, TreeLeafIndex(1)),
        number: 1,
        checkpointNumber: CheckpointNumber(1),
        indexWithinCheckpoint: IndexWithinCheckpoint(0),
        header: {
          globalVariables: GlobalVariables.empty({ slotNumber: SlotNumber(1) }),
          state: { l1ToL2MessageTree: { nextAvailableLeafIndex: 0 } },
          lastArchive: new AppendOnlyTreeSnapshot(firstBlockLastArchiveRoot, TreeLeafIndex(1)),
        },
      } as unknown as L2Block;

      blockSource.getBlockData.mockResolvedValue({ header: makeBlockHeader() } as BlockData);
      blockSource.getBlocksForSlot.mockResolvedValue([block]);

      mockDispose = jest.fn();
      checkpointsBuilder.getFork.mockResolvedValue({
        [Symbol.asyncDispose]: mockDispose,
        getTreeInfo: () => Promise.resolve({ root: forkArchiveRoot.toBuffer() }),
      } as any);

      mockCheckpointBuilder = mock<CheckpointBuilder>();
      mockCheckpointBuilder.completeCheckpoint.mockResolvedValue({
        header: CheckpointHeader.empty(),
        archive: new AppendOnlyTreeSnapshot(Fr.ZERO, TreeLeafIndex(0)),
        getCheckpointOutHash: () => checkpointOutHash,
        blocks: [],
        number: CheckpointNumber(1),
        slot: SlotNumber(1),
        ...computedCheckpoint,
      } as unknown as Checkpoint);
      checkpointsBuilder.openCheckpoint.mockResolvedValue(mockCheckpointBuilder);
    }

    /** Creates a CheckpointHeader.empty at slot 1 with the given overrides. */
    function makeHeader(overrides: Partial<FieldsOf<CheckpointHeader>> = {}) {
      return CheckpointHeader.empty({ slotNumber: SlotNumber(1), ...overrides });
    }

    /** Creates a header with a matching epoch out hash (passes the out_hash check). */
    function makeMatchingHeader(overrides: Partial<FieldsOf<CheckpointHeader>> = {}) {
      const epochOutHash = accumulateCheckpointOutHashes([checkpointOutHash]);
      return makeHeader({ epochOutHash, ...overrides });
    }

    /** A checkpoint whose first block is `firstBlockNumber`, with the parent block reporting `parentLeafCount`. */
    function setupCheckpointWithConsumption(opts: {
      firstBlockNumber: number;
      parentLeafCount: number | undefined;
      lastLeafCount: number;
      lastArchiveRoot?: Fr;
    }) {
      const { firstBlockNumber, parentLeafCount, lastLeafCount, lastArchiveRoot = Fr.ZERO } = opts;
      const block = {
        archive: new AppendOnlyTreeSnapshot(archiveRoot, TreeLeafIndex(1)),
        number: firstBlockNumber,
        checkpointNumber: CheckpointNumber(1),
        indexWithinCheckpoint: IndexWithinCheckpoint(0),
        header: {
          globalVariables: GlobalVariables.empty({ slotNumber: SlotNumber(1) }),
          state: { l1ToL2MessageTree: { nextAvailableLeafIndex: lastLeafCount } },
          lastArchive: new AppendOnlyTreeSnapshot(lastArchiveRoot, TreeLeafIndex(firstBlockNumber - 1)),
        },
      } as unknown as L2Block;
      blockSource.getBlocksForSlot.mockResolvedValue([block]);
      blockSource.getBlockData.mockImplementation(query =>
        Promise.resolve(
          'number' in query && query.number === firstBlockNumber - 1
            ? parentLeafCount === undefined
              ? undefined
              : ({
                  header: { state: { l1ToL2MessageTree: { nextAvailableLeafIndex: parentLeafCount } } },
                } as unknown as BlockData)
            : ({ header: makeBlockHeader() } as BlockData),
        ),
      );
      return block;
    }

    /** Mocks the consumed range read to return `messages` ending at the given rolling hash. */
    function mockConsumedRange(start: bigint, end: bigint, messages: Fr[], endRollingHash: Fr) {
      l1ToL2MessageSource.getL1ToL2MessageRange.mockImplementation((from, to) =>
        from === start && to === end
          ? Promise.resolve({ messages, start: position(start, Fr.random()), end: position(end, endRollingHash) })
          : Promise.reject(new Error(`Unexpected Inbox message range [${from}, ${to})`)),
      );
    }

    // The consumed bundle is derived from the committed counts alone and authenticated by the header's rolling hash;
    // no position is resolved as an L1 bucket. Whether the final position is a live bucket end is the proposer's and
    // L1's publication rule.
    it('reads the consumed bundle by count and authenticates it against the header rolling hash', async () => {
      const inboxRollingHash = Fr.random();
      const header = makeHeader({ inboxRollingHash });
      const consumedMessages = [new Fr(1000), new Fr(1001), new Fr(1002), new Fr(1003)];
      setupDeepValidationMocks({ header });
      const block = setupCheckpointWithConsumption({ firstBlockNumber: 5, parentLeafCount: 3, lastLeafCount: 7 });
      mockConsumedRange(3n, 7n, consumedMessages, inboxRollingHash);

      await handler.handleCheckpointProposal(
        await makeProposal({ archiveRoot, checkpointHeader: header }),
        proposalInfo,
      );

      expect(l1ToL2MessageSource.getL1ToL2MessageRange).toHaveBeenCalledWith(3n, 7n);
      expect(checkpointsBuilder.openCheckpoint).toHaveBeenCalledWith(
        CheckpointNumber(1),
        expect.anything(),
        expect.anything(),
        consumedMessages,
        expect.anything(),
        expect.anything(),
        expect.anything(),
        [block],
        expect.anything(),
      );
    });

    it('derives an empty bundle when the checkpoint consumed nothing, still checking the header hash', async () => {
      const inboxRollingHash = Fr.random();
      const header = makeHeader({ inboxRollingHash });
      setupDeepValidationMocks({ header });
      const block = setupCheckpointWithConsumption({ firstBlockNumber: 5, parentLeafCount: 3, lastLeafCount: 3 });
      mockConsumedRange(3n, 3n, [], inboxRollingHash);

      await handler.handleCheckpointProposal(
        await makeProposal({ archiveRoot, checkpointHeader: header }),
        proposalInfo,
      );

      expect(checkpointsBuilder.openCheckpoint).toHaveBeenCalledWith(
        CheckpointNumber(1),
        expect.anything(),
        expect.anything(),
        [],
        expect.anything(),
        expect.anything(),
        expect.anything(),
        [block],
        expect.anything(),
      );
    });

    // A missing parent is a local chain-availability failure. Deriving an empty bundle instead would make the
    // rolling-hash recomputation fail and classify the proposer's valid checkpoint as a slashable header mismatch.
    it('reports a fetch error instead of deriving an empty bundle when the parent block is unavailable', async () => {
      const header = makeHeader();
      setupDeepValidationMocks({ header });
      setupCheckpointWithConsumption({ firstBlockNumber: 5, parentLeafCount: undefined, lastLeafCount: 7 });

      const result = await handler.handleCheckpointProposal(
        await makeProposal({ archiveRoot, checkpointHeader: header }),
        proposalInfo,
      );

      expect(result).toEqual({ isValid: false, reason: 'block_fetch_error', checkpointNumber: CheckpointNumber(1) });
      expect(l1ToL2MessageSource.getL1ToL2MessageRange).not.toHaveBeenCalled();
      expect(checkpointsBuilder.openCheckpoint).not.toHaveBeenCalled();
    });

    // Both local-view outcomes are nonpunitive: the attestation deadline for slot 1 has long passed on the real
    // clock the handler reads, so the bounded sync retry gives up immediately and the reason is reported as is.
    it('refuses to attest, without punishing, when the consumed range is unavailable locally', async () => {
      const header = makeHeader();
      setupDeepValidationMocks({ header });
      setupCheckpointWithConsumption({ firstBlockNumber: 5, parentLeafCount: 3, lastLeafCount: 7 });
      l1ToL2MessageSource.getL1ToL2MessageRange.mockRejectedValue(
        new Error('Inbox message range [3, 7) is not fully synced'),
      );

      const result = await handler.handleCheckpointProposal(
        await makeProposal({ archiveRoot, checkpointHeader: header }),
        proposalInfo,
      );

      expect(result).toEqual({
        isValid: false,
        reason: 'inbox_prefix_unavailable',
        checkpointNumber: CheckpointNumber(1),
      });
      expect(checkpointsBuilder.openCheckpoint).not.toHaveBeenCalled();
    });

    it('refuses to attest, without punishing, when the local prefix disagrees with the header rolling hash', async () => {
      const header = makeHeader({ inboxRollingHash: Fr.random() });
      setupDeepValidationMocks({ header });
      setupCheckpointWithConsumption({ firstBlockNumber: 5, parentLeafCount: 3, lastLeafCount: 7 });
      mockConsumedRange(3n, 7n, [new Fr(1), new Fr(2), new Fr(3), new Fr(4)], Fr.random());

      const result = await handler.handleCheckpointProposal(
        await makeProposal({ archiveRoot, checkpointHeader: header }),
        proposalInfo,
      );

      expect(result).toEqual({
        isValid: false,
        reason: 'inbox_prefix_mismatch',
        checkpointNumber: CheckpointNumber(1),
      });
      expect(checkpointsBuilder.openCheckpoint).not.toHaveBeenCalled();
    });

    it('attests once a forced sync brings the consumed prefix into agreement with the header', async () => {
      const inboxRollingHash = Fr.random();
      const header = makeHeader({ inboxRollingHash });
      setupDeepValidationMocks({ header });
      setupCheckpointWithConsumption({ firstBlockNumber: 5, parentLeafCount: 3, lastLeafCount: 7 });
      // Slot 1's attestation deadline is 1*24 + 24 - 8 = 40s; leave two seconds of budget for the retry.
      dateProvider.setTime(38_000);
      const consumedMessages = [new Fr(1000), new Fr(1001), new Fr(1002), new Fr(1003)];
      mockConsumedRange(3n, 7n, consumedMessages, Fr.random());
      blockSource.syncImmediate.mockImplementation(() => {
        mockConsumedRange(3n, 7n, consumedMessages, inboxRollingHash);
        return Promise.resolve();
      });

      await handler.handleCheckpointProposal(
        await makeProposal({ archiveRoot, checkpointHeader: header }),
        proposalInfo,
      );

      expect(blockSource.syncImmediate).toHaveBeenCalled();
      expect(checkpointsBuilder.openCheckpoint).toHaveBeenCalledWith(
        CheckpointNumber(1),
        expect.anything(),
        expect.anything(),
        consumedMessages,
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything(),
      );
    });

    // The snapshot wait forces a sync of its own before the consumed prefix is first read, so these hold the view back
    // until a later sync to reach the consumed-prefix retry itself. Slot 1's attestation deadline is 40s; 0.6s of
    // budget is one retry.
    describe('consumed prefix sync wait', () => {
      const SHORT_BUDGET_NOW_MS = 39_400;

      it('attests once a sync after the first consumed read brings the prefix into agreement', async () => {
        const inboxRollingHash = Fr.random();
        const header = setupMatchingRebuild({ inboxRollingHash });
        const block = setupCheckpointWithConsumption({
          firstBlockNumber: 5,
          parentLeafCount: 3,
          lastLeafCount: 7,
          lastArchiveRoot: header.lastArchiveRoot,
        });
        // Serve the slot's last block by archive too, so the endpoint gate checks where the checkpoint really ends.
        const getBlockDataByNumber = blockSource.getBlockData.getMockImplementation()!;
        blockSource.getBlockData.mockImplementation(query =>
          'archive' in query ? Promise.resolve(block as unknown as BlockData) : getBlockDataByNumber(query),
        );
        inbox.setBuckets([{ seq: 4n, total: 7n, rollingHash: inboxRollingHash }]);
        const consumedMessages = [new Fr(1000), new Fr(1001), new Fr(1002), new Fr(1003)];
        l1ToL2MessageSource.getL1ToL2MessageRange.mockRejectedValue(new Error('Inbox message range is not synced'));
        let syncs = 0;
        blockSource.syncImmediate.mockImplementation(() => {
          if (++syncs === 2) {
            mockConsumedRange(3n, 7n, consumedMessages, inboxRollingHash);
          }
          return Promise.resolve();
        });
        dateProvider.setTime(SHORT_BUDGET_NOW_MS);

        const result = await handler.handleCheckpointProposal(
          await makeProposal({ archiveRoot, checkpointHeader: header }),
          proposalInfo,
        );

        expect(result).toEqual({ isValid: true, checkpointNumber: CheckpointNumber(1) });
        expect(syncs).toBeGreaterThanOrEqual(2);
        expect(checkpointsBuilder.openCheckpoint).toHaveBeenCalledWith(
          CheckpointNumber(1),
          expect.anything(),
          expect.anything(),
          consumedMessages,
          expect.anything(),
          expect.anything(),
          expect.anything(),
          expect.anything(),
          expect.anything(),
        );
      });

      it('reports the reason seen before waiting when the wait times out', async () => {
        const header = makeHeader({ inboxRollingHash: Fr.random() });
        setupDeepValidationMocks({ header });
        setupCheckpointWithConsumption({ firstBlockNumber: 5, parentLeafCount: 3, lastLeafCount: 7 });
        // Unavailable on the first read, then present but disagreeing with the header on every later one.
        l1ToL2MessageSource.getL1ToL2MessageRange.mockRejectedValueOnce(new Error('Inbox message range is not synced'));
        l1ToL2MessageSource.getL1ToL2MessageRange.mockResolvedValue({
          messages: [new Fr(1), new Fr(2), new Fr(3), new Fr(4)],
          start: position(3n, Fr.random()),
          end: position(7n, Fr.random()),
        });
        const warn = jest.spyOn(handler['log'], 'warn');
        dateProvider.setTime(SHORT_BUDGET_NOW_MS);

        const result = await handler.handleCheckpointProposal(
          await makeProposal({ archiveRoot, checkpointHeader: header }),
          proposalInfo,
        );

        expect(result).toEqual({
          isValid: false,
          reason: 'inbox_prefix_unavailable',
          checkpointNumber: CheckpointNumber(1),
        });
        expect(l1ToL2MessageSource.getL1ToL2MessageRange.mock.calls.length).toBeGreaterThan(1);
        expect(warn).toHaveBeenCalledWith(
          expect.any(String),
          expect.objectContaining({ reason: 'inbox_prefix_sync_timeout', firstReason: 'inbox_prefix_unavailable' }),
        );
      });

      it('lets a failing forced sync escape rather than turning it into a verdict', async () => {
        const header = makeHeader({ inboxRollingHash: Fr.random() });
        setupDeepValidationMocks({ header });
        setupCheckpointWithConsumption({ firstBlockNumber: 5, parentLeafCount: 3, lastLeafCount: 7 });
        l1ToL2MessageSource.getL1ToL2MessageRange.mockRejectedValue(new Error('Inbox message range is not synced'));
        blockSource.syncImmediate.mockResolvedValueOnce(undefined).mockRejectedValue(new Error('db down'));
        dateProvider.setTime(SHORT_BUDGET_NOW_MS);

        await expect(
          handler.handleCheckpointProposal(await makeProposal({ archiveRoot, checkpointHeader: header }), proposalInfo),
        ).rejects.toThrow('db down');
      });
    });

    it('returns checkpoint_header_mismatch when headers differ', async () => {
      const proposalHeader = makeHeader();
      const computedHeader = makeHeader({ totalManaUsed: new Fr(999) });

      setupDeepValidationMocks({ header: computedHeader });

      const proposal = await makeProposal({ archiveRoot, checkpointHeader: proposalHeader });
      const result = await handler.handleCheckpointProposal(proposal, proposalInfo);
      expect(result).toEqual({
        isValid: false,
        reason: 'checkpoint_header_mismatch',
        checkpointNumber: CheckpointNumber(1),
      });
      expect(mockDispose).toHaveBeenCalled();
    });

    // The archiver can prune the checkpoint's blocks and insert the L1 version at the same numbers while the checkpoint
    // is rebuilt, so reads of the local chain by number no longer describe the chain the proposal was built on.
    it('refuses without punishing when its last block is pruned while the checkpoint is rebuilt', async () => {
      setupDeepValidationMocks({ header: makeHeader({ totalManaUsed: new Fr(999) }) });
      const rebuild = mockCheckpointBuilder.completeCheckpoint.getMockImplementation()!;
      mockCheckpointBuilder.completeCheckpoint.mockImplementation(() => {
        blockSource.getBlockData.mockImplementation(query =>
          Promise.resolve('archive' in query ? undefined : ({ header: makeBlockHeader() } as BlockData)),
        );
        return rebuild();
      });
      const failures: CheckpointProposalValidationResult[] = [];
      handler.setCheckpointProposalValidationFailureCallback((_proposal, result) => {
        failures.push(result);
      });
      const p2p = mock<P2P>();
      let checkpointHandler: ((proposal: any, sender: any) => Promise<unknown>) | undefined;
      p2p.registerAllNodesCheckpointProposalHandler.mockImplementation(h => {
        checkpointHandler = h;
      });
      handler.register(p2p, true);

      await checkpointHandler!(await makeProposal({ archiveRoot, checkpointHeader: makeHeader() }), {} as any);

      expect(failures).toEqual([
        { isValid: false, reason: 'last_block_pruned_during_validation', checkpointNumber: CheckpointNumber(1) },
      ]);
      expect(SLASHABLE_CHECKPOINT_PROPOSAL_VALIDATION_RESULT['last_block_pruned_during_validation']).toBe(false);
      expect(handler.hasInvalidProposals(SlotNumber(1))).toBe(false);
      expect(handler.getInvalidCheckpointProposalHashes(SlotNumber(1))).toEqual([]);
      expect(reexecutionTracker.getOutcomeForSlot(SlotNumber(1))).toEqual('unvalidated');
    });

    it('returns archive_mismatch when computed archive differs from proposal', async () => {
      const header = makeHeader();

      setupDeepValidationMocks({
        header,
        archive: new AppendOnlyTreeSnapshot(Fr.random(), TreeLeafIndex(1)),
      });

      const proposal = await makeProposal({ archiveRoot, checkpointHeader: header });
      const result = await handler.handleCheckpointProposal(proposal, proposalInfo);
      expect(result).toEqual({ isValid: false, reason: 'archive_mismatch', checkpointNumber: CheckpointNumber(1) });
    });

    it('returns out_hash_mismatch when epoch out hash differs', async () => {
      const header = makeHeader({ epochOutHash: Fr.random() });

      setupDeepValidationMocks({
        header,
        archive: new AppendOnlyTreeSnapshot(archiveRoot, TreeLeafIndex(1)),
      });

      const proposal = await makeProposal({ archiveRoot, checkpointHeader: header });
      const result = await handler.handleCheckpointProposal(proposal, proposalInfo);
      expect(result).toEqual({ isValid: false, reason: 'out_hash_mismatch', checkpointNumber: CheckpointNumber(1) });
    });

    it('returns checkpoint_validation_failed when validateCheckpoint throws', async () => {
      const header = makeMatchingHeader();

      setupDeepValidationMocks({
        header,
        archive: new AppendOnlyTreeSnapshot(archiveRoot, TreeLeafIndex(1)),
        // Empty blocks array triggers validateCheckpointStructure failure ("Checkpoint has no blocks")
        blocks: [],
      });

      const proposal = await makeProposal({ archiveRoot, checkpointHeader: header });
      const result = await handler.handleCheckpointProposal(proposal, proposalInfo);
      expect(result).toEqual({
        isValid: false,
        reason: 'checkpoint_validation_failed',
        checkpointNumber: CheckpointNumber(1),
      });
    });

    /** Sets up a rebuild that matches the proposal in every comparison; returns the header the proposal signs. */
    function setupMatchingRebuild(
      headerOverrides: Partial<FieldsOf<CheckpointHeader>> = {},
      { totalManaUsed }: { totalManaUsed?: number } = {},
    ) {
      const lastArchiveRoot = Fr.random();
      const header = makeMatchingHeader({ lastArchiveRoot, ...headerOverrides });

      // Block global variables must match the checkpoint header fields
      const blockHeader = makeBlockHeader(1, {
        slotNumber: SlotNumber(1),
        coinbase: header.coinbase,
        feeRecipient: header.feeRecipient,
        gasFees: header.gasFees,
        timestamp: header.timestamp,
      });
      unfreeze(blockHeader).lastArchive = new AppendOnlyTreeSnapshot(lastArchiveRoot, TreeLeafIndex(0));
      if (totalManaUsed !== undefined) {
        unfreeze(blockHeader).totalManaUsed = new Fr(totalManaUsed);
      }

      const minimalBlock = {
        archive: new AppendOnlyTreeSnapshot(archiveRoot, TreeLeafIndex(1)),
        number: 1,
        checkpointNumber: CheckpointNumber(1),
        indexWithinCheckpoint: 0,
        slot: SlotNumber(1),
        header: blockHeader,
        body: { txEffects: [] },
        computeDAGasUsed: () => 0,
        toBlobFields: () => [],
      } as unknown as L2Block;

      setupDeepValidationMocks(
        {
          header,
          archive: new AppendOnlyTreeSnapshot(archiveRoot, TreeLeafIndex(1)),
          blocks: [minimalBlock],
          number: CheckpointNumber(1),
          slot: SlotNumber(1),
          toBlobFields: () => [],
        },
        { forkArchiveRoot: lastArchiveRoot },
      );
      return header;
    }

    it('returns isValid true when everything matches', async () => {
      const header = setupMatchingRebuild();

      const proposal = await makeProposal({ archiveRoot, checkpointHeader: header });
      const result = await handler.handleCheckpointProposal(proposal, proposalInfo);
      expect(result).toEqual({ isValid: true, checkpointNumber: CheckpointNumber(1) });
      expect(mockDispose).toHaveBeenCalled();
    });

    describe('rollup mana limit raised by governance', () => {
      it('accepts a proposal above the startup limit once the provider has the raised limit', async () => {
        // The node started with 200M; governance has since raised it to 300M and the provider has caught up.
        feeConfigProvider.setFeeConfig({ manaLimit: 300_000_000n });
        const header = setupMatchingRebuild({}, { totalManaUsed: 250_000_000 });

        const proposal = await makeProposal({ archiveRoot, checkpointHeader: header });
        const result = await handler.handleCheckpointProposal(proposal, proposalInfo);
        expect(result).toEqual({ isValid: true, checkpointNumber: CheckpointNumber(1) });
      });

      it("rejects a proposal above the provider's current limit", async () => {
        feeConfigProvider.setFeeConfig({ manaLimit: 200_000_000n });
        const header = setupMatchingRebuild({}, { totalManaUsed: 250_000_000 });

        const proposal = await makeProposal({ archiveRoot, checkpointHeader: header });
        const result = await handler.handleCheckpointProposal(proposal, proposalInfo);
        expect(result).toEqual({
          isValid: false,
          reason: 'checkpoint_validation_failed',
          checkpointNumber: CheckpointNumber(1),
        });
      });
    });

    // A local fault while validating is not a verdict about the proposal: it escapes, caches nothing, records no
    // outcome and reaches no failure callback, so the next evaluation of the same payload starts afresh. Only the
    // fork itself failing is a recorded (non-punitive) verdict.
    describe('local faults during validation', () => {
      /** Registers the all-nodes handler and collects what it reports to the failure callback. */
      function registerCheckpointHandler() {
        const failures: CheckpointProposalValidationResult[] = [];
        handler.setCheckpointProposalValidationFailureCallback((_proposal, result) => {
          failures.push(result);
        });
        const p2p = mock<P2P>();
        let checkpointHandler: ((proposal: any, sender: any) => Promise<unknown>) | undefined;
        p2p.registerAllNodesCheckpointProposalHandler.mockImplementation(h => {
          checkpointHandler = h;
        });
        handler.register(p2p, true);
        return { checkpointHandler: checkpointHandler!, failures };
      }

      /** Asserts that validating `proposal` throws `message` and leaves no verdict behind anywhere. */
      async function expectEscapesWithoutVerdict(proposal: ValidatedCheckpointProposalCore, message: string) {
        await expect(handler.handleCheckpointProposal(proposal, proposalInfo)).rejects.toThrow(message);
        expect(reexecutionTracker.getOutcomeForSlot(SlotNumber(1))).toBeUndefined();

        // Nothing was cached, so the all-nodes handler validates the same payload again; it absorbs the throw.
        blockSource.getBlocksForSlot.mockClear();
        const { checkpointHandler, failures } = registerCheckpointHandler();
        await checkpointHandler(proposal, {});
        expect(blockSource.getBlocksForSlot).toHaveBeenCalled();
        expect(failures).toEqual([]);
        expect(handler.hasInvalidProposals(SlotNumber(1))).toBe(false);
        expect(reexecutionTracker.getOutcomeForSlot(SlotNumber(1))).toBeUndefined();
      }

      it('escapes when the ancestry lookup fails', async () => {
        const header = setupMatchingRebuild();
        blockSource.getCheckpointsData.mockRejectedValue(new Error('checkpoint store unavailable'));

        await expectEscapesWithoutVerdict(
          await makeProposal({ archiveRoot, checkpointHeader: header }),
          'checkpoint store unavailable',
        );
      });

      it('escapes when opening the checkpoint fails, still disposing the fork', async () => {
        const header = setupMatchingRebuild();
        checkpointsBuilder.openCheckpoint.mockRejectedValue(new Error('open failed'));

        await expectEscapesWithoutVerdict(await makeProposal({ archiveRoot, checkpointHeader: header }), 'open failed');
        expect(mockDispose).toHaveBeenCalled();
      });

      it('escapes when completing the checkpoint fails, still disposing the fork', async () => {
        const header = setupMatchingRebuild();
        mockCheckpointBuilder.completeCheckpoint.mockRejectedValue(new Error('complete failed'));

        await expectEscapesWithoutVerdict(
          await makeProposal({ archiveRoot, checkpointHeader: header }),
          'complete failed',
        );
        expect(mockDispose).toHaveBeenCalled();
      });

      it('escapes when reading the fork archive fails, rather than reporting an unsynced world state', async () => {
        const header = setupMatchingRebuild();
        checkpointsBuilder.getFork.mockResolvedValue({
          [Symbol.asyncDispose]: mockDispose,
          getTreeInfo: () => Promise.reject(new Error('tree read failed')),
        } as any);

        await expectEscapesWithoutVerdict(
          await makeProposal({ archiveRoot, checkpointHeader: header }),
          'tree read failed',
        );
        expect(mockDispose).toHaveBeenCalled();
      });

      it('escapes when disposing the fork fails after every comparison passed', async () => {
        const header = setupMatchingRebuild();
        mockDispose.mockImplementation(() => Promise.reject(new Error('dispose failed')));

        await expectEscapesWithoutVerdict(
          await makeProposal({ archiveRoot, checkpointHeader: header }),
          'dispose failed',
        );
      });

      it('records and caches a failed fork as world_state_not_synced', async () => {
        const header = setupMatchingRebuild();
        checkpointsBuilder.getFork.mockRejectedValue(new Error('Unable to initialize from future block'));
        const proposal = await makeProposal({ archiveRoot, checkpointHeader: header });

        const expected = { isValid: false, reason: 'world_state_not_synced', checkpointNumber: CheckpointNumber(1) };
        await expect(handler.handleCheckpointProposal(proposal, proposalInfo)).resolves.toEqual(expected);
        expect(reexecutionTracker.getOutcomeForSlot(SlotNumber(1))).toEqual('unvalidated');

        checkpointsBuilder.getFork.mockClear();
        await expect(handler.handleCheckpointProposal(proposal, proposalInfo)).resolves.toEqual(expected);
        expect(checkpointsBuilder.getFork).not.toHaveBeenCalled();
      });

      it('keeps the fork open until the rebuilt checkpoint has been compared', async () => {
        const computedHeader = makeHeader({ totalManaUsed: new Fr(999) });
        let disposalsAtComparison: number | undefined;
        jest.spyOn(computedHeader, 'equals').mockImplementation(() => {
          disposalsAtComparison = mockDispose.mock.calls.length;
          return false;
        });
        setupDeepValidationMocks({ header: computedHeader });

        const result = await handler.handleCheckpointProposal(
          await makeProposal({ archiveRoot, checkpointHeader: makeHeader() }),
          proposalInfo,
        );

        expect(result).toEqual({
          isValid: false,
          reason: 'checkpoint_header_mismatch',
          checkpointNumber: CheckpointNumber(1),
        });
        expect(disposalsAtComparison).toBe(0);
        expect(mockDispose).toHaveBeenCalledTimes(1);
      });

      // The last block is read again after a fresh verdict is cached, so a fault in that read loses the call but not
      // the verdict: the next call for the payload reuses it and goes straight to the endpoint gate.
      it('keeps a fresh valid verdict cached when the read after it fails', async () => {
        const header = setupMatchingRebuild();
        let archiveReads = 0;
        blockSource.getBlockData.mockImplementation(query =>
          'archive' in query && ++archiveReads === 1
            ? Promise.reject(new Error('block store unavailable'))
            : Promise.resolve({ header: makeBlockHeader() } as BlockData),
        );
        const proposal = await makeProposal({ archiveRoot, checkpointHeader: header });

        await expect(handler.handleCheckpointProposal(proposal, proposalInfo)).rejects.toThrow(
          'block store unavailable',
        );

        blockSource.getBlocksForSlot.mockClear();
        await expect(handler.handleCheckpointProposal(proposal, proposalInfo)).resolves.toEqual({
          isValid: true,
          checkpointNumber: CheckpointNumber(1),
        });
        expect(blockSource.getBlocksForSlot).not.toHaveBeenCalled();
      });

      it('leaves the cached verdict for another payload in place when a validation throws', async () => {
        setupDeepValidationMocks({ header: makeHeader({ totalManaUsed: new Fr(999) }) });
        const proposalA = await makeProposal({ archiveRoot, checkpointHeader: makeHeader() });
        const verdictA = await handler.handleCheckpointProposal(proposalA, proposalInfo);
        expect(verdictA).toMatchObject({ isValid: false, reason: 'checkpoint_header_mismatch' });

        checkpointsBuilder.openCheckpoint.mockRejectedValueOnce(new Error('open failed'));
        const proposalB = await makeProposal({
          archiveRoot,
          checkpointHeader: makeHeader({ totalManaUsed: new Fr(5) }),
        });
        await expect(handler.handleCheckpointProposal(proposalB, proposalInfo)).rejects.toThrow('open failed');

        blockSource.getBlocksForSlot.mockClear();
        await expect(handler.handleCheckpointProposal(proposalA, proposalInfo)).resolves.toEqual(verdictA);
        expect(blockSource.getBlocksForSlot).not.toHaveBeenCalled();
      });
    });

    it('disposes fork even when validation fails', async () => {
      setupDeepValidationMocks({ header: CheckpointHeader.empty() });

      const proposal = await makeProposal({ archiveRoot, checkpointHeader: makeHeader() });
      await handler.handleCheckpointProposal(proposal, proposalInfo);
      expect(mockDispose).toHaveBeenCalled();
    });

    // Parent of the single block (number 1) used across the deep-validation setup.
    const parentBlockNumber = BlockNumber(0);

    // getFork syncs world state to the parent block before forking (see FullNodeCheckpointsBuilder tests).
    // This asserts the caller forks at the parent block number (one before the checkpoint's first block),
    // passing the parent's block hash (looked up from the block source) for reorg detection.
    it('forks at the parent block number, passing its block hash', async () => {
      const parentBlockHash = BlockHash.random();
      setupDeepValidationMocks({ header: makeHeader({ totalManaUsed: new Fr(999) }) });
      blockSource.getBlockData.mockResolvedValue({
        header: makeBlockHeader(),
        blockHash: parentBlockHash,
      } as BlockData);

      const proposal = await makeProposal({ archiveRoot, checkpointHeader: makeHeader() });
      await handler.handleCheckpointProposal(proposal, proposalInfo);

      expect(checkpointsBuilder.getFork).toHaveBeenCalledWith(parentBlockNumber, parentBlockHash);
    });

    /** Runs `proposal` through the registered all-nodes checkpoint handler and returns the failures it reported. */
    async function runAllNodesCheckpointHandler(proposal: Awaited<ReturnType<typeof makeProposal>>) {
      const failures: CheckpointProposalValidationResult[] = [];
      handler.setCheckpointProposalValidationFailureCallback((_proposal, result) => {
        failures.push(result);
      });
      const p2p = mock<P2P>();
      let checkpointHandler: ((proposal: any, sender: any) => Promise<unknown>) | undefined;
      p2p.registerAllNodesCheckpointProposalHandler.mockImplementation(h => {
        checkpointHandler = h;
      });
      handler.register(p2p, true);
      await checkpointHandler!(proposal, {} as any);
      return failures;
    }

    // The rebuild and the checkpoint circuit both take the header's lastArchiveRoot from the archive the checkpoint's
    // first block builds on, so a header naming any other archive is the proposer's doing. A fork whose archive
    // disagrees with that first block is this node's world state off the archiver's chain, which is not.
    describe('checkpoint last archive root', () => {
      const chainArchiveRoot = Fr.random();

      /** A proposal whose header claims `lastArchiveRoot`, over the deep-validation blocks. */
      async function makeProposalClaiming(lastArchiveRoot: Fr, overrides: Partial<FieldsOf<CheckpointHeader>> = {}) {
        return await makeProposal({ archiveRoot, checkpointHeader: makeHeader({ lastArchiveRoot, ...overrides }) });
      }

      it('rejects a last archive root other than the first block one, before any inbox wait or fork', async () => {
        setupDeepValidationMocks(
          { header: makeHeader({ lastArchiveRoot: chainArchiveRoot }) },
          { forkArchiveRoot: chainArchiveRoot },
        );

        const result = await handler.handleCheckpointProposal(await makeProposalClaiming(Fr.random()), proposalInfo);

        expect(result).toEqual({
          isValid: false,
          reason: 'last_archive_root_mismatch',
          checkpointNumber: CheckpointNumber(1),
        });
        expect(SLASHABLE_CHECKPOINT_PROPOSAL_VALIDATION_RESULT['last_archive_root_mismatch']).toBe(true);
        expect(l1ToL2MessageSource.getL1ToL2MessageRange).not.toHaveBeenCalled();
        expect(checkpointsBuilder.getFork).not.toHaveBeenCalled();
        expect(checkpointsBuilder.openCheckpoint).not.toHaveBeenCalled();
      });

      it('does not let a wrong last archive root hide another falsified header field', async () => {
        setupDeepValidationMocks(
          { header: makeHeader({ lastArchiveRoot: chainArchiveRoot }) },
          { forkArchiveRoot: chainArchiveRoot },
        );

        const result = await handler.handleCheckpointProposal(
          await makeProposalClaiming(Fr.random(), { totalManaUsed: new Fr(999) }),
          proposalInfo,
        );

        expect(result).toEqual({
          isValid: false,
          reason: 'last_archive_root_mismatch',
          checkpointNumber: CheckpointNumber(1),
        });
      });

      it('refuses without punishing when world state forks off the chain the first block builds on', async () => {
        setupDeepValidationMocks(
          { header: makeHeader({ lastArchiveRoot: chainArchiveRoot }) },
          { forkArchiveRoot: Fr.random(), firstBlockLastArchiveRoot: chainArchiveRoot },
        );

        const result = await handler.handleCheckpointProposal(
          await makeProposalClaiming(chainArchiveRoot),
          proposalInfo,
        );

        expect(result).toEqual({
          isValid: false,
          reason: 'initial_archive_mismatch',
          checkpointNumber: CheckpointNumber(1),
        });
        expect(SLASHABLE_CHECKPOINT_PROPOSAL_VALIDATION_RESULT['initial_archive_mismatch']).toBe(false);
        expect(mockDispose).toHaveBeenCalled();
        expect(checkpointsBuilder.openCheckpoint).not.toHaveBeenCalled();
      });

      it('marks the slot invalid and records an invalid outcome for a wrong last archive root', async () => {
        setupDeepValidationMocks(
          { header: makeHeader({ lastArchiveRoot: chainArchiveRoot }) },
          { forkArchiveRoot: chainArchiveRoot },
        );
        const proposal = await makeProposalClaiming(Fr.random());

        const failures = await runAllNodesCheckpointHandler(proposal);

        expect(failures).toEqual([
          { isValid: false, reason: 'last_archive_root_mismatch', checkpointNumber: CheckpointNumber(1) },
        ]);
        expect(handler.hasInvalidProposals(SlotNumber(1))).toBe(true);
        expect(handler.getInvalidCheckpointProposalHashes(SlotNumber(1))).toEqual([proposal.getPayloadHash()]);
        expect(reexecutionTracker.getOutcomeForSlot(SlotNumber(1))).toEqual('invalid');
      });

      it('leaves the slot unmarked and unvalidated when world state forks off the archiver chain', async () => {
        setupDeepValidationMocks(
          { header: makeHeader({ lastArchiveRoot: chainArchiveRoot }) },
          { forkArchiveRoot: Fr.random(), firstBlockLastArchiveRoot: chainArchiveRoot },
        );

        const failures = await runAllNodesCheckpointHandler(await makeProposalClaiming(chainArchiveRoot));

        expect(failures).toEqual([
          { isValid: false, reason: 'initial_archive_mismatch', checkpointNumber: CheckpointNumber(1) },
        ]);
        expect(handler.hasInvalidProposals(SlotNumber(1))).toBe(false);
        expect(handler.getInvalidCheckpointProposalHashes(SlotNumber(1))).toEqual([]);
        expect(reexecutionTracker.getOutcomeForSlot(SlotNumber(1))).toEqual('unvalidated');
      });

      it('refuses without punishing a wrong last archive root once the last block is pruned', async () => {
        setupDeepValidationMocks(
          { header: makeHeader({ lastArchiveRoot: chainArchiveRoot }) },
          { forkArchiveRoot: chainArchiveRoot },
        );
        blockSource.getBlockData.mockImplementation(query =>
          Promise.resolve('archive' in query ? undefined : ({ header: makeBlockHeader() } as BlockData)),
        );

        const failures = await runAllNodesCheckpointHandler(await makeProposalClaiming(Fr.random()));

        expect(failures).toEqual([
          { isValid: false, reason: 'last_block_pruned_during_validation', checkpointNumber: CheckpointNumber(1) },
        ]);
        expect(handler.hasInvalidProposals(SlotNumber(1))).toBe(false);
        expect(reexecutionTracker.getOutcomeForSlot(SlotNumber(1))).toEqual('unvalidated');
      });

      // The archiver skips a block whose body it cannot load, so a slot read can come back as a contiguous chain
      // that starts past the checkpoint's first block. That block builds on another archive than the honest header
      // names, which must not be read as the proposer's lie.
      it('does not blame the proposer when the local slot read is missing the checkpoint first block', async () => {
        setupDeepValidationMocks(
          { header: makeHeader({ lastArchiveRoot: chainArchiveRoot }) },
          { forkArchiveRoot: chainArchiveRoot },
        );
        const secondBlock = {
          archive: new AppendOnlyTreeSnapshot(archiveRoot, TreeLeafIndex(2)),
          number: 2,
          checkpointNumber: CheckpointNumber(1),
          indexWithinCheckpoint: IndexWithinCheckpoint(1),
          header: {
            globalVariables: GlobalVariables.empty({ slotNumber: SlotNumber(1) }),
            state: { l1ToL2MessageTree: { nextAvailableLeafIndex: 0 } },
            lastArchive: new AppendOnlyTreeSnapshot(Fr.random(), TreeLeafIndex(1)),
          },
        } as unknown as L2Block;
        blockSource.getBlocksForSlot.mockResolvedValue([secondBlock]);

        const failures = await runAllNodesCheckpointHandler(await makeProposalClaiming(chainArchiveRoot));

        expect(failures).toEqual([{ isValid: false, reason: 'last_block_not_found' }]);
        expect(handler.hasInvalidProposals(SlotNumber(1))).toBe(false);
        expect(reexecutionTracker.getOutcomeForSlot(SlotNumber(1))).toEqual('unvalidated');
      });
    });

    // A proposal whose signed archive is followed by later blocks of the same slot leaves those blocks out. Whether this
    // node stored them before the proposal arrived depends on timing: an attester that had not yet stored them sees
    // the same payload as valid. The omission accuses the proposer only; the covered blocks' own content decides
    // whether the payload is evidence against its attesters.
    describe('a checkpoint that leaves later blocks of its slot out', () => {
      /**
       * Stores a later block of the slot after its last local block, consuming messages up to `leafCount`. Returns the
       * blocks the slot held before it, which a proposal signed at the last of them covers.
       */
      async function storeLaterBlockOfSlot(leafCount = 0) {
        const covered = await blockSource.getBlocksForSlot(SlotNumber(1));
        const last = covered[covered.length - 1];
        const later = {
          ...last,
          archive: new AppendOnlyTreeSnapshot(Fr.random(), TreeLeafIndex(covered.length + 1)),
          number: last.number + 1,
          indexWithinCheckpoint: IndexWithinCheckpoint(last.indexWithinCheckpoint + 1),
          header: {
            ...last.header,
            state: { l1ToL2MessageTree: { nextAvailableLeafIndex: leafCount } },
            lastArchive: last.archive,
          },
        } as unknown as L2Block;
        blockSource.getBlocksForSlot.mockResolvedValue([...covered, later]);
        return covered;
      }

      /** Asserts that the payload was rejected as leaving blocks out, without being recorded against its attesters. */
      function expectRejectedForProposerOnly(failures: CheckpointProposalValidationResult[]) {
        expect(failures).toEqual([
          { isValid: false, reason: 'last_block_archive_mismatch', checkpointNumber: CheckpointNumber(1) },
        ]);
        expect(handler.hasInvalidProposals(SlotNumber(1))).toBe(false);
        expect(handler.getInvalidCheckpointProposalHashes(SlotNumber(1))).toEqual([]);
        expect(reexecutionTracker.getOutcomeForSlot(SlotNumber(1))).toEqual('invalid');
      }

      it('rejects valid covered blocks as last_block_archive_mismatch without accusing the attesters', async () => {
        const header = setupMatchingRebuild();
        await storeLaterBlockOfSlot();

        const failures = await runAllNodesCheckpointHandler(
          await makeProposal({ archiveRoot, checkpointHeader: header }),
        );

        expectRejectedForProposerOnly(failures);
      });

      it.each([
        [
          'the consumed Inbox prefix is unavailable',
          () => l1ToL2MessageSource.getL1ToL2MessageRange.mockRejectedValue(new Error('Inbox range not synced')),
        ],
        [
          'forking world state fails',
          () => checkpointsBuilder.getFork.mockRejectedValue(new Error('Unable to initialize from future block')),
        ],
      ])('keeps last_block_archive_mismatch when %s', async (_name, breakLocalView) => {
        const header = setupMatchingRebuild();
        await storeLaterBlockOfSlot();
        breakLocalView();

        const failures = await runAllNodesCheckpointHandler(
          await makeProposal({ archiveRoot, checkpointHeader: header }),
        );

        expectRejectedForProposerOnly(failures);
      });

      it('reports a wrong last archive root of the covered blocks, accusing the attesters', async () => {
        setupMatchingRebuild();
        await storeLaterBlockOfSlot();
        const proposal = await makeProposal({ archiveRoot, checkpointHeader: makeMatchingHeader() });

        const failures = await runAllNodesCheckpointHandler(proposal);

        expect(failures).toEqual([
          { isValid: false, reason: 'last_archive_root_mismatch', checkpointNumber: CheckpointNumber(1) },
        ]);
        expect(handler.hasInvalidProposals(SlotNumber(1))).toBe(true);
        expect(handler.getInvalidCheckpointProposalHashes(SlotNumber(1))).toEqual([proposal.getPayloadHash()]);
      });

      // The later block consumed messages this node cannot read, so only a rebuild over the covered blocks alone
      // reaches the header comparison.
      it('rebuilds the covered blocks only, reporting their header mismatch and accusing the attesters', async () => {
        const header = setupMatchingRebuild();
        const covered = await storeLaterBlockOfSlot(4);
        const proposal = await makeProposal({
          archiveRoot,
          checkpointHeader: makeMatchingHeader({ lastArchiveRoot: header.lastArchiveRoot, totalManaUsed: new Fr(999) }),
        });

        const failures = await runAllNodesCheckpointHandler(proposal);

        expect(failures).toEqual([
          { isValid: false, reason: 'checkpoint_header_mismatch', checkpointNumber: CheckpointNumber(1) },
        ]);
        expect(handler.hasInvalidProposals(SlotNumber(1))).toBe(true);
        expect(handler.getInvalidCheckpointProposalHashes(SlotNumber(1))).toEqual([proposal.getPayloadHash()]);
        // The rebuild mock returns a fixed checkpoint, so the blocks it is handed are what shows the later one left out.
        expect(checkpointsBuilder.openCheckpoint).toHaveBeenCalledWith(
          CheckpointNumber(1),
          expect.anything(),
          expect.anything(),
          expect.anything(),
          expect.anything(),
          expect.anything(),
          expect.anything(),
          covered,
          expect.anything(),
        );
      });

      it('applies the block cap to the covered blocks only', async () => {
        handler.updateConfig({ maxBlocksPerCheckpoint: 1 });
        const header = setupMatchingRebuild();
        await storeLaterBlockOfSlot();

        const failures = await runAllNodesCheckpointHandler(
          await makeProposal({ archiveRoot, checkpointHeader: header }),
        );

        expectRejectedForProposerOnly(failures);
      });

      // A local fault while checking the covered blocks is not a verdict on them, but the omission already is one.
      it('keeps last_block_archive_mismatch when checking the covered blocks throws, still disposing the fork', async () => {
        const header = setupMatchingRebuild();
        await storeLaterBlockOfSlot();
        mockCheckpointBuilder.completeCheckpoint.mockRejectedValue(new Error('complete failed'));

        const failures = await runAllNodesCheckpointHandler(
          await makeProposal({ archiveRoot, checkpointHeader: header }),
        );

        expectRejectedForProposerOnly(failures);
        expect(mockDispose).toHaveBeenCalled();
      });

      it('keeps last_block_archive_mismatch when reading the checkpoint ancestry throws', async () => {
        const header = setupMatchingRebuild();
        await storeLaterBlockOfSlot();
        blockSource.getCheckpointsData.mockRejectedValue(new Error('checkpoint store unavailable'));

        const failures = await runAllNodesCheckpointHandler(
          await makeProposal({ archiveRoot, checkpointHeader: header }),
        );

        expectRejectedForProposerOnly(failures);
      });
    });

    // Regression: on a live node the archiver held block N (so getBlocksForSlot succeeds) while world state
    // still trailed at N-1, so forking the parent threw "Unable to initialize from future block" and the raw
    // tree error escaped as an uncaught gossipsub error. Validation must map any fork failure to a clean
    // result instead of letting it escape.
    it('returns world_state_not_synced when forking the parent block fails', async () => {
      setupDeepValidationMocks({ header: makeHeader() });
      checkpointsBuilder.getFork.mockRejectedValue(
        new Error('Unable to initialize from future block: 1 unfinalizedBlockHeight: 0. Tree name: NullifierTree'),
      );

      const proposal = await makeProposal({ archiveRoot, checkpointHeader: makeHeader() });
      const result = await handler.handleCheckpointProposal(proposal, proposalInfo);

      expect(result).toEqual({
        isValid: false,
        reason: 'world_state_not_synced',
        checkpointNumber: CheckpointNumber(1),
      });
    });

    describe('live Inbox endpoint gate', () => {
      /**
       * Sets up a two-block checkpoint whose blocks, ancestry and consumed content all check out: it starts from
       * message total 3, its first block consumes through `midLeafCount` and its last through `lastLeafCount`, so
       * the only open question left is whether the position it ends at is a live Inbox bucket endpoint. Returns
       * the header the proposal signs, committing to `inboxRollingHash`.
       */
      function setupContentValidCheckpoint({
        midLeafCount,
        lastLeafCount,
      }: {
        midLeafCount: number;
        lastLeafCount: number;
      }) {
        const inboxRollingHash = Fr.random();
        const header = makeMatchingHeader({ inboxRollingHash });
        const blockHeader = makeBlockHeader(1, {
          slotNumber: SlotNumber(1),
          coinbase: header.coinbase,
          feeRecipient: header.feeRecipient,
          gasFees: header.gasFees,
          timestamp: header.timestamp,
        });
        unfreeze(blockHeader).lastArchive = new AppendOnlyTreeSnapshot(Fr.ZERO, TreeLeafIndex(0));
        // The rebuilt checkpoint is mocked wholesale, so its block only has to satisfy the final structural
        // validation; the blocks the archiver serves below are what the counts and the endpoint derive from.
        const computedBlock = {
          archive: new AppendOnlyTreeSnapshot(archiveRoot, TreeLeafIndex(1)),
          number: 5,
          checkpointNumber: CheckpointNumber(1),
          indexWithinCheckpoint: 0,
          slot: SlotNumber(1),
          header: blockHeader,
          body: { txEffects: [] },
          computeDAGasUsed: () => 0,
          toBlobFields: () => [],
        } as unknown as L2Block;
        setupDeepValidationMocks({
          header,
          archive: new AppendOnlyTreeSnapshot(archiveRoot, TreeLeafIndex(1)),
          blocks: [computedBlock],
          number: CheckpointNumber(1),
          slot: SlotNumber(1),
          toBlobFields: () => [],
        });

        // The checkpoint is blocks 5 and 6 of slot 1; block 4, before it, consumed through message total 3.
        const midArchive = Fr.random();
        const midBlock = {
          archive: new AppendOnlyTreeSnapshot(midArchive, TreeLeafIndex(1)),
          number: 5,
          checkpointNumber: CheckpointNumber(1),
          indexWithinCheckpoint: 0,
          header: {
            globalVariables: GlobalVariables.empty({ slotNumber: SlotNumber(1) }),
            state: { l1ToL2MessageTree: { nextAvailableLeafIndex: midLeafCount } },
            lastArchive: new AppendOnlyTreeSnapshot(Fr.ZERO, TreeLeafIndex(0)),
            getBlockNumber: () => 5,
          },
        } as unknown as L2Block;
        const lastBlock = {
          archive: new AppendOnlyTreeSnapshot(archiveRoot, TreeLeafIndex(2)),
          number: 6,
          checkpointNumber: CheckpointNumber(1),
          indexWithinCheckpoint: 1,
          header: {
            globalVariables: GlobalVariables.empty({ slotNumber: SlotNumber(1) }),
            state: { l1ToL2MessageTree: { nextAvailableLeafIndex: lastLeafCount } },
            lastArchive: new AppendOnlyTreeSnapshot(midArchive, TreeLeafIndex(1)),
            getBlockNumber: () => 6,
          },
        } as unknown as L2Block;
        blockSource.getBlocksForSlot.mockResolvedValue([midBlock, lastBlock]);
        blockSource.getBlockData.mockImplementation(query =>
          Promise.resolve(
            'number' in query && query.number === 4
              ? ({ header: { state: { l1ToL2MessageTree: { nextAvailableLeafIndex: 3 } } } } as unknown as BlockData)
              : (lastBlock as unknown as BlockData),
          ),
        );
        mockConsumedRange(3n, BigInt(lastLeafCount), [new Fr(1), new Fr(2), new Fr(3), new Fr(4)], inboxRollingHash);
        return { header, inboxRollingHash };
      }

      /** Runs the checkpoint proposal signing `header` through validation. */
      async function validate(header: CheckpointHeader) {
        return await handler.handleCheckpointProposal(
          await makeProposal({ archiveRoot, checkpointHeader: header }),
          proposalInfo,
        );
      }

      /**
       * Asserts what a refusal actually records: it is not slashable, sets no invalid-slot marker and reaches no
       * peer-penalty path, and the slot is recorded with the existing local-inability outcome rather than valid.
       */
      function expectNonPunitiveRefusal(
        result: CheckpointProposalValidationResult,
        reason: 'inbox_endpoint_mismatch' | 'inbox_endpoint_unavailable',
      ) {
        expect(result).toEqual({ isValid: false, reason, checkpointNumber: CheckpointNumber(1) });
        expect(SLASHABLE_CHECKPOINT_PROPOSAL_VALIDATION_RESULT[reason]).toBe(false);
        expect(handler.hasInvalidProposals(SlotNumber(1))).toBe(false);
        expect(handler.hasProposalEquivocation(SlotNumber(1))).toBe(false);
        expect(reexecutionTracker.getOutcomeForSlot(SlotNumber(1))).toEqual('unvalidated');
      }

      // The checkpoint's first block ends at 5, inside the bucket closing at 7: only where the checkpoint itself
      // ends has to be a boundary, so the arbitrary prefix its blocks consumed stays allowed.
      it('accepts a checkpoint whose final position closes a live bucket with the signed rolling hash', async () => {
        const { header, inboxRollingHash } = setupContentValidCheckpoint({ midLeafCount: 5, lastLeafCount: 7 });
        inbox.setBuckets([{ seq: 4n, total: 7n, rollingHash: inboxRollingHash }]);

        const result = await validate(header);

        expect(result).toEqual({ isValid: true, checkpointNumber: CheckpointNumber(1) });
        // The last block's own consumed total, resolved once against a height read before the call. The
        // intermediate block's position is never asked about.
        expect(inbox.reads).toEqual([{ upperBound: 7n, blockNumber: 900n }]);
      });

      // A checkpoint that consumed nothing still ends somewhere: the position it inherited, which has to be a live
      // boundary like any other, and is one as long as the ring has not evicted it.
      it('accepts a checkpoint that consumed no new messages while its inherited position is still live', async () => {
        const { header, inboxRollingHash } = setupContentValidCheckpoint({ midLeafCount: 3, lastLeafCount: 3 });
        inbox.setBuckets([{ seq: 2n, total: 3n, rollingHash: inboxRollingHash }]);

        const result = await validate(header);

        expect(result).toEqual({ isValid: true, checkpointNumber: CheckpointNumber(1) });
        expect(inbox.reads).toEqual([{ upperBound: 3n, blockNumber: 900n }]);
      });

      // Blocks may consume an arbitrary prefix, so a checkpoint can be entirely content-valid and still finish
      // inside a bucket. The resolver answers with the boundary below it, which is not a match.
      it('refuses a final position that falls inside a live bucket', async () => {
        const { header, inboxRollingHash } = setupContentValidCheckpoint({ midLeafCount: 5, lastLeafCount: 7 });
        inbox.setBuckets([
          { seq: 3n, total: 3n, rollingHash: Fr.random() },
          { seq: 4n, total: 9n, rollingHash: inboxRollingHash },
        ]);

        expectNonPunitiveRefusal(await validate(header), 'inbox_endpoint_mismatch');
      });

      it('refuses a live boundary that commits to a different message prefix than the signed one', async () => {
        const { header } = setupContentValidCheckpoint({ midLeafCount: 5, lastLeafCount: 7 });
        inbox.setBuckets([{ seq: 4n, total: 7n, rollingHash: Fr.random() }]);

        expectNonPunitiveRefusal(await validate(header), 'inbox_endpoint_mismatch');
      });

      // A missing endpoint is never special-cased into success: the ring may simply have evicted it.
      it('refuses a position no live bucket reaches any more', async () => {
        const { header, inboxRollingHash } = setupContentValidCheckpoint({ midLeafCount: 5, lastLeafCount: 7 });
        inbox.setBuckets([{ seq: 40n, total: 5000n, rollingHash: inboxRollingHash }]);

        expectNonPunitiveRefusal(await validate(header), 'inbox_endpoint_mismatch');
      });

      it('refuses, without attributing anything to the proposer, when the L1 view cannot be read', async () => {
        const { header } = setupContentValidCheckpoint({ midLeafCount: 5, lastLeafCount: 7 });
        inbox.setUnreadable(new Error('l1 rpc request failed'));

        expectNonPunitiveRefusal(await validate(header), 'inbox_endpoint_unavailable');
      });

      // A provider still catching up reports the boundary below the checkpoint's end. The gate re-reads within its
      // own window, so a view that recovers in time still yields a valid verdict.
      it('accepts once a lagging provider catches up within the retry window', async () => {
        const { header, inboxRollingHash } = setupContentValidCheckpoint({ midLeafCount: 5, lastLeafCount: 7 });
        inbox.setBuckets([{ seq: 3n, total: 3n, rollingHash: Fr.random() }]);
        inbox.onRead(readIndex => {
          if (readIndex > 0) {
            inbox.setBuckets([{ seq: 4n, total: 7n, rollingHash: inboxRollingHash }]);
          }
        });

        const result = await validate(header);

        expect(result).toEqual({ isValid: true, checkpointNumber: CheckpointNumber(1) });
        expect(inbox.reads.length).toBeGreaterThan(1);
      });

      // The window is a ceiling on the stage, not a deadline consulted between attempts: a provider that accepts
      // the call and never answers must not keep this local operation alive for the rest of the slot.
      it('gives up at its own ceiling when the L1 read never settles', async () => {
        const { header } = setupContentValidCheckpoint({ midLeafCount: 5, lastLeafCount: 7 });
        inbox.setUnresponsive(true);
        // Start of slot 1, so the attestation window has its full budget: only the stage's own ceiling can end it.
        dateProvider.setTime(0);
        const timer = new Timer();

        const result = await validate(header);

        // Slot 1's attestation deadline is 40s; the endpoint stage may only take two seconds.
        expect(timer.ms()).toBeLessThan(10_000);
        expectNonPunitiveRefusal(result, 'inbox_endpoint_unavailable');
        // The abandoned attempt is not replaced by another read against the same stuck provider.
        expect(inbox.reads).toHaveLength(1);
      });

      // The all-nodes callback runs before any attestation, so a checkpoint without endpoint evidence must not
      // become the parent this node pipelines the next slot on.
      it('does not become the accepted proposed checkpoint when the endpoint is not live', async () => {
        const { header } = setupContentValidCheckpoint({ midLeafCount: 5, lastLeafCount: 7 });
        inbox.setBuckets([{ seq: 3n, total: 3n, rollingHash: Fr.random() }]);
        const archiver = mock<Pick<Archiver, 'addProposedCheckpoint' | 'getProposedCheckpointData'>>();
        const p2p = mock<P2P>();
        let checkpointHandler: ((proposal: any, sender: any) => Promise<unknown>) | undefined;
        p2p.registerAllNodesCheckpointProposalHandler.mockImplementation(h => {
          checkpointHandler = h;
        });
        handler.register(p2p, true, archiver);

        await checkpointHandler!(await makeProposal({ archiveRoot, checkpointHeader: header }), {} as any);

        expect(archiver.addProposedCheckpoint).not.toHaveBeenCalled();
        expect(handler.hasInvalidProposals(SlotNumber(1))).toBe(false);
      });

      it('sets the proposed checkpoint once the endpoint is confirmed live', async () => {
        const { header, inboxRollingHash } = setupContentValidCheckpoint({ midLeafCount: 5, lastLeafCount: 7 });
        inbox.setBuckets([{ seq: 4n, total: 7n, rollingHash: inboxRollingHash }]);
        const archiver = mock<Pick<Archiver, 'addProposedCheckpoint' | 'getProposedCheckpointData'>>();
        archiver.addProposedCheckpoint.mockResolvedValue(undefined);
        const p2p = mock<P2P>();
        let checkpointHandler: ((proposal: any, sender: any) => Promise<unknown>) | undefined;
        p2p.registerAllNodesCheckpointProposalHandler.mockImplementation(h => {
          checkpointHandler = h;
        });
        handler.register(p2p, true, archiver);

        await checkpointHandler!(await makeProposal({ archiveRoot, checkpointHeader: header }), {} as any);

        expect(archiver.addProposedCheckpoint).toHaveBeenCalled();
      });

      // p2p calls the handler twice for one proposal: the all-nodes validation, then the attestation right after
      // it. The second call consumes the decision the first one reached for that exact signed payload, so the
      // pair costs one endpoint sequence and the attestation never queries the Inbox for itself.
      it('makes no second Inbox query for the attestation callback that immediately follows', async () => {
        const { header, inboxRollingHash } = setupContentValidCheckpoint({ midLeafCount: 5, lastLeafCount: 7 });
        inbox.setBuckets([{ seq: 4n, total: 7n, rollingHash: inboxRollingHash }]);
        const proposal = await makeProposal({ archiveRoot, checkpointHeader: header });

        await handler.handleCheckpointProposal(proposal, proposalInfo);
        // Whatever L1 now says is irrelevant: the second callback must not ask it.
        inbox.setUnreadable(new Error('l1 rpc request failed'));

        await expect(handler.handleCheckpointProposal(proposal, proposalInfo)).resolves.toEqual({
          isValid: true,
          checkpointNumber: CheckpointNumber(1),
        });
        expect(inbox.reads).toHaveLength(1);
        expect(checkpointsBuilder.openCheckpoint).toHaveBeenCalledTimes(1);
      });

      // The handoff is for the adjacent pair only. A third, independent dispatch of the same payload has to
      // establish the endpoint for itself rather than inherit a decision of unbounded age.
      it('checks for itself on a later independent dispatch of the same payload', async () => {
        const { header, inboxRollingHash } = setupContentValidCheckpoint({ midLeafCount: 5, lastLeafCount: 7 });
        inbox.setBuckets([{ seq: 4n, total: 7n, rollingHash: inboxRollingHash }]);
        const proposal = await makeProposal({ archiveRoot, checkpointHeader: header });

        await handler.handleCheckpointProposal(proposal, proposalInfo);
        await handler.handleCheckpointProposal(proposal, proposalInfo);
        expect(inbox.reads).toHaveLength(1);

        // The bucket the checkpoint ends at is gone by the time an independent later attempt runs.
        inbox.setBuckets([{ seq: 40n, total: 5000n, rollingHash: inboxRollingHash }]);

        await expect(handler.handleCheckpointProposal(proposal, proposalInfo)).resolves.toEqual({
          isValid: false,
          reason: 'inbox_endpoint_mismatch',
          checkpointNumber: CheckpointNumber(1),
        });
        // At least one read of its own; a boundary that no longer resolves is re-read within the retry window.
        expect(inbox.reads.length).toBeGreaterThan(1);
      });

      // Attesting without the preceding all-nodes callback (a validator-only dispatch) inherits nothing.
      it('checks once for itself when the attestation is the first call for the payload', async () => {
        const { header, inboxRollingHash } = setupContentValidCheckpoint({ midLeafCount: 5, lastLeafCount: 7 });
        inbox.setBuckets([{ seq: 4n, total: 7n, rollingHash: inboxRollingHash }]);

        await expect(validate(header)).resolves.toEqual({ isValid: true, checkpointNumber: CheckpointNumber(1) });
        expect(inbox.reads).toHaveLength(1);
      });

      // A decision belongs to the payload that was signed, not to the slot or the archive: a proposal differing
      // in any signed field is a different question and asks L1 again.
      it('checks again when a different signed payload follows the confirmed one', async () => {
        const { header, inboxRollingHash } = setupContentValidCheckpoint({ midLeafCount: 5, lastLeafCount: 7 });
        inbox.setBuckets([{ seq: 4n, total: 7n, rollingHash: inboxRollingHash }]);

        await handler.handleCheckpointProposal(
          await makeProposal({ archiveRoot, checkpointHeader: header }),
          proposalInfo,
        );
        expect(inbox.reads).toHaveLength(1);

        // Same slot and same archive, but a different signed fee modifier, so a different payload hash.
        await handler.handleCheckpointProposal(
          await makeProposal({ archiveRoot, checkpointHeader: header, feeAssetPriceModifier: 7n }),
          proposalInfo,
        );

        expect(inbox.reads).toHaveLength(2);
      });

      // The decision rests on blocks this node holds. If the archiver pruned them between the two callbacks the
      // verdict is rebuilt, and the endpoint the pruned blocks ended at cannot be inherited either.
      it('checks again when the checkpoint blocks were pruned between the two callbacks', async () => {
        const { header, inboxRollingHash } = setupContentValidCheckpoint({ midLeafCount: 5, lastLeafCount: 7 });
        inbox.setBuckets([{ seq: 4n, total: 7n, rollingHash: inboxRollingHash }]);
        const proposal = await makeProposal({ archiveRoot, checkpointHeader: header });
        await handler.handleCheckpointProposal(proposal, proposalInfo);

        // The by-archive read the reuse path takes comes back empty once: the blocks were pruned and resynced.
        const byArchive = blockSource.getBlockData.getMockImplementation()!;
        blockSource.getBlockData.mockImplementationOnce(query =>
          'number' in query ? byArchive(query) : Promise.resolve(undefined),
        );

        await expect(handler.handleCheckpointProposal(proposal, proposalInfo)).resolves.toEqual({
          isValid: true,
          checkpointNumber: CheckpointNumber(1),
        });
        expect(checkpointsBuilder.openCheckpoint).toHaveBeenCalledTimes(2);
        expect(inbox.reads).toHaveLength(2);
      });

      // A refusal describes the L1 view at that instant, so it is not remembered as this proposal's verdict: the
      // next call re-reads and can still accept it. The content verdict the refused call paid a full rebuild for
      // is kept, so the attestation call moments later does not rebuild the checkpoint all over again.
      it('reuses the content verdict and retries only L1 once the endpoint reappears', async () => {
        const { header, inboxRollingHash } = setupContentValidCheckpoint({ midLeafCount: 5, lastLeafCount: 7 });
        inbox.setUnreadable(new Error('l1 rpc request failed'));
        const proposal = await makeProposal({ archiveRoot, checkpointHeader: header });
        await expect(handler.handleCheckpointProposal(proposal, proposalInfo)).resolves.toEqual({
          isValid: false,
          reason: 'inbox_endpoint_unavailable',
          checkpointNumber: CheckpointNumber(1),
        });

        inbox.setUnreadable(undefined);
        inbox.setBuckets([{ seq: 4n, total: 7n, rollingHash: inboxRollingHash }]);

        await expect(handler.handleCheckpointProposal(proposal, proposalInfo)).resolves.toEqual({
          isValid: true,
          checkpointNumber: CheckpointNumber(1),
        });
        expect(checkpointsBuilder.openCheckpoint).toHaveBeenCalledTimes(1);
        expect(reexecutionTracker.getOutcomeForSlot(SlotNumber(1))).toEqual('valid');
      });

      // The sentinel judges a valid proposal that never landed by whether the parent it built on is on L1, and by the
      // attestations that signed this exact payload.
      it('records the parent archive root and payload hash of the evaluated proposal', async () => {
        const { header, inboxRollingHash } = setupContentValidCheckpoint({ midLeafCount: 5, lastLeafCount: 7 });
        inbox.setBuckets([{ seq: 4n, total: 7n, rollingHash: inboxRollingHash }]);
        const proposal = await makeProposal({ archiveRoot, checkpointHeader: header });
        await handler.handleCheckpointProposal(proposal, proposalInfo);

        expect(reexecutionTracker.getRecordForSlot(SlotNumber(1))).toEqual({
          outcome: 'valid',
          checkpointNumber: CheckpointNumber(1),
          archiveRoot: proposal.archive.toString(),
          lastArchiveRoot: header.lastArchiveRoot.toString(),
          payloadHash: proposal.getPayloadHash(),
          inboxTotalMsgCount: 7n,
          inboxRollingHash,
        });
      });

      // The all-nodes callback and the attestation evaluate the same proposal twice. A local inability on a later
      // call is this node's problem, and must not retract the validation an earlier call completed.
      it('keeps the slot recorded as valid when a later call cannot read the L1 view', async () => {
        const { header, inboxRollingHash } = setupContentValidCheckpoint({ midLeafCount: 5, lastLeafCount: 7 });
        inbox.setBuckets([{ seq: 4n, total: 7n, rollingHash: inboxRollingHash }]);
        const proposal = await makeProposal({ archiveRoot, checkpointHeader: header });
        await handler.handleCheckpointProposal(proposal, proposalInfo);
        await handler.handleCheckpointProposal(proposal, proposalInfo);
        expect(reexecutionTracker.getOutcomeForSlot(SlotNumber(1))).toEqual('valid');

        inbox.setUnreadable(new Error('l1 rpc request failed'));

        await expect(handler.handleCheckpointProposal(proposal, proposalInfo)).resolves.toEqual({
          isValid: false,
          reason: 'inbox_endpoint_unavailable',
          checkpointNumber: CheckpointNumber(1),
        });
        expect(reexecutionTracker.getOutcomeForSlot(SlotNumber(1))).toEqual('valid');
      });

      // p2p evaluates one proposal twice, and an archiver rollback between the two calls prunes the blocks the
      // first verdict rested on. The second look then fails before it can name a checkpoint number at all, which
      // by checkpoint number alone is indistinguishable from a first evaluation of an unknown checkpoint.
      it('keeps the slot recorded as valid when the checkpoint blocks are pruned before a later call', async () => {
        const { header, inboxRollingHash } = setupContentValidCheckpoint({ midLeafCount: 5, lastLeafCount: 7 });
        inbox.setBuckets([{ seq: 4n, total: 7n, rollingHash: inboxRollingHash }]);
        const proposal = await makeProposal({ archiveRoot, checkpointHeader: header });

        await expect(handler.handleCheckpointProposal(proposal, proposalInfo)).resolves.toEqual({
          isValid: true,
          checkpointNumber: CheckpointNumber(1),
        });
        expect(reexecutionTracker.getOutcomeForSlot(SlotNumber(1))).toEqual('valid');

        // The archiver rolled back and the checkpoint's blocks are gone, so revalidation cannot get far enough to
        // name the checkpoint it is failing on.
        blockSource.getBlockData.mockResolvedValue(undefined);
        blockSource.getBlocksForSlot.mockResolvedValue([]);

        const result = await handler.handleCheckpointProposal(proposal, proposalInfo);

        expect(result.isValid).toBe(false);
        expect((result as { checkpointNumber?: CheckpointNumber }).checkpointNumber).toBeUndefined();
        expect(reexecutionTracker.getOutcomeForSlot(SlotNumber(1))).toEqual('valid');
      });

      // Forgetting a determination is never the safe direction, and the tracker keys its per-slot entry by slot
      // alone. An equivocating proposer whose second proposal this node cannot check must not thereby erase what
      // the first one established about the slot.
      it('keeps a slot recorded as invalid when a later proposal for it cannot be checked', async () => {
        // A different archive at this slot was already determined invalid: an equivocating proposer's first one.
        reexecutionTracker.recordOutcome(SlotNumber(1), Fr.random(), 'invalid', CheckpointNumber(1));

        const { header } = setupContentValidCheckpoint({ midLeafCount: 5, lastLeafCount: 7 });
        inbox.setUnreadable(new Error('l1 rpc request failed'));

        await expect(validate(header)).resolves.toEqual({
          isValid: false,
          reason: 'inbox_endpoint_unavailable',
          checkpointNumber: CheckpointNumber(1),
        });
        expect(reexecutionTracker.getOutcomeForSlot(SlotNumber(1))).toEqual('invalid');
      });
    });
  });

  /**
   * Builds a proposal whose parent resolves to genesis (so blockNumber = INITIAL_L2_BLOCK_NUM) and a
   * handler wired to accept it up to the block-number guard.
   */
  async function setupGenesisProposal(proposalArchive: Fr, txHashes?: TxHash[]) {
    const proposal = ValidatedBlockProposal(
      await makeBlockProposal({
        blockHeader: makeBlockHeader(1, { slotNumber: SlotNumber(1) }),
        archiveRoot: proposalArchive,
        // A consume-nothing reference to the empty prefix, so the streaming metadata checks pass and the
        // guard under test is what decides the outcome.
        inboxPrefixRef: InboxMessagePrefixRef.empty(),
        ...(txHashes ? { txHashes } : {}),
      }),
    );

    // Parent archive == genesis archive → genesis path → blockNumber = INITIAL_L2_BLOCK_NUM.
    blockSource.getGenesisValues.mockResolvedValue({
      genesisArchiveRoot: proposal.blockHeader.lastArchive.root,
    } as any);

    const txProvider = mock<ITxProvider>();
    txProvider.getTxsForBlockProposal.mockResolvedValue({ txs: [], missingTxs: [] } as any);
    const tracker = new CheckpointReexecutionTracker();

    const blockHandler = new ProposalHandler(
      checkpointsBuilder,
      mock<WorldStateSynchronizer>(),
      blockSource,
      l1ToL2MessageSource,
      inbox,
      txProvider,
      epochCache,
      consensusTimetable,
      config,
      mock<BlobClientInterface>(),
      tracker,
      checkpointFeeSource,
      metrics,
      dateProvider,
    );
    return { proposal, blockHandler, txProvider, tracker };
  }

  describe('tx collection record', () => {
    it("records the proposal's tx list as collected when every tx was collected", async () => {
      const { proposal, blockHandler, tracker } = await setupGenesisProposal(Fr.random(), [TxHash.random()]);

      await blockHandler.handleBlockProposal(proposal, {} as any, false);

      expect(tracker.hasCollectedTxs(SlotNumber(1), proposal.txHashes)).toBe(true);
    });

    it('records nothing when some txs could not be collected', async () => {
      const { proposal, blockHandler, txProvider, tracker } = await setupGenesisProposal(Fr.random(), [
        TxHash.random(),
      ]);
      txProvider.getTxsForBlockProposal.mockResolvedValue({ txs: [], missingTxs: proposal.txHashes });

      await blockHandler.handleBlockProposal(proposal, {} as any, false);

      expect(tracker.hasCollectedTxs(SlotNumber(1), proposal.txHashes)).toBe(false);
    });
  });

  describe('block proposals and the live Inbox', () => {
    // A checkpoint has to finish at a live bucket boundary, but its blocks may consume an arbitrary prefix and end
    // anywhere in the message log, so the per-block path never asks L1 about the position a block ends at.
    it('does not read the Inbox contract while validating a block proposal', async () => {
      const { proposal, blockHandler } = await setupGenesisProposal(Fr.random(), [TxHash.random()]);

      const result = await blockHandler.handleBlockProposal(proposal, {} as any, false);

      expect(result).toEqual({ isValid: true, blockNumber: BlockNumber(INITIAL_L2_BLOCK_NUM) });
      expect(inbox.reads).toEqual([]);
    });
  });

  describe('block re-execution verdict as checkpoint-attester evidence', () => {
    const prefixHash = new Fr(0xabc);
    const signedRef = new InboxMessagePrefixRef(prefixHash);

    async function rejectBlockThenValidateCommittingCheckpoint(moveLocalPrefix: boolean, thrownError?: Error) {
      const blockHeader = makeBlockHeader(1, { slotNumber: SlotNumber(1) });
      blockHeader.state.l1ToL2MessageTree.nextAvailableLeafIndex = TreeLeafIndex(2);
      const blockArchive = Fr.random();
      const blockProposal = ValidatedBlockProposal(
        await makeBlockProposal({ blockHeader, archiveRoot: blockArchive, txHashes: [], inboxPrefixRef: signedRef }),
      );
      blockSource.getGenesisValues.mockResolvedValue({
        genesisArchiveRoot: blockProposal.blockHeader.lastArchive.root,
      });
      // The checkpoint's last block is not local, so validation reaches the bound-to-rejected-block evidence path.
      blockSource.getBlockData.mockResolvedValue(undefined);
      dateProvider.setTime(1_000_000);
      checkpointFeeSource.getCheckpointOpeningGasFees.mockResolvedValue(blockHeader.globalVariables.gasFees);

      const consumedLeaves = [new Fr(1000), new Fr(1001)];
      const mockLocalView = (hashAtTwo: Fr | undefined) => {
        l1ToL2MessageSource.getMessagePosition.mockImplementation(count =>
          Promise.resolve(
            count === 0n ? position(0n, Fr.ZERO) : count === 2n && hashAtTwo ? position(2n, hashAtTwo) : undefined,
          ),
        );
        l1ToL2MessageSource.getL1ToL2MessageRange.mockImplementation((start, end) =>
          hashAtTwo && start === 0n && end === 2n
            ? Promise.resolve({ messages: consumedLeaves, start: position(0n, Fr.ZERO), end: position(2n, hashAtTwo) })
            : Promise.reject(new Error(`Inbox message range [${start}, ${end}) is not fully synced`)),
        );
      };
      mockLocalView(prefixHash);

      const txProvider = mock<ITxProvider>();
      txProvider.getTxsForBlockProposal.mockResolvedValue({ txs: [], missingTxs: [] });

      // The checkpoint signs exactly this block's header sequence and its archive, so it commits to the rejected block.
      const checkpointHeader = makeCheckpointHeader(0, { slotNumber: SlotNumber(1) });
      checkpointHeader.blockHeadersHash = await computeBlockHeadersHash([blockHeader]);
      const checkpoint = await makeProposal({ checkpointHeader, archiveRoot: blockArchive });

      const handler = new ProposalHandler(
        checkpointsBuilder,
        mock<WorldStateSynchronizer>(),
        blockSource,
        l1ToL2MessageSource,
        inbox,
        txProvider,
        epochCache,
        consensusTimetable,
        config,
        mock<BlobClientInterface>(),
        new CheckpointReexecutionTracker(),
        checkpointFeeSource,
        metrics,
        dateProvider,
      );

      const p2p = mock<P2P>();
      let checkpointHandler:
        | ((proposal: ValidatedCheckpointProposalCore, sender: PeerId) => Promise<unknown>)
        | undefined;
      p2p.registerAllNodesCheckpointProposalHandler.mockImplementation(h => {
        checkpointHandler = h;
      });
      p2p.getProposalsForSlot.mockResolvedValue({ blockProposals: [blockProposal], checkpointProposals: [] });
      handler.register(p2p, true);

      jest.spyOn(handler, 'reexecuteTransactions').mockImplementation(() => {
        // A reorg lands during re-execution only in the local-view case: the prefix at the signed count moves.
        if (moveLocalPrefix) {
          mockLocalView(new Fr(0xdead));
        }
        throw thrownError ?? new ReExStateMismatchError(blockArchive, Fr.random(), false, true);
      });
      const blockResult = await handler.handleBlockProposal(blockProposal, mock<PeerId>(), true);

      await checkpointHandler!(checkpoint, mock<PeerId>());
      return { blockResult, checkpoint, handler };
    }

    it('does not slash the committing checkpoint attesters when the block mismatch was a local-view disagreement', async () => {
      const { blockResult, handler } = await rejectBlockThenValidateCommittingCheckpoint(true);

      expect(blockResult).toMatchObject({ isValid: false, reason: 'inbox_prefix_mismatch' });
      expect(handler.hasInvalidProposals(SlotNumber(1))).toBe(false);
      expect(handler.getInvalidCheckpointProposalHashes(SlotNumber(1))).toEqual([]);
    });

    it('slashes the committing checkpoint attesters when the block claims a wrong archive for its header', async () => {
      const { blockResult, checkpoint, handler } = await rejectBlockThenValidateCommittingCheckpoint(false);

      expect(blockResult).toMatchObject({ isValid: false, reason: 'state_mismatch' });
      expect(handler.getInvalidCheckpointProposalHashes(SlotNumber(1))).toEqual([checkpoint.getPayloadHash()]);
    });

    it.each([
      ['header only', false],
      ['header and archive', true],
    ])(
      'does not slash the committing checkpoint attesters when the re-executed %s mismatched',
      async (_name, archiveMismatch) => {
        // Re-execution runs the block proposal's own tx list, which the checkpoint does not sign: the same header may
        // be valid for the txs the honest attesters received, so a header mismatch is not evidence against them.
        const { blockResult, handler } = await rejectBlockThenValidateCommittingCheckpoint(
          false,
          new ReExStateMismatchError(Fr.random(), Fr.random(), true, archiveMismatch),
        );

        expect(blockResult).toMatchObject({ isValid: false, reason: 'state_mismatch' });
        expect(handler.getInvalidCheckpointProposalHashes(SlotNumber(1))).toEqual([]);
      },
    );

    it('does not slash the committing checkpoint attesters when the block was rejected for failed txs', async () => {
      // failed_txs is a tx-body defect outside the signed header and the checkpoint's signed payload, so a node that
      // rejects a block for it must not slash a committing checkpoint's attesters.
      const { blockResult, handler } = await rejectBlockThenValidateCommittingCheckpoint(
        false,
        new ReExFailedTxsError(1),
      );

      expect(blockResult).toMatchObject({ isValid: false, reason: 'failed_txs' });
      expect(handler.getInvalidCheckpointProposalHashes(SlotNumber(1))).toEqual([]);
    });
  });

  describe('handleBlockProposal duplicate txs', () => {
    it('rejects a proposal that lists the same tx hash twice, without attempting collection', async () => {
      const txHash = TxHash.random();
      const { proposal, blockHandler, txProvider } = await setupGenesisProposal(Fr.random(), [
        txHash,
        TxHash.random(),
        txHash,
      ]);

      const result = await blockHandler.handleBlockProposal(proposal, {} as any, false);

      expect(result).toEqual({ isValid: false, reason: 'duplicate_txs' });
      // Collection reconciles a deduplicated hash set against the full list, so it must not be reached.
      expect(txProvider.getTxsForBlockProposal).not.toHaveBeenCalled();
    });

    it('accepts a proposal whose tx hashes are all distinct', async () => {
      const { proposal, blockHandler } = await setupGenesisProposal(Fr.random(), [TxHash.random(), TxHash.random()]);

      const result = await blockHandler.handleBlockProposal(proposal, {} as any, false);

      expect(result).toEqual({ isValid: true, blockNumber: BlockNumber(INITIAL_L2_BLOCK_NUM) });
    });
  });

  describe('handleBlockProposal tx collection', () => {
    it('classifies txs that fail integrity validation as an invalid proposal', async () => {
      const { proposal, blockHandler, txProvider } = await setupGenesisProposal(Fr.random());
      txProvider.getTxsForBlockProposal.mockRejectedValue(
        new InvalidBlockProposalTxsError([{ txHash: proposal.txHashes[0], reasons: [TX_ERROR_INVALID_PROOF] }]),
      );

      const result = await blockHandler.handleBlockProposal(proposal, {} as any, false);
      expect(result).toEqual({
        isValid: false,
        blockNumber: BlockNumber(INITIAL_L2_BLOCK_NUM),
        reason: 'invalid_embedded_txs',
      });
    });

    // The error is thrown in p2p and caught here, so recognizing it must not depend on `instanceof`
    // resolving to the same class object.
    it('classifies the error by name when it comes from another package instance', async () => {
      const { proposal, blockHandler, txProvider } = await setupGenesisProposal(Fr.random());
      const error = new Error('Validator Error: Invalid txs in block proposal');
      error.name = 'InvalidBlockProposalTxsError';
      Object.assign(error, { invalidTxs: [{ txHash: proposal.txHashes[0], reasons: [TX_ERROR_INVALID_PROOF] }] });
      txProvider.getTxsForBlockProposal.mockRejectedValue(error);

      const result = await blockHandler.handleBlockProposal(proposal, {} as any, false);
      expect(result).toEqual({
        isValid: false,
        blockNumber: BlockNumber(INITIAL_L2_BLOCK_NUM),
        reason: 'invalid_embedded_txs',
      });
    });

    // Only proposer misbehavior gets a typed (and slashable) failure reason; a local collection failure
    // must keep propagating so it is not mistaken for an invalid proposal.
    it('propagates other tx collection errors', async () => {
      const { proposal, blockHandler, txProvider } = await setupGenesisProposal(Fr.random());
      txProvider.getTxsForBlockProposal.mockRejectedValue(new Error('Tx pool unavailable'));

      await expect(blockHandler.handleBlockProposal(proposal, {} as any, false)).rejects.toThrow('Tx pool unavailable');
    });
  });

  // Regression for A-1218: during a reorg the archiver can still hold a stale block at the proposal's
  // number (a different archive, about to be pruned) while the proposal carries the rebuilt replacement.
  // The block-number guard used to key on number only and permanently drop the rebuilt proposal, so the
  // node never re-acquired the block and missed the later checkpoint attestation. The guard must reject
  // only genuine duplicates (same archive) and otherwise wait for the local prune.
  describe('handleBlockProposal block-number guard (reorg-aware)', () => {
    /** Block-data stub at the target number with the given archive root. */
    const blockAt = (archiveRoot: Fr) =>
      ({ archive: new AppendOnlyTreeSnapshot(archiveRoot, TreeLeafIndex(1)) }) as BlockData;

    it('rejects a genuine duplicate (existing block has the same archive)', async () => {
      const archive = Fr.random();
      const { proposal, blockHandler } = await setupGenesisProposal(archive);
      blockSource.getBlockData.mockResolvedValue(blockAt(archive));

      const result = await blockHandler.handleBlockProposal(proposal, {} as any, false);
      expect(result).toEqual({
        isValid: false,
        blockNumber: BlockNumber(INITIAL_L2_BLOCK_NUM),
        reason: 'block_number_already_exists',
      });
    });

    it('processes a rebuilt proposal once the stale fork at this number is pruned', async () => {
      const { proposal, blockHandler } = await setupGenesisProposal(Fr.random());
      // Well before the slot-1 attestation deadline (40s), so the prune wait has budget to retry.
      dateProvider.setTime(5_000);
      // Stale block (different archive) on the first read, then pruned (undefined) on the retry.
      blockSource.getBlockData.mockResolvedValueOnce(blockAt(Fr.random())).mockResolvedValue(undefined);

      const result = await blockHandler.handleBlockProposal(proposal, {} as any, false);
      expect(result).toEqual({ isValid: true, blockNumber: BlockNumber(INITIAL_L2_BLOCK_NUM) });
      expect(blockSource.syncImmediate).toHaveBeenCalled();
    });

    it('falls back to block_number_already_exists when the stale fork is not pruned before the deadline', async () => {
      const { proposal, blockHandler } = await setupGenesisProposal(Fr.random());
      // A different block keeps occupying this number and never gets pruned.
      blockSource.getBlockData.mockResolvedValue(blockAt(Fr.random()));
      // attestation_deadline(slot=1) = 40s; hold wall-clock past it so the wait fails fast.
      dateProvider.setTime(41_000);

      const result = await blockHandler.handleBlockProposal(proposal, {} as any, false);
      expect(result).toEqual({
        isValid: false,
        blockNumber: BlockNumber(INITIAL_L2_BLOCK_NUM),
        reason: 'block_number_already_exists',
      });
    });
  });

  // A block after the first of its checkpoint repeats the checkpoint's global variables, so a proposal whose globals
  // differ from its parent's in the same checkpoint is invalid content, however the rest of it checks out.
  describe('handleBlockProposal non-first block global variables', () => {
    const parentArchive = Fr.random();
    const parentHeader = makeBlockHeader(0, { slotNumber: SlotNumber(1), blockNumber: BlockNumber(1) });
    const parent = {
      header: parentHeader,
      archive: new AppendOnlyTreeSnapshot(parentArchive, TreeLeafIndex(1)),
      checkpointNumber: CheckpointNumber(1),
      indexWithinCheckpoint: 0,
    } as unknown as BlockData;
    // Another header's globals, every field of which differs from the parent's.
    const otherGlobals = makeBlockHeader(0x55).globalVariables;

    /** Block 2 at index 1 of checkpoint 1, building on `parent`, with the given global-variable overrides. */
    async function setupNonFirstBlockProposal(overrides: Partial<FieldsOf<GlobalVariables>> = {}) {
      const blockHeader = makeBlockHeader(0, {
        slotNumber: SlotNumber(1),
        blockNumber: BlockNumber(2),
        ...overrides,
        lastArchive: new AppendOnlyTreeSnapshot(parentArchive, TreeLeafIndex(1)),
      });
      const proposal = ValidatedBlockProposal(
        await makeBlockProposal({
          blockHeader,
          indexWithinCheckpoint: IndexWithinCheckpoint(1),
          archiveRoot: Fr.random(),
          txHashes: [],
          inboxPrefixRef: InboxMessagePrefixRef.empty(),
        }),
      );
      blockSource.getGenesisValues.mockResolvedValue({ genesisArchiveRoot: Fr.random() } as any);
      // Keyed on the archive rather than served once: a slashable verdict looks the parent up by archive again to
      // confirm it was not pruned during validation.
      blockSource.getBlockData.mockImplementation(query =>
        Promise.resolve('archive' in query && query.archive.equals(parentArchive) ? parent : undefined),
      );

      const txProvider = mock<ITxProvider>();
      txProvider.getTxsForBlockProposal.mockResolvedValue({ txs: [], missingTxs: [] } as any);
      const blockHandler = new ProposalHandler(
        checkpointsBuilder,
        mock<WorldStateSynchronizer>(),
        blockSource,
        l1ToL2MessageSource,
        inbox,
        txProvider,
        epochCache,
        consensusTimetable,
        config,
        mock<BlobClientInterface>(),
        new CheckpointReexecutionTracker(),
        checkpointFeeSource,
        metrics,
        dateProvider,
      );
      const reexecuteSpy = jest.spyOn(blockHandler, 'reexecuteTransactions').mockResolvedValue({} as any);
      return { proposal, blockHandler, reexecuteSpy };
    }

    it('rejects a later slot than the parent in the same checkpoint as an invalid proposal', async () => {
      const { proposal, blockHandler, reexecuteSpy } = await setupNonFirstBlockProposal({ slotNumber: SlotNumber(2) });

      const result = await blockHandler.handleBlockProposal(proposal, {} as any, true);

      expect(result).toEqual({ isValid: false, blockNumber: BlockNumber(2), reason: 'invalid_proposal' });
      expect(reexecuteSpy).not.toHaveBeenCalled();
    });

    // The slot check that rejected the proposal was chosen by its index, which the checkpoint does not commit to: the
    // same header is a valid first block of the next checkpoint at index 0. A proposer that re-signs a valid header
    // under the wrong index must not turn that rejection into evidence against a valid checkpoint's attesters.
    it('does not slash the attesters of a checkpoint committing to a header rejected only for its index', async () => {
      const { proposal, blockHandler } = await setupNonFirstBlockProposal({ slotNumber: SlotNumber(2) });
      const sameHeaderAtIndexZero = ValidatedBlockProposal(
        await makeBlockProposal({
          blockHeader: proposal.blockHeader,
          indexWithinCheckpoint: IndexWithinCheckpoint(0),
          archiveRoot: proposal.archive,
          txHashes: [],
          inboxPrefixRef: InboxMessagePrefixRef.empty(),
        }),
      );
      const checkpointHeader = makeCheckpointHeader(0, { slotNumber: SlotNumber(2) });
      checkpointHeader.blockHeadersHash = await computeBlockHeadersHash([proposal.blockHeader]);
      const checkpoint = await makeProposal({ checkpointHeader, archiveRoot: proposal.archive });

      const p2p = mock<P2P>();
      let checkpointHandler:
        | ((proposal: ValidatedCheckpointProposalCore, sender: PeerId) => Promise<unknown>)
        | undefined;
      p2p.registerAllNodesCheckpointProposalHandler.mockImplementation(h => {
        checkpointHandler = h;
      });
      p2p.getProposalsForSlot.mockResolvedValue({
        blockProposals: [proposal, sameHeaderAtIndexZero],
        checkpointProposals: [],
      });
      blockHandler.register(p2p, true);

      const blockResult = await blockHandler.handleBlockProposal(proposal, mock<PeerId>(), true);
      expect(blockResult).toMatchObject({ isValid: false, reason: 'invalid_proposal' });

      // The checkpoint's last block is not local, so validation reaches the bound-to-rejected-block evidence path.
      dateProvider.setTime(1_000_000);
      await checkpointHandler!(checkpoint, mock<PeerId>());

      expect(blockHandler.getInvalidCheckpointProposalHashes(SlotNumber(2))).toEqual([]);
    });

    it.each(['chainId', 'version', 'timestamp', 'coinbase', 'feeRecipient', 'gasFees'] as const)(
      'rejects a mismatched %s as a global variables mismatch',
      async field => {
        const { proposal, blockHandler, reexecuteSpy } = await setupNonFirstBlockProposal({
          [field]: otherGlobals[field],
        });

        const result = await blockHandler.handleBlockProposal(proposal, {} as any, true);

        expect(result).toEqual({ isValid: false, blockNumber: BlockNumber(2), reason: 'global_variables_mismatch' });
        expect(SLASHABLE_BLOCK_PROPOSAL_VALIDATION_RESULT.global_variables_mismatch).toBe(true);
        expect(reexecuteSpy).not.toHaveBeenCalled();
      },
    );

    it('re-executes a block whose global variables all match its parent', async () => {
      const { proposal, blockHandler, reexecuteSpy } = await setupNonFirstBlockProposal();

      const result = await blockHandler.handleBlockProposal(proposal, {} as any, true);

      expect(result).toMatchObject({ isValid: true, blockNumber: BlockNumber(2) });
      expect(reexecuteSpy).toHaveBeenCalledWith(
        proposal,
        BlockNumber(2),
        CheckpointNumber(1),
        [],
        [],
        expect.anything(),
        expect.anything(),
      );
    });
  });

  // The first block of a checkpoint carries the checkpoint's gas fees, which L1 checks against its own price when the
  // checkpoint is published. A node must not take the fees from the proposal: it compares them with the price it
  // reads from L1 for the same slot and parent before re-executing or storing the block.
  describe('handleBlockProposal first block gas fees', () => {
    // attestation_deadline(slot=1) = 40s.
    const BEFORE_DEADLINE_MS = 38_000;
    const PAST_DEADLINE_MS = 41_000;
    const l1Fees = new GasFees(0, 1_000_000_000);

    beforeEach(() => {
      checkpointFeeSource.getCheckpointOpeningGasFees.mockResolvedValue(l1Fees);
    });

    /** A first block with no txs at slot 1 on the genesis block, carrying `gasFees`, whose re-execution succeeds. */
    async function setupFirstBlockProposal(gasFees: GasFees, nowMs = PAST_DEADLINE_MS) {
      const proposal = ValidatedBlockProposal(
        await makeBlockProposal({
          blockHeader: makeBlockHeader(1, { slotNumber: SlotNumber(1), gasFees }),
          archiveRoot: Fr.random(),
          txHashes: [],
          inboxPrefixRef: InboxMessagePrefixRef.empty(),
        }),
      );
      blockSource.getGenesisValues.mockResolvedValue({
        genesisArchiveRoot: proposal.blockHeader.lastArchive.root,
      } as any);
      blockSource.getBlockData.mockResolvedValue(undefined);
      dateProvider.setTime(nowMs);

      const txProvider = mock<ITxProvider>();
      txProvider.getTxsForBlockProposal.mockResolvedValue({ txs: [], missingTxs: [] } as any);
      const blockHandler = new ProposalHandler(
        checkpointsBuilder,
        mock<WorldStateSynchronizer>(),
        blockSource,
        l1ToL2MessageSource,
        inbox,
        txProvider,
        epochCache,
        consensusTimetable,
        config,
        mock<BlobClientInterface>(),
        new CheckpointReexecutionTracker(),
        checkpointFeeSource,
        metrics,
        dateProvider,
      );
      // A block with no txs re-executes to the proposed header whatever fees it was built with.
      const builtBlock = { number: BlockNumber(INITIAL_L2_BLOCK_NUM) } as unknown as L2Block;
      jest.spyOn(blockHandler, 'reexecuteTransactions').mockResolvedValue({ block: builtBlock } as any);
      return { proposal, blockHandler, builtBlock };
    }

    const rejection = (reason: string) => ({
      isValid: false,
      blockNumber: BlockNumber(INITIAL_L2_BLOCK_NUM),
      reason,
    });

    it('rejects a first block whose L2 gas fee differs from the L1 price, without storing it', async () => {
      const { proposal, blockHandler } = await setupFirstBlockProposal(new GasFees(0, 2_000_000_000));

      const result = await blockHandler.handleBlockProposal(proposal, {} as any, true);

      expect(result).toEqual(rejection('gas_fees_mismatch'));
      expect(SLASHABLE_BLOCK_PROPOSAL_VALIDATION_RESULT['gas_fees_mismatch']).toBe(false);
      expect(blockSource.addBlock).not.toHaveBeenCalled();
    });

    it('rejects a first block carrying a non-zero DA gas fee', async () => {
      const { proposal, blockHandler } = await setupFirstBlockProposal(new GasFees(1, l1Fees.feePerL2Gas));

      const result = await blockHandler.handleBlockProposal(proposal, {} as any, true);

      expect(result).toEqual(rejection('gas_fees_mismatch'));
      expect(blockSource.addBlock).not.toHaveBeenCalled();
    });

    it('accepts and stores a first block whose gas fees match the L1 price', async () => {
      const { proposal, blockHandler, builtBlock } = await setupFirstBlockProposal(l1Fees);

      const result = await blockHandler.handleBlockProposal(proposal, {} as any, true);

      expect(result).toMatchObject({ isValid: true, blockNumber: BlockNumber(INITIAL_L2_BLOCK_NUM) });
      expect(blockSource.addBlock).toHaveBeenCalledWith(builtBlock, proposal.inboxPrefixRef);
    });

    it('rejects without punishing when the L1 price cannot be determined', async () => {
      checkpointFeeSource.getCheckpointOpeningGasFees.mockResolvedValue(undefined);
      const { proposal, blockHandler } = await setupFirstBlockProposal(l1Fees);

      const result = await blockHandler.handleBlockProposal(proposal, {} as any, true);

      expect(result).toEqual(rejection('gas_fees_unavailable'));
      expect(SLASHABLE_BLOCK_PROPOSAL_VALIDATION_RESULT['gas_fees_unavailable']).toBe(false);
      expect(blockSource.addBlock).not.toHaveBeenCalled();
    });

    it('rejects without punishing when the L1 read fails', async () => {
      checkpointFeeSource.getCheckpointOpeningGasFees.mockRejectedValue(new Error('L1 is down'));
      const { proposal, blockHandler } = await setupFirstBlockProposal(l1Fees);

      const result = await blockHandler.handleBlockProposal(proposal, {} as any, true);

      expect(result).toEqual(rejection('gas_fees_unavailable'));
      expect(blockSource.addBlock).not.toHaveBeenCalled();
    });

    it('rejects without punishing when the forced archiver sync fails while waiting for the price', async () => {
      checkpointFeeSource.getCheckpointOpeningGasFees.mockResolvedValue(undefined);
      blockSource.syncImmediate.mockRejectedValue(new Error('L1 RPC unavailable'));
      const { proposal, blockHandler } = await setupFirstBlockProposal(l1Fees, BEFORE_DEADLINE_MS);

      const result = await blockHandler.handleBlockProposal(proposal, {} as any, true);

      expect(result).toEqual(rejection('gas_fees_unavailable'));
      expect(blockSource.addBlock).not.toHaveBeenCalled();
    });

    it('accepts once a later archiver sync lets the node price the checkpoint', async () => {
      checkpointFeeSource.getCheckpointOpeningGasFees.mockResolvedValueOnce(undefined);
      const { proposal, blockHandler, builtBlock } = await setupFirstBlockProposal(l1Fees, BEFORE_DEADLINE_MS);

      const result = await blockHandler.handleBlockProposal(proposal, {} as any, true);

      expect(result).toMatchObject({ isValid: true, blockNumber: BlockNumber(INITIAL_L2_BLOCK_NUM) });
      expect(blockSource.addBlock).toHaveBeenCalledWith(builtBlock, proposal.inboxPrefixRef);
    });
  });

  describe('handleBlockProposal arrival window', () => {
    // Whether a proposal arrived in time is decided once, at p2p ingress. Re-deciding it here would make
    // the verdict depend on how long this node took to get around to processing the proposal, turning
    // local latency into a slashable invalid-proposal verdict against an honest proposer.
    it('processes a proposal whose receive window closed while it waited to be processed', async () => {
      const signer = Secp256k1Signer.random();
      const proposal = ValidatedBlockProposal(
        await makeBlockProposal({
          blockHeader: makeBlockHeader(1, { slotNumber: SlotNumber(1) }),
          archiveRoot: Fr.random(),
          inboxPrefixRef: InboxMessagePrefixRef.empty(),
          signer,
        }),
      );

      // Parent archive == genesis archive → genesis path → blockNumber = INITIAL_L2_BLOCK_NUM.
      blockSource.getGenesisValues.mockResolvedValue({
        genesisArchiveRoot: proposal.blockHeader.lastArchive.root,
      } as any);
      epochCache.lookupProposer.mockResolvedValue(makeProposerLookup(signer.address));
      // Slot 1's proposal receive window is [-4s, 17s]; 30s is well past its close.
      epochCache.getEpochAndSlotNow.mockReturnValue({
        epoch: EpochNumber(0),
        slot: SlotNumber(1),
        ts: 30n,
        nowMs: 30_000n,
      });

      const txProvider = mock<ITxProvider>();
      txProvider.getTxsForBlockProposal.mockResolvedValue({ txs: [], missingTxs: [] } as any);

      const blockHandler = new ProposalHandler(
        checkpointsBuilder,
        mock<WorldStateSynchronizer>(),
        blockSource,
        l1ToL2MessageSource,
        inbox,
        txProvider,
        epochCache,
        consensusTimetable,
        config,
        mock<BlobClientInterface>(),
        new CheckpointReexecutionTracker(),
        checkpointFeeSource,
        metrics,
        dateProvider,
      );

      const result = await blockHandler.handleBlockProposal(proposal, {} as any, false);
      expect(result).toEqual({ isValid: true, blockNumber: BlockNumber(INITIAL_L2_BLOCK_NUM) });
    });
  });

  // Streaming Inbox: a block proposal's L1-to-L2 bundle is read by count from the local message log and authenticated
  // by the signed prefix hash at the block header's leaf count.
  describe('handleBlockProposal streaming inbox checks', () => {
    const consumedLeaves = [new Fr(1000), new Fr(1001)];
    const prefixHash = new Fr(0xabc);
    const signedRef = new InboxMessagePrefixRef(prefixHash);

    /** Mocks a local view holding two messages whose prefix hashes to `hashAtTwo` (or nothing past genesis). */
    function mockLocalView(hashAtTwo: Fr | undefined) {
      l1ToL2MessageSource.getMessagePosition.mockImplementation(count =>
        Promise.resolve(
          count === 0n ? position(0n, Fr.ZERO) : count === 2n && hashAtTwo ? position(2n, hashAtTwo) : undefined,
        ),
      );
      l1ToL2MessageSource.getL1ToL2MessageRange.mockImplementation((start, end) =>
        hashAtTwo && start === 0n && end === 2n
          ? Promise.resolve({ messages: consumedLeaves, start: position(0n, Fr.ZERO), end: position(2n, hashAtTwo) })
          : Promise.reject(new Error(`Inbox message range [${start}, ${end}) is not fully synced`)),
      );
    }

    /** Genesis-parent block proposal at slot 1 consuming two messages, with the handler wired to reach the checks. */
    async function setupStreamingProposal(
      inboxPrefixRef: InboxMessagePrefixRef,
      options: { nowMs?: number; observers?: BlockProposalObservers; log?: Logger } = {},
    ) {
      const blockHeader = makeBlockHeader(1, { slotNumber: SlotNumber(1) });
      blockHeader.state.l1ToL2MessageTree.nextAvailableLeafIndex = TreeLeafIndex(2);
      const proposal = ValidatedBlockProposal(
        await makeBlockProposal({ blockHeader, archiveRoot: Fr.random(), txHashes: [], inboxPrefixRef }),
      );
      checkpointFeeSource.getCheckpointOpeningGasFees.mockResolvedValue(blockHeader.globalVariables.gasFees);
      blockSource.getGenesisValues.mockResolvedValue({
        genesisArchiveRoot: proposal.blockHeader.lastArchive.root,
      } as any);
      blockSource.getBlockData.mockResolvedValue(undefined);

      const txProvider = mock<ITxProvider>();
      txProvider.getTxsForBlockProposal.mockResolvedValue({ txs: [], missingTxs: [] } as any);

      dateProvider.setTime(options.nowMs ?? 1_000_000);

      const blockHandler = new ProposalHandler(
        checkpointsBuilder,
        mock<WorldStateSynchronizer>(),
        blockSource,
        l1ToL2MessageSource,
        inbox,
        txProvider,
        epochCache,
        consensusTimetable,
        config,
        mock<BlobClientInterface>(),
        new CheckpointReexecutionTracker(),
        checkpointFeeSource,
        metrics,
        dateProvider,
        undefined,
        options.log,
        options.observers,
      );
      return { proposal, blockHandler, txProvider };
    }

    /** Collects every first-metadata-check observation a handler reports. */
    const collectFirstChecks = () => {
      const seen: { slot: SlotNumber; blockHash: string; proposer: string; accepted: boolean; reason?: string }[] = [];
      const observers: BlockProposalObservers = {
        onFirstInboxMetadataCheck: event =>
          seen.push({
            slot: event.slot,
            blockHash: event.blockHash.toString(),
            proposer: event.proposer.toString(),
            accepted: event.accepted,
            reason: event.reason,
          }),
      };
      return { seen, observers };
    };

    const rejection = (reason: string) => ({ isValid: false, blockNumber: BlockNumber(INITIAL_L2_BLOCK_NUM), reason });

    // The metadata checks are point lookups against the local Inbox view, so they run before tx collection: a
    // proposer signing a bogus prefix reference must not be able to make validators spend their window fetching
    // txs over P2P for a proposal a map lookup rejects.
    it('rejects without collecting txs when the local view has not synced the signed count', async () => {
      const { proposal, blockHandler, txProvider } = await setupStreamingProposal(signedRef);
      mockLocalView(undefined);
      const reexecuteSpy = jest.spyOn(blockHandler, 'reexecuteTransactions');

      const result = await blockHandler.handleBlockProposal(proposal, {} as any, true);

      expect(result).toEqual(rejection('inbox_prefix_unavailable'));
      expect(txProvider.getTxsForBlockProposal).not.toHaveBeenCalled();
      expect(reexecuteSpy).not.toHaveBeenCalled();
    });

    it('rejects without collecting txs when the local prefix hash disagrees with the reference', async () => {
      const { proposal, blockHandler, txProvider } = await setupStreamingProposal(signedRef);
      mockLocalView(new Fr(0xdead));
      const reexecuteSpy = jest.spyOn(blockHandler, 'reexecuteTransactions');

      const result = await blockHandler.handleBlockProposal(proposal, {} as any, true);

      expect(result).toEqual(rejection('inbox_prefix_mismatch'));
      expect(txProvider.getTxsForBlockProposal).not.toHaveBeenCalled();
      expect(reexecuteSpy).not.toHaveBeenCalled();
    });

    // The first Inbox metadata comparison is the only place a local-view mismatch is visible as such: the helper
    // retries until its deadline, so by the time a decision exists a mismatch that recovered and one that persisted
    // look identical. A multi-node reorg test asserts on this, so it has to report the proposal it was about.
    it('slashable set: deterministic streaming rejects are slashable, local-view ones are not, every reason classified', () => {
      // Deterministic streaming-Inbox violations are computed from the block's own content, so a reject
      // is the proposer's fault and must be slashable.
      for (const reason of [
        'consumption_moves_backwards',
        'bundle_over_block_cap',
        'checkpoint_over_msg_cap',
      ] as const) {
        expect(SLASHABLE_BLOCK_PROPOSAL_VALIDATION_RESULT[reason]).toBe(true);
      }
      // Local-view reasons (a trailing archiver or an unfollowed reorg) must never slash an honest proposer.
      for (const reason of ['inbox_prefix_unavailable', 'inbox_prefix_mismatch'] as const) {
        expect(SLASHABLE_BLOCK_PROPOSAL_VALIDATION_RESULT[reason]).toBe(false);
      }
      // The Record type is the compile-time guarantee that a new reason must be classified; this rejects an
      // accidental undefined slipping through at runtime.
      for (const slashable of Object.values(SLASHABLE_BLOCK_PROPOSAL_VALIDATION_RESULT)) {
        expect(typeof slashable).toBe('boolean');
      }
    });

    describe('first metadata check observation', () => {
      it('reports a persistent mismatch on the exact proposal, and still rejects it non-punitively', async () => {
        const { seen, observers } = collectFirstChecks();
        const { proposal, blockHandler } = await setupStreamingProposal(signedRef, { observers });
        mockLocalView(new Fr(0xdead));

        const result = await blockHandler.handleBlockProposal(proposal, {} as any, true);

        expect(seen).toEqual([
          {
            slot: proposal.slotNumber,
            blockHash: (await proposal.blockHeader.hash()).toString(),
            proposer: proposal.getSender()!.toString(),
            accepted: false,
            reason: 'inbox_prefix_mismatch',
          },
        ]);
        expect(result).toEqual(rejection('inbox_prefix_mismatch'));
        expect(SLASHABLE_BLOCK_PROPOSAL_VALIDATION_RESULT['inbox_prefix_mismatch']).toBe(false);
      });

      // The same observation has to fire when the local view was merely behind and the retry recovered: otherwise a
      // test could not tell "the mismatch happened and was survived" from "no mismatch ever happened".
      it('reports a transient mismatch that the local-sync retry recovers from, and accepts the proposal', async () => {
        const { seen, observers } = collectFirstChecks();
        // Two seconds of wait budget left: enough for the forced sync to land before the attestation deadline.
        const { proposal, blockHandler } = await setupStreamingProposal(signedRef, { observers, nowMs: 38_000 });
        mockLocalView(new Fr(0xdead));
        blockSource.syncImmediate.mockImplementation(() => {
          mockLocalView(prefixHash);
          return Promise.resolve();
        });
        jest.spyOn(blockHandler, 'reexecuteTransactions').mockResolvedValue({ block: undefined } as any);

        const result = await blockHandler.handleBlockProposal(proposal, {} as any, true);

        expect(seen).toEqual([
          expect.objectContaining({ accepted: false, reason: 'inbox_prefix_mismatch', slot: proposal.slotNumber }),
        ]);
        expect(result.isValid).toBe(true);
      });

      it('reports an accepted first check with no reason', async () => {
        const { seen, observers } = collectFirstChecks();
        const { proposal, blockHandler } = await setupStreamingProposal(signedRef, { observers });
        mockLocalView(prefixHash);
        jest.spyOn(blockHandler, 'reexecuteTransactions').mockResolvedValue({
          block: { number: BlockNumber(INITIAL_L2_BLOCK_NUM) } as unknown as L2Block,
        } as any);

        await blockHandler.handleBlockProposal(proposal, {} as any, true);

        expect(seen).toEqual([expect.objectContaining({ accepted: true, reason: undefined })]);
      });

      it('behaves identically with no observers injected', async () => {
        const withObservers = collectFirstChecks();
        const observed = await setupStreamingProposal(signedRef, { observers: withObservers.observers });
        mockLocalView(new Fr(0xdead));
        const observedResult = await observed.blockHandler.handleBlockProposal(observed.proposal, {} as any, true);

        const plain = await setupStreamingProposal(signedRef);
        mockLocalView(new Fr(0xdead));
        const plainResult = await plain.blockHandler.handleBlockProposal(plain.proposal, {} as any, true);

        expect(plainResult).toEqual(observedResult);
      });
    });

    // The completed decision is what a test waits on for the terminal verdict, so it has to carry the production
    // slashability classification rather than a second table maintained alongside it.
    describe('block proposal decision observation', () => {
      /** Runs `handleBlockProposal` and reports the decision the handler would hand to an observer. */
      const decisionFor = async (result: Parameters<ProposalHandler['notifyBlockProposalDecision']>[1]) => {
        const seen: { accepted: boolean; reason?: string; slashable: boolean; slot: SlotNumber; blockHash: string }[] =
          [];
        const { proposal, blockHandler } = await setupStreamingProposal(signedRef, {
          observers: {
            onBlockProposalDecision: event =>
              seen.push({
                accepted: event.accepted,
                reason: event.reason,
                slashable: event.slashable,
                slot: event.slot,
                blockHash: event.blockHash.toString(),
              }),
          },
        });
        await blockHandler.notifyBlockProposalDecision(proposal, result);
        return { seen, proposal };
      };

      it('classifies an Inbox prefix mismatch as a non-slashable rejection', async () => {
        const { seen, proposal } = await decisionFor({
          isValid: false,
          reason: 'inbox_prefix_mismatch',
          blockNumber: BlockNumber(INITIAL_L2_BLOCK_NUM),
        });

        expect(seen).toEqual([
          {
            accepted: false,
            reason: 'inbox_prefix_mismatch',
            slashable: false,
            slot: proposal.slotNumber,
            blockHash: (await proposal.blockHeader.hash()).toString(),
          },
        ]);
      });

      it('classifies a state mismatch as a slashable rejection', async () => {
        const { seen } = await decisionFor({
          isValid: false,
          reason: 'state_mismatch',
          blockNumber: BlockNumber(INITIAL_L2_BLOCK_NUM),
        });

        expect(seen).toEqual([expect.objectContaining({ accepted: false, reason: 'state_mismatch', slashable: true })]);
      });

      it('reports an accepted proposal with no reason and no offense', async () => {
        const { seen } = await decisionFor({ isValid: true, blockNumber: BlockNumber(INITIAL_L2_BLOCK_NUM) });

        expect(seen).toEqual([expect.objectContaining({ accepted: true, reason: undefined, slashable: false })]);
      });
    });

    it('re-executes with the bundle read by count when the checks pass, and inserts it with the signed reference', async () => {
      const { proposal, blockHandler, txProvider } = await setupStreamingProposal(signedRef);
      mockLocalView(prefixHash);
      const builtBlock = { number: BlockNumber(INITIAL_L2_BLOCK_NUM) } as unknown as L2Block;
      const reexecuteSpy = jest
        .spyOn(blockHandler, 'reexecuteTransactions')
        .mockResolvedValue({ block: builtBlock } as any);

      const result = await blockHandler.handleBlockProposal(proposal, {} as any, true);

      expect(result.isValid).toBe(true);
      // A valid reference still triggers tx collection, which also feeds this node's ability to serve txs to peers.
      expect(txProvider.getTxsForBlockProposal).toHaveBeenCalledTimes(1);
      // The block re-executes with the bundle read from the local log by count.
      expect(reexecuteSpy).toHaveBeenCalledWith(
        proposal,
        BlockNumber(INITIAL_L2_BLOCK_NUM),
        CheckpointNumber.INITIAL,
        [],
        consumedLeaves,
        expect.anything(),
        expect.anything(),
      );
      // The archiver insert carries the signed reference the checks validated against.
      expect(blockSource.addBlock).toHaveBeenCalledWith(builtBlock, signedRef);
    });

    // A prefix this node cannot confirm is (usually) local archiver lag or the stale side of a reorg, not a
    // divergence: the handler forces a sync and re-checks until the attestation deadline instead of dropping the
    // attestation on the spot, and never attributes the outcome to the proposer.
    describe('prefix sync wait', () => {
      // attestation_deadline(slot=1) = 1*24 + 24 - 8 = 40s. Waits run on a real timer against the remaining
      // budget read off the fake clock, so holding it 2s short of the deadline keeps the tests short.
      const DEADLINE_MS = 40_000;
      const WAIT_BUDGET_MS = 2_000;
      const BEFORE_DEADLINE_MS = DEADLINE_MS - WAIT_BUDGET_MS;
      const PAST_DEADLINE_MS = DEADLINE_MS + 1_000;
      const WAIT_INTERVAL_MS = 500;

      it('attests once the signed prefix shows up on a later archiver sync', async () => {
        const { proposal, blockHandler } = await setupStreamingProposal(signedRef, { nowMs: BEFORE_DEADLINE_MS });
        mockLocalView(undefined);
        blockSource.syncImmediate.mockImplementation(() => {
          mockLocalView(prefixHash);
          return Promise.resolve();
        });
        jest.spyOn(blockHandler, 'reexecuteTransactions').mockResolvedValue({ block: undefined } as any);

        const result = await blockHandler.handleBlockProposal(proposal, {} as any, true);

        expect(result.isValid).toBe(true);
        expect(result.blockNumber).toEqual(BlockNumber(INITIAL_L2_BLOCK_NUM));
      });

      it('rejects as unavailable when the prefix never syncs, no earlier than the deadline', async () => {
        const { proposal, blockHandler, txProvider } = await setupStreamingProposal(signedRef, {
          nowMs: BEFORE_DEADLINE_MS,
        });
        mockLocalView(undefined);

        const elapsedTimer = new Timer();
        const result = await blockHandler.handleBlockProposal(proposal, {} as any, true);
        const elapsedMs = elapsedTimer.ms();

        expect(result).toEqual(rejection('inbox_prefix_unavailable'));
        // The wait runs out the remaining budget and gives up within one retry interval of the deadline.
        expect(elapsedMs).toBeGreaterThanOrEqual(WAIT_BUDGET_MS - 100);
        expect(elapsedMs).toBeLessThan(WAIT_BUDGET_MS + 2 * WAIT_INTERVAL_MS);
        // Waiting never buys the proposer any network work: the rejection still happens before tx collection.
        expect(txProvider.getTxsForBlockProposal).not.toHaveBeenCalled();
      });

      // The first attempt's ordinary lag says nothing about why this node gave up; a store fault that appeared
      // later is the diagnosis worth reporting, and reporting only the first attempt discards it.
      it('reports the latest unexpected failure when the wait times out, not the first attempt lag', async () => {
        const log = createLogger('test:proposal-handler');
        const warn = jest.spyOn(log, 'warn');
        const { proposal, blockHandler } = await setupStreamingProposal(signedRef, {
          nowMs: BEFORE_DEADLINE_MS,
          log,
        });
        // The metadata checks pass on every attempt; only the range read fails, first as ordinary lag and then
        // with a store fault the checks did not anticipate.
        l1ToL2MessageSource.getMessagePosition.mockImplementation(count =>
          Promise.resolve(count === 0n ? position(0n, Fr.ZERO) : count === 2n ? position(2n, prefixHash) : undefined),
        );
        let reads = 0;
        l1ToL2MessageSource.getL1ToL2MessageRange.mockImplementation(() => {
          reads++;
          return Promise.reject(
            new Error(reads === 1 ? 'Inbox message range [0, 2) is not fully synced' : 'database is closed'),
          );
        });

        const result = await blockHandler.handleBlockProposal(proposal, {} as any, true);

        expect(result).toEqual(rejection('inbox_prefix_unavailable'));
        expect(reads).toBeGreaterThan(1);
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining('Timed out reading a consistent Inbox bundle'),
          expect.objectContaining({ error: 'database is closed' }),
        );
      });

      // A proposal whose prefix first looked missing and then looked mismatched is reported as it first looked: the
      // later look may be the stale side of a reorg this node is still following.
      it('reports the reason seen before waiting when the metadata wait times out', async () => {
        const log = createLogger('test:proposal-handler');
        const warn = jest.spyOn(log, 'warn');
        const { proposal, blockHandler } = await setupStreamingProposal(signedRef, {
          nowMs: DEADLINE_MS - 600,
          log,
        });
        mockLocalView(undefined);
        blockSource.syncImmediate.mockImplementation(() => {
          mockLocalView(new Fr(0xdead));
          return Promise.resolve();
        });

        const result = await blockHandler.handleBlockProposal(proposal, {} as any, true);

        expect(result).toEqual(rejection('inbox_prefix_unavailable'));
        expect(blockSource.syncImmediate).toHaveBeenCalled();
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining('Timed out waiting for Inbox prefix'),
          expect.objectContaining({ reason: 'inbox_prefix_sync_timeout', firstReason: 'inbox_prefix_unavailable' }),
        );
      });

      it('rejects immediately without syncing when the attestation deadline has already passed', async () => {
        const { proposal, blockHandler } = await setupStreamingProposal(signedRef, { nowMs: PAST_DEADLINE_MS });
        mockLocalView(undefined);

        const result = await blockHandler.handleBlockProposal(proposal, {} as any, true);

        expect(result).toEqual(rejection('inbox_prefix_unavailable'));
        // With no budget left there is nothing to wait for, so the archiver is not poked at all.
        expect(blockSource.syncImmediate).not.toHaveBeenCalled();
      });

      // This node may be the stale side of an L1 reorg holding a present-but-noncanonical hash at the signed count,
      // so a mismatch is retried exactly like a missing prefix and stays nonpunitive when it persists.
      it('rejects a mismatch that survives the deadline as a mismatch, after retrying', async () => {
        const { proposal, blockHandler } = await setupStreamingProposal(signedRef, { nowMs: BEFORE_DEADLINE_MS });
        mockLocalView(new Fr(0xdead));

        const elapsedTimer = new Timer();
        const result = await blockHandler.handleBlockProposal(proposal, {} as any, true);
        const elapsedMs = elapsedTimer.ms();

        expect(result).toEqual(rejection('inbox_prefix_mismatch'));
        expect(blockSource.syncImmediate).toHaveBeenCalled();
        expect(elapsedMs).toBeGreaterThanOrEqual(WAIT_BUDGET_MS - 100);
      });

      it('attests when the forced sync replaces our stale prefix with the proposed one', async () => {
        const { proposal, blockHandler } = await setupStreamingProposal(signedRef, { nowMs: BEFORE_DEADLINE_MS });
        mockLocalView(new Fr(0xbad));
        blockSource.syncImmediate.mockImplementation(() => {
          mockLocalView(prefixHash);
          return Promise.resolve();
        });
        jest.spyOn(blockHandler, 'reexecuteTransactions').mockResolvedValue({ block: undefined } as any);

        const result = await blockHandler.handleBlockProposal(proposal, {} as any, true);

        expect(result.isValid).toBe(true);
        expect(result.blockNumber).toEqual(BlockNumber(INITIAL_L2_BLOCK_NUM));
      });
    });

    // A content-changing message replacement can land between the metadata check and later steps. Neither the bundle
    // read nor the insert may turn it into a proposer offense.
    describe('reorg between the checks', () => {
      it('classifies a replacement between the metadata check and the bundle read as a mismatch', async () => {
        const { proposal, blockHandler } = await setupStreamingProposal(signedRef, { nowMs: 50_000 });
        mockLocalView(prefixHash);
        // The metadata check sees the signed prefix; the bundle read then sees a replaced log.
        l1ToL2MessageSource.getMessagePosition.mockResolvedValueOnce(position(2n, prefixHash));
        l1ToL2MessageSource.getMessagePosition.mockResolvedValue(position(2n, new Fr(0xdead)));
        l1ToL2MessageSource.getL1ToL2MessageRange.mockResolvedValue({
          messages: [new Fr(1), new Fr(2)],
          start: position(0n, Fr.ZERO),
          end: position(2n, new Fr(0xdead)),
        });
        const reexecuteSpy = jest.spyOn(blockHandler, 'reexecuteTransactions');

        const result = await blockHandler.handleBlockProposal(proposal, {} as any, true);

        expect(result).toEqual(rejection('inbox_prefix_mismatch'));
        expect(reexecuteSpy).not.toHaveBeenCalled();
      });

      it('classifies a re-execution mismatch as a local disagreement when the local prefix moved', async () => {
        const { proposal, blockHandler } = await setupStreamingProposal(signedRef, { nowMs: 50_000 });
        mockLocalView(prefixHash);
        jest.spyOn(blockHandler, 'reexecuteTransactions').mockImplementation(() => {
          // The reorg lands during re-execution: the local prefix at the signed count no longer matches.
          mockLocalView(new Fr(0xdead));
          throw new ReExStateMismatchError(Fr.random(), Fr.random(), true, false);
        });

        const result = await blockHandler.handleBlockProposal(proposal, {} as any, true);

        expect(result).toMatchObject({ isValid: false, reason: 'inbox_prefix_mismatch' });
      });

      it('keeps a re-execution mismatch with authenticated inputs as a proposer offense', async () => {
        const { proposal, blockHandler } = await setupStreamingProposal(signedRef, { nowMs: 50_000 });
        mockLocalView(prefixHash);
        jest.spyOn(blockHandler, 'reexecuteTransactions').mockImplementation(() => {
          throw new ReExStateMismatchError(Fr.random(), Fr.random(), true, false);
        });

        const result = await blockHandler.handleBlockProposal(proposal, {} as any, true);

        expect(result).toMatchObject({ isValid: false, reason: 'state_mismatch' });
      });

      it('classifies an insert-time prefix rejection from the archiver as a local disagreement', async () => {
        const { proposal, blockHandler } = await setupStreamingProposal(signedRef, { nowMs: 50_000 });
        mockLocalView(prefixHash);
        jest.spyOn(blockHandler, 'reexecuteTransactions').mockResolvedValue({ block: {} } as any);
        blockSource.addBlock.mockRejectedValue(
          Object.assign(new Error('prefix mismatch at insert'), { name: 'InboxPrefixMismatchError' }),
        );

        const result = await blockHandler.handleBlockProposal(proposal, {} as any, true);

        expect(result).toMatchObject({ isValid: false, reason: 'inbox_prefix_mismatch' });
      });

      it('classifies an insert-time consumption rewind as a local disagreement, not a slashable offense', async () => {
        const { proposal, blockHandler } = await setupStreamingProposal(signedRef, { nowMs: 50_000 });
        mockLocalView(prefixHash);
        jest.spyOn(blockHandler, 'reexecuteTransactions').mockResolvedValue({ block: {} } as any);
        blockSource.addBlock.mockRejectedValue(
          Object.assign(new Error('consumption rewinds at insert'), { name: 'InboxConsumptionRewindsError' }),
        );

        const result = await blockHandler.handleBlockProposal(proposal, {} as any, true);

        // An L1 reorg between the deterministic metadata check and the insert is a local-view disagreement: reported
        // as the non-slashable prefix mismatch, never the slashable consumption_moves_backwards.
        expect(result).toMatchObject({ isValid: false, reason: 'inbox_prefix_mismatch' });
        expect(SLASHABLE_BLOCK_PROPOSAL_VALIDATION_RESULT['inbox_prefix_mismatch']).toBe(false);
      });

      it('propagates insert failures that are not prefix rejections', async () => {
        const { proposal, blockHandler } = await setupStreamingProposal(signedRef, { nowMs: 50_000 });
        mockLocalView(prefixHash);
        jest.spyOn(blockHandler, 'reexecuteTransactions').mockResolvedValue({ block: {} } as any);
        blockSource.addBlock.mockRejectedValue(new Error('disk on fire'));

        await expect(blockHandler.handleBlockProposal(proposal, {} as any, true)).rejects.toThrow('disk on fire');
      });
    });
  });
});
