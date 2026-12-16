import { INITIAL_CHECKPOINT_NUMBER } from '@aztec-labs/constants';
import { EpochCache } from '@aztec-labs/epoch-cache';
import { makeCommitteeLookup, makeUnstableCommittee } from '@aztec-labs/epoch-cache/test';
import { CommitteeNotStableError } from '@aztec-labs/ethereum/contracts';
import { BlockNumber, CheckpointNumber, EpochNumber, SlotNumber } from '@aztec-labs/foundation/branded-types';
import { compactArray, times } from '@aztec-labs/foundation/collection';
import { Secp256k1Signer } from '@aztec-labs/foundation/crypto/secp256k1-signer';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { AztecLMDBStoreV2, openTmpStore } from '@aztec-labs/kv-store/lmdb-v2';
import type { P2PClient } from '@aztec-labs/p2p';
import { OffenseType, WANT_TO_SLASH_EVENT, type WantToSlashArgs } from '@aztec-labs/slasher';
import {
  CommitteeAttestation,
  CommitteeAttestationsAndSigners,
  GENESIS_BLOCK_HEADER_HASH,
  L2Block,
  type L2BlockSource,
  getAttestationInfoFromPublishedCheckpoint,
} from '@aztec-labs/stdlib/block';
import {
  Checkpoint,
  type CheckpointData,
  CheckpointReexecutionTracker,
  L1PublishedData,
  PublishedCheckpoint,
} from '@aztec-labs/stdlib/checkpoint';
import { type L1RollupConstants, getSlotRangeForEpoch, getTimestampForSlot } from '@aztec-labs/stdlib/epoch-helpers';
import type { CheckpointAttestation } from '@aztec-labs/stdlib/p2p';
import {
  TEST_COORDINATION_SIGNATURE_CONTEXT,
  makeCheckpointAttestation,
  makeCheckpointAttestationFromCheckpoint,
} from '@aztec-labs/stdlib/testing';
import type {
  ValidatorStats,
  ValidatorStatusHistory,
  ValidatorStatusInSlot,
  ValidatorsEpochPerformance,
  ValidatorsStats,
} from '@aztec-labs/stdlib/validators';
import type { InboxEndpointReader } from '@aztec-labs/validator-client';
import { jest } from '@jest/globals';
import { type MockProxy, mock } from 'jest-mock-extended';

import { Sentinel, type SentinelRuntimeConfig } from './sentinel.js';
import { SentinelStore } from './store.js';

describe('sentinel', () => {
  let epochCache: MockProxy<EpochCache>;
  let archiver: MockProxy<L2BlockSource>;
  let p2p: MockProxy<P2PClient>;
  let reexecutionTracker: CheckpointReexecutionTracker;
  let inbox: MockProxy<InboxEndpointReader>;

  let kvStore: AztecLMDBStoreV2;
  let store: SentinelStore;

  let sentinel: TestSentinel;

  let slot: SlotNumber;
  let epoch: EpochNumber;
  let ts: bigint;
  let l1Constants: L1RollupConstants;
  const config: SentinelRuntimeConfig = {
    slashInactivityPenalty: 100n,
    slashInactivityTargetPercentage: 0.8,
    slashInactivityConsecutiveEpochThreshold: 1,
    slashUnpublishedCheckpointPenalty: 0n,
    sentinelEpochEndBufferSlots: 2,
    l1ChainId: TEST_COORDINATION_SIGNATURE_CONTEXT.chainId,
    rollupAddress: TEST_COORDINATION_SIGNATURE_CONTEXT.rollupAddress,
  };

  beforeEach(async () => {
    epochCache = mock<EpochCache>();
    archiver = mock<L2BlockSource>();
    archiver.getGenesisBlockHash.mockReturnValue(GENESIS_BLOCK_HEADER_HASH);
    p2p = mock<P2PClient>();
    reexecutionTracker = new CheckpointReexecutionTracker();
    inbox = {
      client: { getBlockNumber: jest.fn<() => Promise<bigint>>().mockResolvedValue(900n) },
      getBucketAtOrBeforeTotal: jest.fn<InboxEndpointReader['getBucketAtOrBeforeTotal']>().mockResolvedValue({
        seq: 0n,
        bucket: { rollingHash: Fr.ZERO, totalMsgCount: 0n, timestamp: 1n, msgCount: 0 },
      }),
    } as unknown as MockProxy<InboxEndpointReader>;

    kvStore = await openTmpStore('sentinel-test');
    store = new SentinelStore(kvStore, { historyLength: 10, historicEpochPerformanceLength: 5 });

    slot = SlotNumber(10);
    epoch = EpochNumber(0);
    ts = BigInt(Math.ceil(Date.now() / 1000));
    l1Constants = {
      l1StartBlock: 1n,
      l1GenesisTime: ts,
      slotDuration: 24,
      epochDuration: 8,
      ethereumSlotDuration: 12,
      proofSubmissionEpochs: 1,
      targetCommitteeSize: 48,
    };

    epochCache.getEpochAndSlotNow.mockReturnValue({
      epoch,
      slot,
      ts,
      nowMs: ts * 1000n,
    });
    epochCache.getSlotNow.mockReturnValue(slot);
    epochCache.getEpochNow.mockReturnValue(epoch);
    epochCache.getL1Constants.mockReturnValue(l1Constants);

    sentinel = new TestSentinel(epochCache, archiver, p2p, store, reexecutionTracker, inbox, config);
  });

  afterEach(async () => {
    await kvStore.close();
  });

  describe('init', () => {
    beforeEach(() => {
      archiver.getBlockNumber.mockResolvedValue(BlockNumber(0));
    });

    it('floors initialSlot at the archiver synced L2 slot when available', async () => {
      const syncedSlot = SlotNumber(7);
      epochCache.getSlotNow.mockReturnValue(SlotNumber(20));
      archiver.getSyncedL2SlotNumber.mockResolvedValue(syncedSlot);

      await sentinel.callProductionInit();

      expect(sentinel.getInitialSlot()).toEqual(syncedSlot);
    });

    it('falls back to the wallclock slot when the archiver is not yet synced', async () => {
      const wallclockSlot = SlotNumber(20);
      epochCache.getSlotNow.mockReturnValue(wallclockSlot);
      archiver.getSyncedL2SlotNumber.mockResolvedValue(undefined);

      await sentinel.callProductionInit();

      expect(sentinel.getInitialSlot()).toEqual(wallclockSlot);
    });
  });

  describe('getSlotActivity', () => {
    let signers: Secp256k1Signer[];
    let validators: EthAddress[];
    let block: L2Block;
    let publishedCheckpoint: PublishedCheckpoint;
    let attestations: CheckpointAttestation[];
    let proposer: EthAddress;
    let committee: EthAddress[];

    /**
     * Stubs the archiver so the slot's on-demand `getCheckpoint({ slot })` lookup returns this checkpoint, mirroring
     * a checkpoint that has landed on L1 covering the slot.
     */
    const mineCheckpointForSlot = (checkpoint: Checkpoint, checkpointAttestations: CommitteeAttestation[] = []) => {
      const published = new PublishedCheckpoint(
        checkpoint,
        L1PublishedData.random(),
        checkpointAttestations,
        CommitteeAttestationsAndSigners.packAttestations(checkpointAttestations),
      );
      const checkpointSlot = checkpoint.header.slotNumber;
      archiver.getCheckpoint.mockImplementation(query =>
        Promise.resolve('slot' in query && query.slot === checkpointSlot ? published : undefined),
      );
      return published;
    };

    beforeEach(async () => {
      // No L1 checkpoint by default; individual tests mine one via mineCheckpointForSlot.
      archiver.getCheckpoint.mockResolvedValue(undefined);
      signers = times(4, Secp256k1Signer.random);
      validators = signers.map(signer => signer.address);
      block = await L2Block.random(BlockNumber(1), { slotNumber: slot });
      attestations = signers.map(signer => makeCheckpointAttestation({ signer, archive: block.archive.root }));
      proposer = validators[0];
      committee = [...validators];

      p2p.getCheckpointAttestationsForSlot.mockResolvedValue(attestations);
    });

    it('flags checkpoint as mined when L1 has it (case 6)', async () => {
      // Create a checkpoint with a block at the target slot and emit chain-checkpointed event
      const checkpoint = await Checkpoint.random(CheckpointNumber(1), { numBlocks: 1, slotNumber: slot });
      mineCheckpointForSlot(checkpoint);

      const activity = await sentinel.getSlotActivity(slot, epoch, proposer, committee);
      expect(activity[proposer.toString()]).toEqual('checkpoint-mined');
    });

    it('flags checkpoint as valid when tracker outcome is valid (case 5)', async () => {
      reexecutionTracker.recordOutcome(slot, block.archive.root, 'valid', CheckpointNumber(1));
      const activity = await sentinel.getSlotActivity(slot, epoch, proposer, committee);
      expect(activity[proposer.toString()]).toEqual('checkpoint-valid');
    });

    it('flags checkpoint as invalid when tracker outcome is invalid (case 4)', async () => {
      reexecutionTracker.recordOutcome(slot, block.archive.root, 'invalid', CheckpointNumber(1));
      p2p.getCheckpointAttestationsForSlot.mockResolvedValue([]);
      const activity = await sentinel.getSlotActivity(slot, epoch, proposer, committee);
      expect(activity[proposer.toString()]).toEqual('checkpoint-invalid');
    });

    it('flags checkpoint as unvalidated when tracker outcome is unvalidated (case 3)', async () => {
      reexecutionTracker.recordOutcome(slot, block.archive.root, 'unvalidated');
      p2p.getCheckpointAttestationsForSlot.mockResolvedValue([]);
      const activity = await sentinel.getSlotActivity(slot, epoch, proposer, committee);
      expect(activity[proposer.toString()]).toEqual('checkpoint-unvalidated');
    });

    it('flags as blocks-missed when there is no tracker outcome and no block proposals (case 1)', async () => {
      p2p.getCheckpointAttestationsForSlot.mockResolvedValue([]);
      p2p.hasBlockProposalsForSlot.mockResolvedValue(false);
      const activity = await sentinel.getSlotActivity(slot, epoch, proposer, committee);
      expect(activity[proposer.toString()]).toEqual('blocks-missed');
    });

    it('flags as checkpoint-missed when block proposals exist but no checkpoint proposal (case 2)', async () => {
      p2p.getCheckpointAttestationsForSlot.mockResolvedValue([]);
      p2p.hasBlockProposalsForSlot.mockResolvedValue(true);
      const activity = await sentinel.getSlotActivity(slot, epoch, proposer, committee);
      expect(activity[proposer.toString()]).toEqual('checkpoint-missed');
    });

    it('prefers L1-mined over tracker outcome', async () => {
      reexecutionTracker.recordOutcome(slot, block.archive.root, 'invalid', CheckpointNumber(1));
      const checkpoint = await Checkpoint.random(CheckpointNumber(1), { numBlocks: 1, slotNumber: slot });
      mineCheckpointForSlot(checkpoint);

      const activity = await sentinel.getSlotActivity(slot, epoch, proposer, committee);
      expect(activity[proposer.toString()]).toEqual('checkpoint-mined');
    });

    it('identifies attestors from p2p and archiver', async () => {
      // Create a checkpoint with a block at the target slot
      const checkpoint = await Checkpoint.random(CheckpointNumber(1), { numBlocks: 1, slotNumber: slot });
      // Create attestations from signers 0 and 1
      const checkpointAttestations = signers.slice(0, 2).map(signer => {
        const blockAttestation = makeCheckpointAttestationFromCheckpoint(checkpoint, signer, signer);
        return new CommitteeAttestation(signer.address, blockAttestation.signature);
      });

      // Emit the chain-checkpointed event with attestations from signers 0 and 1
      publishedCheckpoint = mineCheckpointForSlot(checkpoint, checkpointAttestations);

      const attestorsFromCheckpoint = compactArray(
        getAttestationInfoFromPublishedCheckpoint(publishedCheckpoint, TEST_COORDINATION_SIGNATURE_CONTEXT).map(info =>
          info.status === 'recovered-from-signature' || info.status === 'provided-as-address'
            ? info.address
            : undefined,
        ),
      );
      expect(attestorsFromCheckpoint.map(a => a.toString())).toEqual(
        signers.slice(0, 2).map(a => a.address.toString()),
      );

      // P2P provides attestation from signer 2 (validator 2)
      p2p.getCheckpointAttestationsForSlot.mockResolvedValue(attestations.slice(2, 3));

      const activity = await sentinel.getSlotActivity(slot, epoch, proposer, committee);
      // Validator 1 attested via archiver checkpoint data
      expect(activity[committee[1].toString()]).toEqual('attestation-sent');
      // Validator 2 attested via p2p
      expect(activity[committee[2].toString()]).toEqual('attestation-sent');
      // Validator 3 has no attestation
      expect(activity[committee[3].toString()]).toEqual('attestation-missed');
    });

    it('only counts recovered-from-signature attestations, not placeholder attestations', async () => {
      // Create a checkpoint with only 2 signers (validators 0 and 1), plus placeholders for 2 and 3
      const checkpoint = await Checkpoint.random(CheckpointNumber(1), { numBlocks: 1, slotNumber: slot });

      // Create attestations from first 2 signers
      const signedAttestations = signers.slice(0, 2).map(signer => {
        const blockAttestation = makeCheckpointAttestationFromCheckpoint(checkpoint, signer, signer);
        return new CommitteeAttestation(signer.address, blockAttestation.signature);
      });

      // Add placeholder attestations for the missing validators (no signature)
      const placeholderAttestations = validators.slice(2).map(addr => CommitteeAttestation.fromAddress(addr));

      // Combine signed and placeholder attestations
      const allAttestations = [...signedAttestations, ...placeholderAttestations];

      // Emit chain-checkpointed event with both signed and placeholder attestations
      // The Sentinel should only count the recovered-from-signature ones
      publishedCheckpoint = mineCheckpointForSlot(checkpoint, allAttestations);

      // Verify that getAttestationInfoFromPublishedCheckpoint returns 4 entries total:
      // - 2 with status 'recovered-from-signature' (actual attestations with valid signatures)
      // - 2 with status 'provided-as-address' (placeholders for missing validators)
      const attestationInfo = getAttestationInfoFromPublishedCheckpoint(
        publishedCheckpoint,
        TEST_COORDINATION_SIGNATURE_CONTEXT,
      );
      expect(attestationInfo).toHaveLength(4);
      const recoveredSignatures = attestationInfo.filter(info => info.status === 'recovered-from-signature');
      const placeholders = attestationInfo.filter(info => info.status === 'provided-as-address');
      expect(recoveredSignatures).toHaveLength(2);
      expect(placeholders).toHaveLength(2);

      // No additional attestations from p2p
      p2p.getCheckpointAttestationsForSlot.mockResolvedValue([]);

      const activity = await sentinel.getSlotActivity(slot, epoch, proposer, committee);

      // Validators 0 and 1 should be marked as having sent attestations (proposer is validator 0, so checkpoint-mined)
      expect(activity[committee[0].toString()]).toEqual('checkpoint-mined');
      expect(activity[committee[1].toString()]).toEqual('attestation-sent');

      // Validators 2 and 3 should be marked as having missed attestations (not counted as sent despite placeholders)
      expect(activity[committee[2].toString()]).toEqual('attestation-missed');
      expect(activity[committee[3].toString()]).toEqual('attestation-missed');
    });

    it('identifies missed attestors if block is mined', async () => {
      // Create checkpoint with a block at the target slot
      const checkpoint = await Checkpoint.random(CheckpointNumber(1), { numBlocks: 1, slotNumber: slot });
      mineCheckpointForSlot(checkpoint);

      // P2P provides attestations from validators 0, 1, 2 (not validator 3)
      p2p.getCheckpointAttestationsForSlot.mockResolvedValue(attestations.slice(0, -1));

      const activity = await sentinel.getSlotActivity(slot, epoch, proposer, committee);
      expect(activity[committee[1].toString()]).toEqual('attestation-sent');
      expect(activity[committee[2].toString()]).toEqual('attestation-sent');
      expect(activity[committee[3].toString()]).toEqual('attestation-missed');
    });

    it('does not tag honest non-signers as missed when a locally-invalid checkpoint was mined on L1', async () => {
      // A malicious quorum mines a checkpoint this node re-executed as invalid; the honest non-signer
      // must not be counted as a missed attestor (which would feed inactivity slashing).
      reexecutionTracker.recordOutcome(slot, block.archive.root, 'invalid', CheckpointNumber(1));
      const checkpoint = await Checkpoint.random(CheckpointNumber(1), { numBlocks: 1, slotNumber: slot });
      mineCheckpointForSlot(checkpoint);

      // Attestations from validators 0-2; validator 3 is the honest non-signer.
      p2p.getCheckpointAttestationsForSlot.mockResolvedValue(attestations.slice(0, -1));

      const activity = await sentinel.getSlotActivity(slot, epoch, proposer, committee);

      // Proposer slot stays checkpoint-mined (it was published)...
      expect(activity[proposer.toString()]).toEqual('checkpoint-mined');
      // ...but the honest non-signer (validator 3) is NOT marked missed.
      expect(activity[committee[3].toString()]).not.toEqual('attestation-missed');
    });

    it('does not tag honest non-signers as missed when the slot had a proposal equivocation', async () => {
      // Two conflicting proposals in the slot: an honest attestor may have seen an invalid one and
      // declined. Even with a mined checkpoint, the non-signer must not count as a missed attestor.
      reexecutionTracker.recordEquivocation(slot);
      const checkpoint = await Checkpoint.random(CheckpointNumber(1), { numBlocks: 1, slotNumber: slot });
      mineCheckpointForSlot(checkpoint);

      // Attestations from validators 0-2; validator 3 is the honest non-signer.
      p2p.getCheckpointAttestationsForSlot.mockResolvedValue(attestations.slice(0, -1));

      const activity = await sentinel.getSlotActivity(slot, epoch, proposer, committee);

      expect(activity[proposer.toString()]).toEqual('checkpoint-mined');
      expect(activity[committee[3].toString()]).not.toEqual('attestation-missed');
    });

    it('identifies missed attestors when checkpoint proposal was re-executed valid', async () => {
      reexecutionTracker.recordOutcome(slot, block.archive.root, 'valid', CheckpointNumber(1));
      p2p.getCheckpointAttestationsForSlot.mockResolvedValue(attestations.slice(0, -1));

      const activity = await sentinel.getSlotActivity(slot, epoch, proposer, committee);
      expect(activity[proposer.toString()]).toEqual('checkpoint-valid');
      expect(activity[committee[1].toString()]).toEqual('attestation-sent');
      expect(activity[committee[2].toString()]).toEqual('attestation-sent');
      expect(activity[committee[3].toString()]).toEqual('attestation-missed');
    });

    it('does not tag attestors as missed if there was no block and no attestations (case 1)', async () => {
      p2p.getCheckpointAttestationsForSlot.mockResolvedValue([]);
      p2p.hasBlockProposalsForSlot.mockResolvedValue(false);

      const activity = await sentinel.getSlotActivity(slot, epoch, proposer, committee);
      expect(activity[proposer.toString()]).toEqual('blocks-missed');
      expect(activity[committee[1].toString()]).not.toBeDefined();
      expect(activity[committee[2].toString()]).not.toBeDefined();
      expect(activity[committee[3].toString()]).not.toBeDefined();
    });

    it('does not tag attestors as missed if blocks were proposed but checkpoint was missed (case 2)', async () => {
      p2p.getCheckpointAttestationsForSlot.mockResolvedValue([]);
      p2p.hasBlockProposalsForSlot.mockResolvedValue(true);

      const activity = await sentinel.getSlotActivity(slot, epoch, proposer, committee);
      expect(activity[proposer.toString()]).toEqual('checkpoint-missed');
      expect(activity[committee[1].toString()]).not.toBeDefined();
      expect(activity[committee[2].toString()]).not.toBeDefined();
      expect(activity[committee[3].toString()]).not.toBeDefined();
    });

    it('does not tag attestors as missed when checkpoint is unvalidated (case 3)', async () => {
      reexecutionTracker.recordOutcome(slot, block.archive.root, 'unvalidated');
      p2p.getCheckpointAttestationsForSlot.mockResolvedValue(attestations.slice(0, -1));

      const activity = await sentinel.getSlotActivity(slot, epoch, proposer, committee);
      expect(activity[proposer.toString()]).toEqual('checkpoint-unvalidated');
      // committee[1..3] should not be tagged as missed even though they didn't all attest
      expect(activity[committee[3].toString()]).not.toBe('attestation-missed');
    });

    it('does not tag attestors as missed when checkpoint is invalid (case 4)', async () => {
      reexecutionTracker.recordOutcome(slot, block.archive.root, 'invalid', CheckpointNumber(1));
      p2p.getCheckpointAttestationsForSlot.mockResolvedValue(attestations.slice(0, -1));

      const activity = await sentinel.getSlotActivity(slot, epoch, proposer, committee);
      expect(activity[proposer.toString()]).toEqual('checkpoint-invalid');
      expect(activity[committee[3].toString()]).not.toBe('attestation-missed');
    });

    describe('valid proposal that never reached L1 (cases 5a and 5b)', () => {
      const checkpointNumber = CheckpointNumber(5);
      const inboxTotalMsgCount = 7n;
      let inboxRollingHash: Fr;
      let parent: Checkpoint;
      let confirmedByNumber: Map<CheckpointNumber, Checkpoint>;

      const toCheckpointData = (checkpoint: Checkpoint): CheckpointData => ({
        checkpointNumber: checkpoint.number,
        header: checkpoint.header,
        startBlock: checkpoint.blocks[0].number,
        blockCount: checkpoint.blocks.length,
        archive: checkpoint.archive,
        checkpointOutHash: checkpoint.getCheckpointOutHash(),
        feeAssetPriceModifier: checkpoint.feeAssetPriceModifier,
        attestations: [],
        verbatimAttestations: CommitteeAttestationsAndSigners.packAttestations([]),
        l1: L1PublishedData.random(),
      });

      /** Records a valid outcome for the slot's proposal, built on the given parent archive root. */
      const recordValidProposal = (
        number: CheckpointNumber,
        lastArchiveRoot: Fr | undefined,
        inboxOverrides: { totalMsgCount?: bigint; rollingHash?: Fr } = {},
      ) =>
        reexecutionTracker.recordOutcome(slot, block.archive.root, 'valid', number, {
          lastArchiveRoot,
          payloadHash: attestations[0].getPayloadHash(),
          inboxTotalMsgCount: 'totalMsgCount' in inboxOverrides ? inboxOverrides.totalMsgCount : inboxTotalMsgCount,
          inboxRollingHash: 'rollingHash' in inboxOverrides ? inboxOverrides.rollingHash : inboxRollingHash,
        });

      beforeEach(async () => {
        inboxRollingHash = Fr.random();
        inbox.getBucketAtOrBeforeTotal.mockResolvedValue({
          seq: 4n,
          bucket: {
            rollingHash: inboxRollingHash,
            totalMsgCount: inboxTotalMsgCount,
            timestamp: getTimestampForSlot(slot, l1Constants),
            msgCount: 7,
          },
        });
        parent = await Checkpoint.random(CheckpointNumber(checkpointNumber - 1), {
          numBlocks: 1,
          slotNumber: SlotNumber(slot - 2),
        });
        confirmedByNumber = new Map([[parent.number, parent]]);
        // Nothing landed on L1 for the slot itself; only lookups by checkpoint number can hit.
        archiver.getCheckpointData.mockImplementation(query => {
          const confirmed = 'number' in query ? confirmedByNumber.get(query.number) : undefined;
          return Promise.resolve(confirmed && toCheckpointData(confirmed));
        });
        recordValidProposal(checkpointNumber, parent.archive.root);
      });

      it('flags checkpoint-unpublished when the parent landed and quorum was reached (case 5a)', async () => {
        // Proposer plus validators 1 and 2 attested: 3 of 4 meets the quorum of 3.
        p2p.getCheckpointAttestationsForSlot.mockResolvedValue(attestations.slice(0, 3));

        const activity = await sentinel.getSlotActivity(slot, epoch, proposer, committee);
        expect(activity[proposer.toString()]).toEqual('checkpoint-unpublished');
        expect(activity[committee[1].toString()]).toEqual('attestation-sent');
        expect(activity[committee[2].toString()]).toEqual('attestation-sent');
        expect(activity[committee[3].toString()]).toEqual('attestation-missed');
      });

      it('flags checkpoint-orphaned when the parent never landed on L1 (case 5b)', async () => {
        confirmedByNumber.delete(parent.number);
        p2p.getCheckpointAttestationsForSlot.mockResolvedValue(attestations.slice(0, 3));

        const activity = await sentinel.getSlotActivity(slot, epoch, proposer, committee);
        expect(activity[proposer.toString()]).toEqual('checkpoint-orphaned');
        expect(activity[committee[3].toString()]).toEqual('attestation-missed');
      });

      it('flags checkpoint-orphaned when the landed parent has a different archive root (case 5b)', async () => {
        recordValidProposal(checkpointNumber, Fr.random());
        p2p.getCheckpointAttestationsForSlot.mockResolvedValue(attestations.slice(0, 3));

        const activity = await sentinel.getSlotActivity(slot, epoch, proposer, committee);
        expect(activity[proposer.toString()]).toEqual('checkpoint-orphaned');
        // Validators holding the checkpoint that landed in the parent's place rightly refused to attest.
        expect(activity[committee[3].toString()]).toBeUndefined();
      });

      // An earlier slot landing the same checkpoint number means the proposer built on the previous checkpoint before
      // that slot's proposal reached it, and once it landed this one could not.
      describe('when an earlier slot landed the proposal checkpoint number', () => {
        beforeEach(async () => {
          const sibling = await Checkpoint.random(checkpointNumber, { numBlocks: 1, slotNumber: SlotNumber(slot - 1) });
          confirmedByNumber.set(checkpointNumber, sibling);
        });

        it('flags checkpoint-orphaned when quorum was reached (case 5b)', async () => {
          p2p.getCheckpointAttestationsForSlot.mockResolvedValue(attestations.slice(0, 3));

          const activity = await sentinel.getSlotActivity(slot, epoch, proposer, committee);
          expect(activity[proposer.toString()]).toEqual('checkpoint-orphaned');
          // Validators holding the earlier slot's blocks rightly refused to attest a conflicting proposal.
          expect(activity[committee[3].toString()]).toBeUndefined();
        });

        it('stays checkpoint-valid without tagging missed attestations when below quorum', async () => {
          p2p.getCheckpointAttestationsForSlot.mockResolvedValue(attestations.slice(0, 2));

          const activity = await sentinel.getSlotActivity(slot, epoch, proposer, committee);
          expect(activity[proposer.toString()]).toEqual('checkpoint-valid');
          expect(activity[committee[1].toString()]).toEqual('attestation-sent');
          expect(activity[committee[2].toString()]).toBeUndefined();
          expect(activity[committee[3].toString()]).toBeUndefined();
        });
      });

      // A later slot can only take the number because this proposer failed to land its own checkpoint.
      it('flags checkpoint-unpublished when a later slot landed its checkpoint number (case 5a)', async () => {
        const successor = await Checkpoint.random(checkpointNumber, { numBlocks: 1, slotNumber: SlotNumber(slot + 1) });
        confirmedByNumber.set(checkpointNumber, successor);

        const activity = await sentinel.getSlotActivity(slot, epoch, proposer, committee);
        expect(activity[proposer.toString()]).toEqual('checkpoint-unpublished');
      });

      it('treats the genesis parent as landed for the first checkpoint (case 5a)', async () => {
        // No checkpoint precedes the first one, so the archiver has nothing to return for its parent.
        confirmedByNumber.clear();
        recordValidProposal(INITIAL_CHECKPOINT_NUMBER, Fr.random());

        const activity = await sentinel.getSlotActivity(slot, epoch, proposer, committee);
        expect(activity[proposer.toString()]).toEqual('checkpoint-unpublished');
      });

      it('stays checkpoint-valid when attestations are below quorum', async () => {
        p2p.getCheckpointAttestationsForSlot.mockResolvedValue(attestations.slice(0, 2));

        const activity = await sentinel.getSlotActivity(slot, epoch, proposer, committee);
        expect(activity[proposer.toString()]).toEqual('checkpoint-valid');
        expect(activity[committee[2].toString()]).toEqual('attestation-missed');
        expect(activity[committee[3].toString()]).toEqual('attestation-missed');
      });

      // The pool holds the first attestation each signer sent for the slot, whatever it signed, and the proposer can
      // only publish attestations for its own payload.
      it('counts only attestations for the evaluated proposal toward quorum', async () => {
        const otherProposalAttestation = makeCheckpointAttestation({ signer: signers[2], archive: Fr.random() });
        p2p.getCheckpointAttestationsForSlot.mockResolvedValue([...attestations.slice(0, 2), otherProposalAttestation]);

        const activity = await sentinel.getSlotActivity(slot, epoch, proposer, committee);
        expect(activity[proposer.toString()]).toEqual('checkpoint-valid');
      });

      it('counts each committee member once toward quorum', async () => {
        const outsider = Secp256k1Signer.random();
        p2p.getCheckpointAttestationsForSlot.mockResolvedValue([
          ...attestations.slice(0, 2),
          attestations[1],
          makeCheckpointAttestation({ signer: outsider, archive: block.archive.root }),
        ]);

        const activity = await sentinel.getSlotActivity(slot, epoch, proposer, committee);
        expect(activity[proposer.toString()]).toEqual('checkpoint-valid');
      });

      it('stays checkpoint-valid when the slot had a proposal equivocation', async () => {
        reexecutionTracker.recordEquivocation(slot);

        const activity = await sentinel.getSlotActivity(slot, epoch, proposer, committee);
        expect(activity[proposer.toString()]).toEqual('checkpoint-valid');
      });

      it('stays checkpoint-valid when the tracker record has no parent archive root', async () => {
        recordValidProposal(checkpointNumber, undefined);

        const activity = await sentinel.getSlotActivity(slot, epoch, proposer, committee);
        expect(activity[proposer.toString()]).toEqual('checkpoint-valid');
      });

      it('stays checkpoint-valid when the tracker record has no Inbox endpoint data', async () => {
        recordValidProposal(checkpointNumber, parent.archive.root, { totalMsgCount: undefined });

        const activity = await sentinel.getSlotActivity(slot, epoch, proposer, committee);
        expect(activity[proposer.toString()]).toEqual('checkpoint-valid');
      });

      describe('Inbox endpoint verification on L1', () => {
        it('flags checkpoint-orphaned and excuses missing attestations when L1 rolling hash no longer matches', async () => {
          inbox.getBucketAtOrBeforeTotal.mockResolvedValue({
            seq: 4n,
            bucket: {
              rollingHash: Fr.random(),
              totalMsgCount: inboxTotalMsgCount,
              timestamp: getTimestampForSlot(slot, l1Constants),
              msgCount: 7,
            },
          });
          p2p.getCheckpointAttestationsForSlot.mockResolvedValue(attestations.slice(0, 3));

          const activity = await sentinel.getSlotActivity(slot, epoch, proposer, committee);
          expect(activity[proposer.toString()]).toEqual('checkpoint-orphaned');
          expect(activity[committee[3].toString()]).toBeUndefined();
        });

        it('flags checkpoint-orphaned and excuses missing attestations when position is now inside a bucket', async () => {
          inbox.getBucketAtOrBeforeTotal.mockResolvedValue({
            seq: 3n,
            bucket: {
              rollingHash: Fr.random(),
              totalMsgCount: inboxTotalMsgCount - 2n,
              timestamp: getTimestampForSlot(slot, l1Constants),
              msgCount: 5,
            },
          });
          p2p.getCheckpointAttestationsForSlot.mockResolvedValue(attestations.slice(0, 3));

          const activity = await sentinel.getSlotActivity(slot, epoch, proposer, committee);
          expect(activity[proposer.toString()]).toEqual('checkpoint-orphaned');
          expect(activity[committee[3].toString()]).toBeUndefined();
        });

        it('flags checkpoint-orphaned and excuses missing attestations when matching bucket opened after the slot ended', async () => {
          inbox.getBucketAtOrBeforeTotal.mockResolvedValue({
            seq: 4n,
            bucket: {
              rollingHash: inboxRollingHash,
              totalMsgCount: inboxTotalMsgCount,
              timestamp: getTimestampForSlot(SlotNumber(slot + 1), l1Constants),
              msgCount: 7,
            },
          });
          p2p.getCheckpointAttestationsForSlot.mockResolvedValue(attestations.slice(0, 3));

          const activity = await sentinel.getSlotActivity(slot, epoch, proposer, committee);
          expect(activity[proposer.toString()]).toEqual('checkpoint-orphaned');
          expect(activity[committee[3].toString()]).toBeUndefined();
        });

        it('stays checkpoint-valid without tagging missed attestations when below quorum and Inbox endpoint is invalidated', async () => {
          inbox.getBucketAtOrBeforeTotal.mockResolvedValue({
            seq: 4n,
            bucket: {
              rollingHash: Fr.random(),
              totalMsgCount: inboxTotalMsgCount,
              timestamp: getTimestampForSlot(slot, l1Constants),
              msgCount: 7,
            },
          });
          p2p.getCheckpointAttestationsForSlot.mockResolvedValue(attestations.slice(0, 2));

          const activity = await sentinel.getSlotActivity(slot, epoch, proposer, committee);
          expect(activity[proposer.toString()]).toEqual('checkpoint-valid');
          expect(activity[committee[1].toString()]).toEqual('attestation-sent');
          expect(activity[committee[2].toString()]).toBeUndefined();
          expect(activity[committee[3].toString()]).toBeUndefined();
        });

        it('fails safe to checkpoint-valid when the Inbox bucket ring has evicted the endpoint', async () => {
          inbox.getBucketAtOrBeforeTotal.mockResolvedValue(undefined);
          p2p.getCheckpointAttestationsForSlot.mockResolvedValue(attestations.slice(0, 3));

          const activity = await sentinel.getSlotActivity(slot, epoch, proposer, committee);
          expect(activity[proposer.toString()]).toEqual('checkpoint-valid');
        });

        it('fails safe to checkpoint-valid when L1 Inbox cannot be read', async () => {
          inbox.getBucketAtOrBeforeTotal.mockRejectedValue(new Error('rpc timeout'));
          p2p.getCheckpointAttestationsForSlot.mockResolvedValue(attestations.slice(0, 3));

          const activity = await sentinel.getSlotActivity(slot, epoch, proposer, committee);
          expect(activity[proposer.toString()]).toEqual('checkpoint-valid');
        });
      });

      it('prefers L1-mined over an unpublished or orphaned classification', async () => {
        const checkpoint = await Checkpoint.random(checkpointNumber, { numBlocks: 1, slotNumber: slot });
        mineCheckpointForSlot(checkpoint);

        const activity = await sentinel.getSlotActivity(slot, epoch, proposer, committee);
        expect(activity[proposer.toString()]).toEqual('checkpoint-mined');
      });

      describe('unpublished checkpoint offense emission in processSlot', () => {
        let emitted: WantToSlashArgs[][];

        beforeEach(() => {
          emitted = [];
          sentinel.on(WANT_TO_SLASH_EVENT, args => emitted.push(args));
          epochCache.getCommittee.mockResolvedValue(
            makeCommitteeLookup({
              committee,
              seed: 0n,
              epoch,
              isEscapeHatchOpen: false,
            }),
          );
          epochCache.computeProposerIndex.mockReturnValue(0n);
          p2p.getCheckpointAttestationsForSlot.mockResolvedValue(attestations.slice(0, 3));
        });

        it('emits a zero-amount UNPUBLISHED_CHECKPOINT offense by default when checkpoint-unpublished is detected', async () => {
          await sentinel.doProcessSlot(slot);

          expect(emitted).toEqual([
            [
              {
                validator: proposer,
                amount: 0n,
                offenseType: OffenseType.UNPUBLISHED_CHECKPOINT,
                epochOrSlot: BigInt(slot),
              },
            ],
          ]);
        });

        it('emits UNPUBLISHED_CHECKPOINT with the updated penalty after updateConfig', async () => {
          sentinel.updateConfig({ slashUnpublishedCheckpointPenalty: 250n });

          await sentinel.doProcessSlot(slot);

          expect(emitted).toEqual([
            [
              {
                validator: proposer,
                amount: 250n,
                offenseType: OffenseType.UNPUBLISHED_CHECKPOINT,
                epochOrSlot: BigInt(slot),
              },
            ],
          ]);
        });

        it('does not emit UNPUBLISHED_CHECKPOINT when the proposal is orphaned', async () => {
          confirmedByNumber.delete(parent.number);

          await sentinel.doProcessSlot(slot);

          expect(emitted).toEqual([]);
        });

        it('does not emit UNPUBLISHED_CHECKPOINT when attestations are below quorum', async () => {
          p2p.getCheckpointAttestationsForSlot.mockResolvedValue(attestations.slice(0, 2));

          await sentinel.doProcessSlot(slot);

          expect(emitted).toEqual([]);
        });

        it('does not emit UNPUBLISHED_CHECKPOINT when the checkpoint landed on L1', async () => {
          const checkpoint = await Checkpoint.random(checkpointNumber, { numBlocks: 1, slotNumber: slot });
          mineCheckpointForSlot(checkpoint);

          await sentinel.doProcessSlot(slot);

          expect(emitted).toEqual([]);
        });

        it('does not emit UNPUBLISHED_CHECKPOINT when the Inbox endpoint was invalidated on L1', async () => {
          inbox.getBucketAtOrBeforeTotal.mockResolvedValue({
            seq: 4n,
            bucket: {
              rollingHash: Fr.random(),
              totalMsgCount: inboxTotalMsgCount,
              timestamp: getTimestampForSlot(slot, l1Constants),
              msgCount: 7,
            },
          });

          await sentinel.doProcessSlot(slot);

          expect(emitted).toEqual([]);
        });

        it('does not emit UNPUBLISHED_CHECKPOINT when L1 Inbox cannot be read', async () => {
          inbox.getBucketAtOrBeforeTotal.mockRejectedValue(new Error('rpc timeout'));

          await sentinel.doProcessSlot(slot);

          expect(emitted).toEqual([]);
        });
      });
    });
  });

  describe('computeStatsForValidator', () => {
    let validator: `0x${string}`;

    beforeEach(() => {
      validator = EthAddress.random().toString();
    });

    it('computes stats correctly', () => {
      const stats = sentinel.computeStatsForValidator(validator, [
        { slot: SlotNumber(1), status: 'checkpoint-mined' },
        { slot: SlotNumber(2), status: 'checkpoint-valid' },
        { slot: SlotNumber(3), status: 'checkpoint-missed' },
        { slot: SlotNumber(4), status: 'blocks-missed' },
        { slot: SlotNumber(5), status: 'attestation-sent' },
        { slot: SlotNumber(6), status: 'attestation-missed' },
      ]);

      expect(stats.address.toString()).toEqual(validator);
      expect(stats.totalSlots).toEqual(6);
      expect(stats.missedProposals.count).toEqual(2);
      expect(stats.missedProposals.currentStreak).toEqual(2);
      expect(stats.missedProposals.rate).toEqual(0.5);
      expect(stats.lastProposal?.slot).toEqual(SlotNumber(2));
      expect(stats.missedAttestations.count).toEqual(1);
      expect(stats.missedAttestations.currentStreak).toEqual(1);
      expect(stats.missedAttestations.rate).toEqual(0.5);
      expect(stats.lastAttestation?.slot).toEqual(SlotNumber(5));
    });

    it('counts checkpoint-invalid and checkpoint-unvalidated as missed proposals', () => {
      const stats = sentinel.computeStatsForValidator(validator, [
        { slot: SlotNumber(1), status: 'checkpoint-mined' },
        { slot: SlotNumber(2), status: 'checkpoint-invalid' },
        { slot: SlotNumber(3), status: 'checkpoint-unvalidated' },
        { slot: SlotNumber(4), status: 'checkpoint-missed' },
        { slot: SlotNumber(5), status: 'blocks-missed' },
      ]);
      expect(stats.missedProposals.count).toEqual(4);
      expect(stats.missedProposals.total).toEqual(5);
    });

    it('does not count unpublished or orphaned proposals as missed, but tracks them as the last proposal', () => {
      const stats = sentinel.computeStatsForValidator(validator, [
        { slot: SlotNumber(1), status: 'checkpoint-mined' },
        { slot: SlotNumber(2), status: 'checkpoint-orphaned' },
        { slot: SlotNumber(3), status: 'checkpoint-unpublished' },
      ]);
      expect(stats.missedProposals.count).toEqual(0);
      expect(stats.missedProposals.total).toEqual(3);
      expect(stats.lastProposal?.slot).toEqual(SlotNumber(3));

      const orphanedLast = sentinel.computeStatsForValidator(validator, [
        { slot: SlotNumber(1), status: 'checkpoint-mined' },
        { slot: SlotNumber(2), status: 'checkpoint-orphaned' },
      ]);
      expect(orphanedLast.lastProposal?.slot).toEqual(SlotNumber(2));
    });

    it('resets streaks correctly', () => {
      const stats = sentinel.computeStatsForValidator(validator, [
        { slot: SlotNumber(1), status: 'checkpoint-mined' },
        { slot: SlotNumber(2), status: 'blocks-missed' },
        { slot: SlotNumber(3), status: 'checkpoint-mined' },
        { slot: SlotNumber(4), status: 'blocks-missed' },
        { slot: SlotNumber(5), status: 'attestation-sent' },
        { slot: SlotNumber(6), status: 'attestation-missed' },
        { slot: SlotNumber(7), status: 'attestation-sent' },
        { slot: SlotNumber(8), status: 'attestation-missed' },
      ]);

      expect(stats.address.toString()).toEqual(validator);
      expect(stats.totalSlots).toEqual(8);
      expect(stats.missedProposals.count).toEqual(2);
      expect(stats.missedProposals.currentStreak).toEqual(1);
      expect(stats.missedProposals.rate).toEqual(0.5);
      expect(stats.missedAttestations.count).toEqual(2);
      expect(stats.missedAttestations.currentStreak).toEqual(1);
      expect(stats.missedAttestations.rate).toEqual(0.5);
    });

    it('considers only latest slots', () => {
      const history = times(20, i => ({ slot: SlotNumber(i), status: 'blocks-missed' }) as const);
      const stats = sentinel.computeStatsForValidator(validator, history, SlotNumber(15));

      expect(stats.address.toString()).toEqual(validator);
      expect(stats.totalSlots).toEqual(5);
      expect(stats.missedProposals.count).toEqual(5);
    });

    it('filters history by toSlot parameter', () => {
      const history = times(20, i => ({ slot: SlotNumber(i), status: 'blocks-missed' }) as const);
      const stats = sentinel.computeStatsForValidator(validator, history, SlotNumber(5), SlotNumber(10));

      expect(stats.address.toString()).toEqual(validator);
      expect(stats.totalSlots).toEqual(6); // Slots 5-10 inclusive
      expect(stats.missedProposals.count).toEqual(6);
      expect(stats.missedProposals.rate).toEqual(1);
    });
  });

  describe('getValidatorStatsBatch', () => {
    it('matches individual results, preserving order, duplicates and missing validators', async () => {
      const validators = times(50, () => EthAddress.random());
      const missing = EthAddress.random();
      await store.updateValidators(
        SlotNumber(1),
        Object.fromEntries(validators.map(address => [address.toString(), 'attestation-sent'])),
      );
      const addresses = [...validators, missing, validators[0]];
      const expected = await Promise.all(
        addresses.map(address => sentinel.getValidatorStats(address, SlotNumber(0), SlotNumber(10))),
      );
      const results = await sentinel.getValidatorStatsBatch(addresses, SlotNumber(0), SlotNumber(10));
      expect(results).toEqual(expected.map(result => result ?? null));
    });

    it('reads 50 validators with two database calls', async () => {
      const validators = times(50, () => EthAddress.random());
      await store.updateValidators(
        SlotNumber(1),
        Object.fromEntries(validators.map(address => [address.toString(), 'attestation-sent'])),
      );
      sentinel.setLastProcessedSlot(SlotNumber(10));
      const reads = jest.spyOn(kvStore, 'sendMessage');
      const results = await sentinel.getValidatorStatsBatch(validators);
      expect(results.map(result => result?.validator.address)).toEqual(validators);
      expect(reads).toHaveBeenCalledTimes(2);
    });

    it('shares the fallback slot lookup across validators', async () => {
      const validators = times(50, () => EthAddress.random());
      await store.updateValidators(
        SlotNumber(1),
        Object.fromEntries(validators.map(address => [address.toString(), 'attestation-sent'])),
      );
      archiver.getSyncedL2SlotNumber.mockResolvedValue(SlotNumber(10));
      const results = await sentinel.getValidatorStatsBatch(validators);
      expect(results.map(result => result?.validator.totalSlots)).toEqual(times(50, () => 1));
      expect(archiver.getSyncedL2SlotNumber).toHaveBeenCalledTimes(1);
    });

    it('does not need the archiver when the processed slot is known', async () => {
      const validator = EthAddress.random();
      await store.updateValidators(SlotNumber(1), { [validator.toString()]: 'attestation-sent' });
      sentinel.setLastProcessedSlot(SlotNumber(10));
      archiver.getSyncedL2SlotNumber.mockRejectedValue(new Error('Archiver unavailable'));
      const results = await sentinel.getValidatorStatsBatch([validator]);
      expect(results[0]?.validator.totalSlots).toBe(1);
      expect(results[0]?.lastProcessedSlot).toBe(SlotNumber(10));
    });

    it('returns an empty array for an empty request', async () => {
      await expect(sentinel.getValidatorStatsBatch([])).resolves.toEqual([]);
    });

    it('rejects oversized ranges before reading any validator history', async () => {
      const validators = times(100, () => EthAddress.random());
      jest.spyOn(store, 'getHistoryBatch').mockRejectedValue(new Error('History must not be read'));
      await expect(sentinel.getValidatorStatsBatch(validators, SlotNumber(0), SlotNumber(100_000))).rejects.toThrow(
        'Slot range (100000) exceeds history length (10)',
      );
    });

    it('rejects oversized ranges even for validators without history', async () => {
      await expect(
        sentinel.getValidatorStatsBatch([EthAddress.random()], SlotNumber(0), SlotNumber(100_000)),
      ).rejects.toThrow('exceeds history length');
    });

    it('rejects reversed slot ranges', async () => {
      await expect(
        sentinel.getValidatorStatsBatch([EthAddress.random()], SlotNumber(10), SlotNumber(1)),
      ).rejects.toThrow('fromSlot must be less than or equal to toSlot');
    });

    it('accepts the maximum slot difference', async () => {
      const validator = EthAddress.random();
      await store.updateValidators(SlotNumber(1), { [validator.toString()]: 'attestation-sent' });
      const results = await sentinel.getValidatorStatsBatch([validator], SlotNumber(0), SlotNumber(10));
      expect(results[0]?.validator.totalSlots).toBe(1);
    });

    it('rejects ranges exceeding the retained history', async () => {
      const validator = EthAddress.random();
      await store.updateValidators(SlotNumber(1), { [validator.toString()]: 'attestation-sent' });
      await expect(sentinel.getValidatorStatsBatch([validator], SlotNumber(0), SlotNumber(11))).rejects.toThrow(
        'exceeds history length',
      );
    });
  });

  describe('computeStats default window cache', () => {
    let validator: EthAddress;

    beforeEach(async () => {
      validator = EthAddress.random();
      await sentinel.doUpdateValidators(SlotNumber(1), { [validator.toString()]: 'attestation-sent' });
      sentinel.setLastProcessedSlot(SlotNumber(5));
    });

    it('serves repeated and concurrent calls from a single history scan', async () => {
      const scans = jest.spyOn(store, 'getHistories');

      const [first, second] = await Promise.all([sentinel.computeStats(), sentinel.computeStats()]);
      const third = await sentinel.computeStats();

      expect(second).toEqual(first);
      expect(third).toEqual(first);
      expect(first.stats[validator.toString()].totalSlots).toBe(1);
      expect(scans).toHaveBeenCalledTimes(1);
    });

    it('includes history written after the previous call', async () => {
      await sentinel.computeStats();

      await sentinel.doUpdateValidators(SlotNumber(2), { [validator.toString()]: 'attestation-missed' });
      const result = await sentinel.computeStats();

      expect(result.stats[validator.toString()].totalSlots).toBe(2);
      expect(result.stats[validator.toString()].missedAttestations.count).toBe(1);
    });

    it('moves the window when a new slot is processed', async () => {
      await sentinel.computeStats();

      sentinel.setLastProcessedSlot(SlotNumber(20));
      const result = await sentinel.computeStats();

      expect(result.lastProcessedSlot).toEqual(SlotNumber(20));
      // Slot 1 is now outside the 10-slot window ending at slot 20.
      expect(result.stats[validator.toString()].totalSlots).toBe(0);
    });

    it('retries after a failed computation', async () => {
      jest.spyOn(store, 'getHistories').mockRejectedValueOnce(new Error('store unavailable'));

      await expect(sentinel.computeStats()).rejects.toThrow('store unavailable');
      const result = await sentinel.computeStats();

      expect(result.stats[validator.toString()].totalSlots).toBe(1);
    });
  });

  describe('slot range validation', () => {
    let validator: EthAddress;

    beforeEach(() => {
      validator = EthAddress.random();
      jest.spyOn(store, 'getHistoryLength').mockReturnValue(10);
      jest.spyOn(store, 'getHistoryBatch').mockResolvedValue([
        [
          { slot: SlotNumber(1), status: 'checkpoint-mined' },
          { slot: SlotNumber(2), status: 'attestation-sent' },
        ],
      ]);
      jest.spyOn(store, 'getHistories').mockResolvedValue({
        [validator.toString()]: [
          { slot: SlotNumber(1), status: 'checkpoint-mined' },
          { slot: SlotNumber(2), status: 'attestation-sent' },
        ],
      });
    });

    describe('getValidatorStats', () => {
      it('should throw when slot range exceeds history length', async () => {
        await expect(sentinel.getValidatorStats(validator, SlotNumber(1), SlotNumber(16))).rejects.toThrow(
          'Slot range (15) exceeds history length (10). Requested range: 1 to 16.',
        );
      });

      it('should not throw when slot range equals history length', async () => {
        await expect(sentinel.getValidatorStats(validator, SlotNumber(1), SlotNumber(11))).resolves.toBeDefined();
      });

      it('should not throw when slot range is less than history length', async () => {
        await expect(sentinel.getValidatorStats(validator, SlotNumber(1), SlotNumber(6))).resolves.toBeDefined();
      });

      it('should return undefined when validator has no history', async () => {
        jest.spyOn(store, 'getHistoryBatch').mockResolvedValue([undefined]);
        const result = await sentinel.getValidatorStats(validator, SlotNumber(1), SlotNumber(6));
        expect(result).toBeUndefined();
      });

      it('should return undefined when validator has empty history', async () => {
        jest.spyOn(store, 'getHistoryBatch').mockResolvedValue([[]]);
        const result = await sentinel.getValidatorStats(validator, SlotNumber(1), SlotNumber(6));
        expect(result).toBeUndefined();
      });

      it('should return expected mocked data structure', async () => {
        const mockHistory: ValidatorStatusHistory = [
          { slot: SlotNumber(1), status: 'checkpoint-mined' },
          { slot: SlotNumber(2), status: 'attestation-sent' },
        ];
        const mockProvenPerformance = [
          { epoch: EpochNumber(1), missed: 2, total: 10 },
          { epoch: EpochNumber(2), missed: 1, total: 8 },
        ];

        jest.spyOn(store, 'getHistoryBatch').mockResolvedValue([mockHistory]);
        jest.spyOn(store, 'getEpochPerformanceBatch').mockResolvedValue([mockProvenPerformance]);
        jest.spyOn(sentinel, 'computeStatsForValidator').mockReturnValue({
          address: validator,
          totalSlots: 2,
          missedProposals: { count: 0, currentStreak: 0, rate: 0, total: 0 },
          missedAttestations: { count: 0, currentStreak: 0, rate: 0, total: 0 },
          history: mockHistory,
        });

        const result = await sentinel.getValidatorStats(validator, SlotNumber(1), SlotNumber(6));

        expect(result).toEqual({
          validator: {
            address: validator,
            totalSlots: 2,
            missedProposals: { count: 0, currentStreak: 0, rate: 0, total: 0 },
            missedAttestations: { count: 0, currentStreak: 0, rate: 0, total: 0 },
            history: mockHistory,
          },
          allTimeEpochPerformance: mockProvenPerformance,
          lastProcessedSlot: sentinel.getLastProcessedSlot(),
          initialSlot: sentinel.getInitialSlot(),
          slotWindow: 10,
        });
      });

      it('should call computeStatsForValidator with correct parameters', async () => {
        const mockHistory: ValidatorStatusHistory = [{ slot: SlotNumber(5), status: 'checkpoint-mined' }];
        jest.spyOn(store, 'getHistoryBatch').mockResolvedValue([mockHistory]);
        jest.spyOn(store, 'getEpochPerformanceBatch').mockResolvedValue([[]]);
        const computeStatsSpy = jest.spyOn(sentinel, 'computeStatsForValidator').mockReturnValue({
          address: validator,
          totalSlots: 1,
          missedProposals: { count: 0, currentStreak: 0, rate: 0, total: 0 },
          missedAttestations: { count: 0, currentStreak: 0, rate: 0, total: 0 },
          history: mockHistory,
        });

        await sentinel.getValidatorStats(validator, SlotNumber(3), SlotNumber(8));

        expect(computeStatsSpy).toHaveBeenCalledWith(validator.toString(), mockHistory, SlotNumber(3), SlotNumber(8));
      });

      it('should use default slot range when not provided', async () => {
        const mockHistory: ValidatorStatusHistory = [{ slot: SlotNumber(5), status: 'checkpoint-mined' }];
        jest.spyOn(store, 'getHistoryBatch').mockResolvedValue([mockHistory]);
        jest.spyOn(store, 'getEpochPerformanceBatch').mockResolvedValue([[]]);
        const computeStatsSpy = jest.spyOn(sentinel, 'computeStatsForValidator').mockReturnValue({
          address: validator,
          totalSlots: 1,
          missedProposals: { count: 0, currentStreak: 0, rate: 0, total: 0 },
          missedAttestations: { count: 0, currentStreak: 0, rate: 0, total: 0 },
          history: mockHistory,
        });

        await sentinel.getValidatorStats(validator);

        expect(computeStatsSpy).toHaveBeenCalledWith(
          validator.toString(),
          mockHistory,
          SlotNumber(slot - 10),
          SlotNumber(slot),
        );
      });

      it('should not produce negative slot numbers when historyLength exceeds lastProcessedSlot', async () => {
        const mockHistory: ValidatorStatusHistory = [{ slot: SlotNumber(2), status: 'checkpoint-mined' }];
        jest.spyOn(store, 'getHistoryBatch').mockResolvedValue([mockHistory]);
        jest.spyOn(store, 'getEpochPerformanceBatch').mockResolvedValue([[]]);
        jest.spyOn(store, 'getHistoryLength').mockReturnValue(1000); // Large history length

        // Set lastProcessedSlot to a small value
        sentinel.setLastProcessedSlot(SlotNumber(5));

        const computeStatsSpy = jest.spyOn(sentinel, 'computeStatsForValidator').mockReturnValue({
          address: validator,
          totalSlots: 1,
          missedProposals: { count: 0, currentStreak: 0, rate: 0, total: 0 },
          missedAttestations: { count: 0, currentStreak: 0, rate: 0, total: 0 },
          history: mockHistory,
        });

        await sentinel.getValidatorStats(validator);

        // Should use SlotNumber(0) instead of negative value (5 - 1000 = -995)
        expect(computeStatsSpy).toHaveBeenCalledWith(
          validator.toString(),
          mockHistory,
          SlotNumber(0), // Math.max((5 - 1000), 0) = 0
          SlotNumber(5),
        );
      });

      it('should return proven performance data from store', async () => {
        const mockHistory: ValidatorStatusHistory = [{ slot: SlotNumber(1), status: 'checkpoint-mined' }];
        const mockProvenPerformance = [
          { epoch: EpochNumber(5), missed: 3, total: 12 },
          { epoch: EpochNumber(6), missed: 0, total: 15 },
        ];

        jest.spyOn(store, 'getHistoryBatch').mockResolvedValue([mockHistory]);
        const getEpochPerformanceSpy = jest
          .spyOn(store, 'getEpochPerformanceBatch')
          .mockResolvedValue([mockProvenPerformance]);
        jest.spyOn(sentinel, 'computeStatsForValidator').mockReturnValue({
          address: validator,
          totalSlots: 1,
          missedProposals: { count: 0, currentStreak: 0, rate: 0, total: 0 },
          missedAttestations: { count: 0, currentStreak: 0, rate: 0, total: 0 },
          history: mockHistory,
        });

        const result = await sentinel.getValidatorStats(validator);

        expect(getEpochPerformanceSpy).toHaveBeenCalledWith([validator]);
        expect(result?.allTimeEpochPerformance).toEqual(mockProvenPerformance);
      });
    });

    describe('computeStats', () => {
      beforeEach(() => {
        jest.spyOn(store, 'getHistoryLength').mockReturnValue(10);
      });

      it('should not produce negative slot numbers when historyLength exceeds lastProcessedSlot', async () => {
        const validator = EthAddress.random();
        const mockHistories = {
          [validator.toString()]: [{ slot: SlotNumber(2), status: 'checkpoint-mined' as const }],
        };
        jest.spyOn(store, 'getHistories').mockResolvedValue(mockHistories);
        jest.spyOn(store, 'getHistoryLength').mockReturnValue(1000); // Large history length

        // Set lastProcessedSlot to a small value
        sentinel.setLastProcessedSlot(SlotNumber(5));

        const result = await sentinel.computeStats({});

        // The fromSlot should be 0 (Math.max(5 - 1000, 0) = 0), not negative
        expect(result.stats[validator.toString()]).toBeDefined();
        expect(result.lastProcessedSlot).toEqual(SlotNumber(5));

        // Verify the validator stats were computed with the correct slot range
        const validatorStats = result.stats[validator.toString()];
        expect(validatorStats.totalSlots).toBe(1); // Only slot 2 falls in range [0, 5]
      });

      it('should use default fromSlot when lastProcessedSlot minus historyLength is positive', async () => {
        const validator = EthAddress.random();
        const mockHistories = {
          [validator.toString()]: [
            { slot: SlotNumber(95), status: 'checkpoint-mined' as const },
            { slot: SlotNumber(100), status: 'attestation-sent' as const },
          ],
        };
        jest.spyOn(store, 'getHistories').mockResolvedValue(mockHistories);
        jest.spyOn(store, 'getHistoryLength').mockReturnValue(10);

        // Set lastProcessedSlot to a value where subtraction is positive
        sentinel.setLastProcessedSlot(SlotNumber(100));

        const result = await sentinel.computeStats({});

        // The fromSlot should be 90 (100 - 10 = 90)
        expect(result.stats[validator.toString()]).toBeDefined();
        expect(result.lastProcessedSlot).toEqual(SlotNumber(100));

        // Both slots 95 and 100 should be included in range [90, 100]
        const validatorStats = result.stats[validator.toString()];
        expect(validatorStats.totalSlots).toBe(2);
      });
    });
  });

  describe('handleEpochEnd', () => {
    it('calls inactivity watcher with performance data', async () => {
      const epochNumber = EpochNumber(2);
      const validator1 = EthAddress.random();
      const validator2 = EthAddress.random();
      const validator3 = EthAddress.random();
      const [fromSlot, toSlot] = getSlotRangeForEpoch(epochNumber, l1Constants);

      epochCache.getCommittee.mockResolvedValue(
        makeCommitteeLookup({
          committee: [validator1, validator2, validator3],
          seed: 0n,
          epoch: epochNumber,
          isEscapeHatchOpen: false,
        }),
      );

      const statsResult: ValidatorsStats = {
        stats: {
          // Validator 1 missed 1 attestation only, we won't slash them
          [validator1.toString()]: {
            address: validator1,
            totalSlots: l1Constants.epochDuration,
            missedProposals: { count: 0, currentStreak: 0, rate: 0, total: 0 },
            missedAttestations: { count: 1, currentStreak: 0, rate: 1 / 8, total: 8 },
            history: [],
          },
          // Validator 2 missed 7 out of 8, we will slash them
          [validator2.toString()]: {
            address: validator2,
            totalSlots: l1Constants.epochDuration,
            missedProposals: { count: 0, currentStreak: 0, rate: 0, total: 0 },
            missedAttestations: { count: 7, currentStreak: 3, rate: 7 / 8, total: 8 },
            history: [],
          },
          // Validator 3 missed 4 attestations out of 4, so we will slash them even though the epoch has 8 slots
          // This difference happens because we don't count attestations for a slot where there was no proposal
          [validator3.toString()]: {
            address: validator3,
            totalSlots: l1Constants.epochDuration,
            missedProposals: { count: 0, currentStreak: 0, rate: 0, total: 0 },
            missedAttestations: { count: 4, currentStreak: 4, rate: 4 / 4, total: 4 },
            history: [],
          },
        },
        lastProcessedSlot: SlotNumber(toSlot),
        initialSlot: SlotNumber(0),
        slotWindow: 15,
      };
      const computeStatsSpy = jest.spyOn(sentinel, 'computeStats').mockResolvedValue(statsResult);
      const emitSpy = jest.spyOn(sentinel, 'emit');

      await sentinel.handleEpochEnd(epochNumber);

      expect(computeStatsSpy).toHaveBeenCalledWith({
        fromSlot,
        toSlot,
        validators: [validator1, validator2, validator3],
      });
      const makeInactivitySlash = (validator: EthAddress): WantToSlashArgs => ({
        validator,
        amount: config.slashInactivityPenalty,
        offenseType: OffenseType.INACTIVITY,
        epochOrSlot: BigInt(epochNumber),
      });

      expect(emitSpy).toHaveBeenCalledTimes(1);
      expect(emitSpy).toHaveBeenCalledWith(WANT_TO_SLASH_EVENT, [
        makeInactivitySlash(validator2),
        makeInactivitySlash(validator3),
      ]);
    });
  });

  describe('escape hatch', () => {
    it('processSlot skips tracking when escape hatch is open', async () => {
      const validator1 = EthAddress.random();
      const validator2 = EthAddress.random();
      const committee = [validator1, validator2];

      epochCache.getCommittee.mockResolvedValue(
        makeCommitteeLookup({
          committee,
          seed: 0n,
          epoch,
          isEscapeHatchOpen: true,
        }),
      );

      const updateSpy = jest.spyOn(store, 'updateValidators');

      await sentinel.doProcessSlot(slot);

      // Should NOT have called updateValidators since escape hatch is open
      expect(updateSpy).not.toHaveBeenCalled();
      // But lastProcessedSlot should still advance
      expect(sentinel.getLastProcessedSlot()).toEqual(slot);
    });

    it.each([
      ['open', []],
      ['none', undefined],
    ] as const)('processSlot skips tracking but advances when the committee is %s', async (_, committee) => {
      epochCache.getCommittee.mockResolvedValue(
        makeCommitteeLookup({ committee: committee && [...committee], epoch, isEscapeHatchOpen: false }),
      );
      const updateSpy = jest.spyOn(store, 'updateValidators');

      await sentinel.doProcessSlot(slot);

      expect(updateSpy).not.toHaveBeenCalled();
      expect(sentinel.getLastProcessedSlot()).toEqual(slot);
    });

    it('processSlot throws without advancing when the committee is not stable, so the slot is retried', async () => {
      epochCache.getCommittee.mockResolvedValue(makeUnstableCommittee(epoch, 100n));
      const lastProcessedSlot = sentinel.getLastProcessedSlot();

      await expect(sentinel.doProcessSlot(slot)).rejects.toThrow(CommitteeNotStableError);
      expect(sentinel.getLastProcessedSlot()).toEqual(lastProcessedSlot);
    });

    it('processSlot tracks normally when escape hatch is closed', async () => {
      const signers = times(4, Secp256k1Signer.random);
      const validators = signers.map(s => s.address);
      const committee = [...validators];

      epochCache.getCommittee.mockResolvedValue(
        makeCommitteeLookup({
          committee,
          seed: 0n,
          epoch,
          isEscapeHatchOpen: false,
        }),
      );
      epochCache.computeProposerIndex.mockReturnValue(0n);
      p2p.getCheckpointAttestationsForSlot.mockResolvedValue([]);

      const updateSpy = jest.spyOn(store, 'updateValidators');

      await sentinel.doProcessSlot(slot);

      // Should have called updateValidators since escape hatch is closed
      expect(updateSpy).toHaveBeenCalled();
      expect(sentinel.getLastProcessedSlot()).toEqual(slot);
    });

    it('handleEpochEnd skips epoch performance when escape hatch is open', async () => {
      const epochNumber = EpochNumber(2);
      const validator1 = EthAddress.random();

      epochCache.getCommittee.mockResolvedValue(
        makeCommitteeLookup({
          committee: [validator1],
          seed: 0n,
          epoch: epochNumber,
          isEscapeHatchOpen: true,
        }),
      );

      const emitSpy = jest.spyOn(sentinel, 'emit');
      const updateEpochSpy = jest.spyOn(store, 'updateEpochPerformance');

      await sentinel.handleEpochEnd(epochNumber);

      // Should have stored empty performance (no offenses during escape hatch)
      expect(updateEpochSpy).toHaveBeenCalledWith(epochNumber, {});
      // Should NOT have emitted any slash events
      expect(emitSpy).not.toHaveBeenCalled();
    });
  });

  describe('consecutive epoch inactivity', () => {
    let validator1: EthAddress;
    let validator2: EthAddress;

    beforeEach(() => {
      validator1 = EthAddress.random();
      validator2 = EthAddress.random();
    });

    describe('checkConsecutiveInactivity', () => {
      it('should return true when validator has required consecutive epochs of inactivity', async () => {
        // Mock performance data: validator inactive for 3 consecutive epochs
        const mockPerformance = [
          { epoch: EpochNumber(5), missed: 8, total: 10 }, // 80% missed (inactive)
          { epoch: EpochNumber(4), missed: 9, total: 10 }, // 90% missed (inactive)
          { epoch: EpochNumber(3), missed: 8, total: 10 }, // 80% missed (inactive)
          { epoch: EpochNumber(2), missed: 5, total: 10 }, // 50% missed (active)
        ];

        jest.spyOn(store, 'getEpochPerformance').mockResolvedValue(mockPerformance);

        const result = await sentinel.checkPastInactivity(validator1, EpochNumber(6), 3);

        expect(result).toBe(true);
      });

      it('should return false when validator has not been inactive for required consecutive epochs', async () => {
        // Mock performance data: validator active in middle epoch
        const mockPerformance = [
          { epoch: EpochNumber(5), missed: 8, total: 10 }, // 80% missed (inactive)
          { epoch: EpochNumber(4), missed: 5, total: 10 }, // 50% missed (active)
          { epoch: EpochNumber(3), missed: 8, total: 10 }, // 80% missed (inactive)
          { epoch: EpochNumber(2), missed: 5, total: 10 }, // 50% missed (active)
        ];

        jest.spyOn(store, 'getEpochPerformance').mockResolvedValue(mockPerformance);

        const result = await sentinel.checkPastInactivity(validator1, EpochNumber(6), 3);

        expect(result).toBe(false);
      });

      it('should return false when insufficient historical data', async () => {
        // Mock performance data: only 2 epochs available, but need 3
        const mockPerformance = [
          { epoch: EpochNumber(5), missed: 8, total: 10 }, // 80% missed (inactive)
          { epoch: EpochNumber(4), missed: 9, total: 10 }, // 90% missed (inactive)
        ];

        jest.spyOn(store, 'getEpochPerformance').mockResolvedValue(mockPerformance);

        const result = await sentinel.checkPastInactivity(validator1, EpochNumber(6), 3);

        expect(result).toBe(false);
      });

      it('should return false on first inactive epoch', async () => {
        const mockPerformance = [
          { epoch: EpochNumber(5), missed: 8, total: 10 }, // 80% missed (inactive)
          { epoch: EpochNumber(4), missed: 9, total: 10 }, // 90% missed (inactive)
        ];

        jest.spyOn(store, 'getEpochPerformance').mockResolvedValue(mockPerformance);

        // We are checking at epoch 4, so no past epochs
        const result = await sentinel.checkPastInactivity(validator1, EpochNumber(4), 2);

        expect(result).toBe(false);
      });

      it('should return true when there is a gap in epochs since validators are not chosen for every committee', async () => {
        // Mock performance data: gap in epoch 4
        const mockPerformance = [
          { epoch: EpochNumber(5), missed: 8, total: 10 }, // 80% missed (inactive)
          { epoch: EpochNumber(3), missed: 8, total: 10 }, // 80% missed (inactive) - missing epoch 4
          { epoch: EpochNumber(2), missed: 8, total: 10 }, // 80% missed (inactive)
        ];

        jest.spyOn(store, 'getEpochPerformance').mockResolvedValue(mockPerformance);

        const result = await sentinel.checkPastInactivity(validator1, EpochNumber(6), 3);

        expect(result).toBe(true);
      });

      it('should work with threshold of 0 used when there are no past epochs to inspect', async () => {
        jest.spyOn(store, 'getEpochPerformance').mockResolvedValue([]);
        const result = await sentinel.checkPastInactivity(validator1, EpochNumber(6), 0);
        expect(result).toBe(true);
      });

      it('should only consider past epochs', async () => {
        // Mock performance data: validator inactive for 3 consecutive epochs
        const mockPerformance = [
          { epoch: EpochNumber(5), missed: 8, total: 10 }, // 80% missed (inactive)
          { epoch: EpochNumber(4), missed: 9, total: 10 }, // 90% missed (inactive)
          { epoch: EpochNumber(3), missed: 8, total: 10 }, // 80% missed (inactive)
          { epoch: EpochNumber(2), missed: 5, total: 10 }, // 50% missed (active)
        ];

        jest.spyOn(store, 'getEpochPerformance').mockResolvedValue(mockPerformance);

        // Query on epoch 5, so we only consider past ones and don't get to threshold
        const result = await sentinel.checkPastInactivity(validator1, EpochNumber(5), 3);

        expect(result).toBe(false);
      });

      it('should not divide by zero when an epoch has total 0 (treat as not inactive)', async () => {
        const mockPerformance = [
          { epoch: EpochNumber(5), missed: 8, total: 10 }, // 80% missed (inactive)
          { epoch: EpochNumber(4), missed: 8, total: 0 }, // total 0 -> guard: do not divide; treat as not inactive
          { epoch: EpochNumber(3), missed: 8, total: 10 }, // 80% missed (inactive)
        ];

        jest.spyOn(store, 'getEpochPerformance').mockResolvedValue(mockPerformance);

        const result = await sentinel.checkPastInactivity(validator1, EpochNumber(6), 3);

        // Epoch 4 has total 0 so it must not count as inactive; we don't have 3 consecutive inactive epochs
        expect(result).toBe(false);
      });
    });

    describe('handleEpochPerformance with consecutive epochs', () => {
      it('should slash validators only after consecutive epoch failures', async () => {
        // Update config to require 2 consecutive epochs
        sentinel.updateConfig({ slashInactivityConsecutiveEpochThreshold: 2 });

        // Mock performance data for two validators
        jest.spyOn(store, 'getEpochPerformance').mockImplementation(validator => {
          if (validator.equals(validator1)) {
            // Validator1: inactive for 2+ consecutive epochs - should be slashed
            return Promise.resolve([
              { epoch: EpochNumber(5), missed: 8, total: 10 }, // 80% missed (inactive)
              { epoch: EpochNumber(4), missed: 9, total: 10 }, // 90% missed (inactive)
              { epoch: EpochNumber(3), missed: 5, total: 10 }, // 50% missed (active)
            ]);
          } else {
            // Validator2: inactive only in current epoch - should NOT be slashed
            return Promise.resolve([
              { epoch: EpochNumber(5), missed: 8, total: 10 }, // 80% missed (inactive)
              { epoch: EpochNumber(4), missed: 5, total: 10 }, // 50% missed (active)
              { epoch: EpochNumber(3), missed: 5, total: 10 }, // 50% missed (active)
            ]);
          }
        });

        const emitSpy = jest.spyOn(sentinel, 'emit');

        // Current epoch performance: both validators are inactive
        const currentEpochPerformance = {
          [validator1.toString()]: { missed: 8, total: 10 }, // 80% missed
          [validator2.toString()]: { missed: 8, total: 10 }, // 80% missed
        };

        await sentinel.handleEpochPerformance(EpochNumber(5), currentEpochPerformance);

        // Should only slash validator1 (2 consecutive epochs), not validator2 (1 epoch)
        expect(emitSpy).toHaveBeenCalledWith(WANT_TO_SLASH_EVENT, [
          {
            validator: validator1,
            amount: config.slashInactivityPenalty,
            offenseType: OffenseType.INACTIVITY,
            epochOrSlot: 5n,
          },
        ]);
      });

      it('emits zero-amount inactivity offenses when the penalty is zero', async () => {
        sentinel.updateConfig({ slashInactivityPenalty: 0n, slashInactivityConsecutiveEpochThreshold: 1 });
        const emitSpy = jest.spyOn(sentinel, 'emit');

        await sentinel.handleEpochPerformance(EpochNumber(5), {
          [validator1.toString()]: { missed: 8, total: 10 },
        });

        expect(emitSpy).toHaveBeenCalledWith(WANT_TO_SLASH_EVENT, [
          {
            validator: validator1,
            amount: 0n,
            offenseType: OffenseType.INACTIVITY,
            epochOrSlot: 5n,
          },
        ]);
      });

      it('should not slash when no validators meet consecutive threshold', async () => {
        // Update config to require 3 consecutive epochs
        sentinel.updateConfig({ slashInactivityConsecutiveEpochThreshold: 3 });

        // Mock performance data: validators only inactive for 2 epochs
        jest.spyOn(store, 'getEpochPerformance').mockResolvedValue([
          { epoch: EpochNumber(5), missed: 8, total: 10 }, // 80% missed (inactive)
          { epoch: EpochNumber(4), missed: 9, total: 10 }, // 90% missed (inactive)
          { epoch: EpochNumber(3), missed: 5, total: 10 }, // 50% missed (active)
        ]);

        const emitSpy = jest.spyOn(sentinel, 'emit');

        const currentEpochPerformance = {
          [validator1.toString()]: { missed: 8, total: 10 }, // 80% missed
        };

        await sentinel.handleEpochPerformance(EpochNumber(5), currentEpochPerformance);

        // Should not emit any slash events
        expect(emitSpy).not.toHaveBeenCalledWith(WANT_TO_SLASH_EVENT, expect.anything());
      });
    });
  });
});

class TestSentinel extends Sentinel {
  public override init() {
    this.initialSlot = this.epochCache.getEpochAndSlotNow().slot;
    return Promise.resolve();
  }

  /** Invokes the production Sentinel.init() so tests can assert its initialSlot logic. */
  public callProductionInit() {
    return super.init();
  }

  public override getSlotActivity(slot: SlotNumber, epoch: EpochNumber, proposer: EthAddress, committee: EthAddress[]) {
    return super.getSlotActivity(slot, epoch, proposer, committee);
  }

  public override computeStatsForValidator(
    address: `0x${string}`,
    history: ValidatorStatusHistory,
    fromSlot?: SlotNumber,
    toSlot?: SlotNumber,
  ): ValidatorStats {
    return super.computeStatsForValidator(address, history, fromSlot, toSlot);
  }

  public override handleEpochEnd(epoch: EpochNumber) {
    return super.handleEpochEnd(epoch);
  }

  public override computeStats(opts?: { fromSlot?: SlotNumber; toSlot?: SlotNumber }) {
    return super.computeStats(opts);
  }

  public doUpdateValidators(slot: SlotNumber, stats: Record<`0x${string}`, ValidatorStatusInSlot | undefined>) {
    return super.updateValidators(slot, stats);
  }

  public override handleEpochPerformance(epoch: EpochNumber, performance: ValidatorsEpochPerformance) {
    return super.handleEpochPerformance(epoch, performance);
  }

  public override getValidatorStats(validatorAddress: EthAddress, fromSlot?: SlotNumber, toSlot?: SlotNumber) {
    return super.getValidatorStats(validatorAddress, fromSlot, toSlot);
  }

  public getLastProcessedSlot() {
    return this.lastProcessedSlot;
  }

  public setLastProcessedSlot(slot: SlotNumber) {
    this.lastProcessedSlot = slot;
  }

  public getInitialSlot() {
    return this.initialSlot;
  }

  public override checkPastInactivity(
    validator: EthAddress,
    currentEpoch: EpochNumber,
    requiredConsecutiveEpochs: number,
  ) {
    return super.checkPastInactivity(validator, currentEpoch, requiredConsecutiveEpochs);
  }

  public doProcessSlot(slot: SlotNumber) {
    return super.processSlot(slot);
  }
}
