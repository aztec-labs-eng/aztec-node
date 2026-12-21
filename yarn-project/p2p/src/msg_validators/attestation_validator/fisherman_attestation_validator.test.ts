import type { EpochCacheInterface } from '@aztec-labs/epoch-cache';
import { makeMembershipLookup, makeProposerLookup } from '@aztec-labs/epoch-cache/test';
import { EpochNumber, SlotNumber } from '@aztec-labs/foundation/branded-types';
import { Secp256k1Signer } from '@aztec-labs/foundation/crypto/secp256k1-signer';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EmptyL1RollupConstants } from '@aztec-labs/stdlib/epoch-helpers';
import { PeerErrorSeverity } from '@aztec-labs/stdlib/p2p';
import { CheckpointHeader } from '@aztec-labs/stdlib/rollup';
import {
  TEST_COORDINATION_SIGNATURE_CONTEXT,
  makeBlockHeader,
  makeCheckpointAttestation,
  makeCheckpointHeader,
  makeCheckpointProposal,
} from '@aztec-labs/stdlib/testing';
import { ConsensusTimetable } from '@aztec-labs/stdlib/timetable';
import { getTelemetryClient } from '@aztec-labs/telemetry-client';
import { type MockProxy, mock } from 'jest-mock-extended';

import type { AttestationPool } from '../../mem_pools/attestation_pool/attestation_pool.js';
import { FishermanAttestationValidator } from './fisherman_attestation_validator.js';

/** Builds a multi-block timetable (S=72, E=12, D=6) matching the test's mocked l1 constants. */
function makeTimetable() {
  return new ConsensusTimetable({
    l1Constants: { l1GenesisTime: 0n, slotDuration: 72, ethereumSlotDuration: 12 },
    blockDuration: 6,
  });
}

describe('FishermanAttestationValidator', () => {
  let epochCache: MockProxy<EpochCacheInterface>;
  let attestationPool: MockProxy<AttestationPool>;
  let validator: FishermanAttestationValidator;
  let proposer: Secp256k1Signer;
  let attester: Secp256k1Signer;

  beforeEach(() => {
    epochCache = mock<EpochCacheInterface>();
    epochCache.getL1Constants.mockReturnValue({
      ...EmptyL1RollupConstants,
      l1GenesisTime: 0n,
      slotDuration: 72,
      ethereumSlotDuration: 12,
    });
    attestationPool = mock<AttestationPool>();
    validator = new FishermanAttestationValidator(epochCache, makeTimetable(), attestationPool, getTelemetryClient(), {
      signatureContext: TEST_COORDINATION_SIGNATURE_CONTEXT,
      clockDisparityMs: 500,
    });
    // Default now sits inside slot 100's attestation window [7116, 7248]s, so slot-100 attestations pass
    // the receive-window gate and reach committee/payload checks. The slot-97 test overrides this.
    epochCache.getEpochAndSlotNow.mockReturnValue({
      epoch: EpochNumber(1),
      slot: SlotNumber(100),
      ts: 7150n,
      nowMs: 7150_000n,
    });
    proposer = Secp256k1Signer.random();
    attester = Secp256k1Signer.random();
  });

  describe('base validation', () => {
    it('ignores an attestation outside its receive window (no relayer penalty)', async () => {
      const header = CheckpointHeader.random({ slotNumber: SlotNumber(97) });
      const mockAttestation = makeCheckpointAttestation({
        header,
        attesterSigner: attester,
        proposerSigner: proposer,
      });

      epochCache.getTargetAndNextSlot.mockReturnValue({
        targetSlot: SlotNumber(98),
        nextSlot: SlotNumber(99),
      });
      epochCache.getTargetSlot.mockReturnValue(SlotNumber(98));
      epochCache.getEpochAndSlotNow.mockReturnValue({
        epoch: EpochNumber(1),
        slot: SlotNumber(98),
        ts: 7033n,
        nowMs: 7033_000n, // past slot 97's attestation deadline (7032s) + disparity
      });
      epochCache.lookupMembership.mockResolvedValue(makeMembershipLookup(true));

      const result = await validator.validate(mockAttestation);
      expect(result).toEqual({ result: 'ignore' });

      // Should not check attestation pool if base validation fails
      expect(attestationPool.getCheckpointProposal).not.toHaveBeenCalled();
      // Should not try to resolve proposers if base validation fails
      expect(epochCache.lookupProposer).not.toHaveBeenCalled();
    });

    it('returns high tolerance error if attester is not in committee', async () => {
      const mockAttestation = makeCheckpointAttestation({
        header: CheckpointHeader.random({ slotNumber: SlotNumber(100) }),
        attesterSigner: attester,
        proposerSigner: proposer,
      });

      epochCache.getTargetAndNextSlot.mockReturnValue({
        targetSlot: SlotNumber(100),
        nextSlot: SlotNumber(101),
      });
      epochCache.lookupProposer.mockResolvedValue(makeProposerLookup(proposer.address));
      epochCache.lookupMembership.mockResolvedValue(makeMembershipLookup(false));

      const result = await validator.validate(mockAttestation);
      expect(result).toEqual({ result: 'reject', severity: PeerErrorSeverity.HighToleranceError });

      // Should not check attestation pool if base validation fails
      expect(attestationPool.getCheckpointProposal).not.toHaveBeenCalled();
    });

    it('returns high tolerance error if proposer signature is invalid', async () => {
      const wrongProposer = Secp256k1Signer.random();
      const mockAttestation = makeCheckpointAttestation({
        header: CheckpointHeader.random({ slotNumber: SlotNumber(100) }),
        attesterSigner: attester,
        proposerSigner: wrongProposer,
      });

      epochCache.getTargetAndNextSlot.mockReturnValue({
        targetSlot: SlotNumber(100),
        nextSlot: SlotNumber(101),
      });
      epochCache.lookupProposer.mockResolvedValue(makeProposerLookup(proposer.address));
      epochCache.lookupMembership.mockResolvedValue(makeMembershipLookup(true));

      const result = await validator.validate(mockAttestation);
      expect(result).toEqual({ result: 'reject', severity: PeerErrorSeverity.HighToleranceError });

      // Should not check attestation pool if base validation fails
      expect(attestationPool.getCheckpointProposal).not.toHaveBeenCalled();
    });
  });

  describe('fisherman payload validation', () => {
    beforeEach(() => {
      epochCache.getTargetAndNextSlot.mockReturnValue({
        targetSlot: SlotNumber(100),
        nextSlot: SlotNumber(101),
      });
      epochCache.lookupMembership.mockResolvedValue(makeMembershipLookup(true));
      epochCache.lookupProposer.mockResolvedValue(makeProposerLookup(proposer.address));
    });

    it('returns accept if attestation payload matches proposal payload', async () => {
      const checkpointHeader = makeCheckpointHeader(1, { slotNumber: SlotNumber(100) });
      const blockHeader = makeBlockHeader(1);
      const archive = Fr.random();
      const mockAttestation = makeCheckpointAttestation({
        header: checkpointHeader,
        attesterSigner: attester,
        proposerSigner: proposer,
        archive,
      });

      const mockProposal = await makeCheckpointProposal({
        checkpointHeader,
        signer: proposer,
        archiveRoot: archive,
        lastBlock: { blockHeader },
      });

      attestationPool.getCheckpointProposal.mockResolvedValue(mockProposal);

      const result = await validator.validate(mockAttestation);
      expect(result).toEqual({ result: 'accept' });

      expect(attestationPool.getCheckpointProposal).toHaveBeenCalledWith(mockAttestation.payload.header.slotNumber);
    });

    it('ignores (does not penalize the relayer) if attestation payload does not match proposal payload', async () => {
      const checkpointHeader1 = makeCheckpointHeader(1, { slotNumber: SlotNumber(100) });
      const checkpointHeader2 = makeCheckpointHeader(2, { slotNumber: SlotNumber(100) });
      const blockHeader2 = makeBlockHeader(2);

      const mockAttestation = makeCheckpointAttestation({
        header: checkpointHeader1,
        attesterSigner: attester,
        proposerSigner: proposer,
      });

      const mockProposal = await makeCheckpointProposal({
        checkpointHeader: checkpointHeader2,
        signer: proposer,
        lastBlock: { blockHeader: blockHeader2 },
      });

      attestationPool.getCheckpointProposal.mockResolvedValue(mockProposal);

      const result = await validator.validate(mockAttestation);
      expect(result).toEqual({ result: 'ignore' });

      expect(attestationPool.getCheckpointProposal).toHaveBeenCalledWith(mockAttestation.payload.header.slotNumber);
    });

    it('returns accept if proposal is not found yet (attestation arrived before proposal)', async () => {
      const checkpointHeader = makeCheckpointHeader(1, { slotNumber: SlotNumber(100) });
      const mockAttestation = makeCheckpointAttestation({
        header: checkpointHeader,
        attesterSigner: attester,
        proposerSigner: proposer,
      });

      attestationPool.getCheckpointProposal.mockResolvedValue(undefined);

      const result = await validator.validate(mockAttestation);
      expect(result).toEqual({ result: 'accept' });

      expect(attestationPool.getCheckpointProposal).toHaveBeenCalledWith(mockAttestation.payload.header.slotNumber);
    });

    it('detects payload mismatch with different archive roots', async () => {
      const checkpointHeader = makeCheckpointHeader(1, { slotNumber: SlotNumber(100) });
      const blockHeader = makeBlockHeader(1);
      const mockAttestation = makeCheckpointAttestation({
        header: checkpointHeader,
        attesterSigner: attester,
        proposerSigner: proposer,
      });

      const mockProposal = await makeCheckpointProposal({
        checkpointHeader,
        signer: proposer,
        archiveRoot: Fr.random(),
        lastBlock: { blockHeader },
      });

      attestationPool.getCheckpointProposal.mockResolvedValue(mockProposal);

      const result = await validator.validate(mockAttestation);
      expect(result).toEqual({ result: 'ignore' });
    });

    it('detects payload mismatch with different header hash', async () => {
      const checkpointHeader1 = makeCheckpointHeader(1, { slotNumber: SlotNumber(100) });
      const checkpointHeader2 = makeCheckpointHeader(2, { slotNumber: SlotNumber(100) });
      const blockHeader2 = makeBlockHeader(2);

      const mockAttestation = makeCheckpointAttestation({
        header: checkpointHeader1,
        attesterSigner: attester,
        proposerSigner: proposer,
      });

      const mockProposal = await makeCheckpointProposal({
        checkpointHeader: checkpointHeader2,
        signer: proposer,
        lastBlock: { blockHeader: blockHeader2 },
      });

      attestationPool.getCheckpointProposal.mockResolvedValue(mockProposal);

      const result = await validator.validate(mockAttestation);
      expect(result).toEqual({ result: 'ignore' });
    });
  });

  describe('edge cases', () => {
    beforeEach(() => {
      epochCache.getTargetAndNextSlot.mockReturnValue({
        targetSlot: SlotNumber(100),
        nextSlot: SlotNumber(101),
      });
      epochCache.lookupMembership.mockResolvedValue(makeMembershipLookup(true));
      epochCache.lookupProposer.mockResolvedValue(makeProposerLookup(proposer.address));
    });

    it('handles attestation pool errors gracefully', async () => {
      const checkpointHeader = makeCheckpointHeader(1, { slotNumber: SlotNumber(100) });
      const mockAttestation = makeCheckpointAttestation({
        header: checkpointHeader,
        attesterSigner: attester,
        proposerSigner: proposer,
      });

      attestationPool.getCheckpointProposal.mockRejectedValue(new Error('Pool error'));

      await expect(validator.validate(mockAttestation)).rejects.toThrow('Pool error');
    });
  });
});
