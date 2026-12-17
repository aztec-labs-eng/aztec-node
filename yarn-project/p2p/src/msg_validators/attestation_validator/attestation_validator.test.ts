import type { EpochCacheInterface } from '@aztec-labs/epoch-cache';
import { makeMembershipLookup, makeProposerLookup, makeUnstableCommittee } from '@aztec-labs/epoch-cache/test';
import { EpochNumber, SlotNumber } from '@aztec-labs/foundation/branded-types';
import { Secp256k1Signer } from '@aztec-labs/foundation/crypto/secp256k1-signer';
import { EmptyL1RollupConstants } from '@aztec-labs/stdlib/epoch-helpers';
import { type CheckpointAttestation, PeerErrorSeverity } from '@aztec-labs/stdlib/p2p';
import { CheckpointHeader } from '@aztec-labs/stdlib/rollup';
import { TEST_COORDINATION_SIGNATURE_CONTEXT, makeCheckpointAttestation } from '@aztec-labs/stdlib/testing';
import { ConsensusTimetable } from '@aztec-labs/stdlib/timetable';
import { type MockProxy, mock } from 'jest-mock-extended';

import { CheckpointAttestationValidator } from './attestation_validator.js';

/** Clock-disparity tolerance (ms) the validator is configured with in these tests. */
const TEST_CLOCK_DISPARITY_MS = 500;

/** Builds a multi-block timetable (S=72, E=12, D=6) matching the test's mocked l1 constants. */
function makeTimetable() {
  return new ConsensusTimetable({
    l1Constants: { l1GenesisTime: 0n, slotDuration: 72, ethereumSlotDuration: 12 },
    blockDuration: 6,
  });
}

describe('CheckpointAttestationValidator', () => {
  let epochCache: MockProxy<EpochCacheInterface>;
  let validator: CheckpointAttestationValidator;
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
    validator = new CheckpointAttestationValidator(epochCache, makeTimetable(), {
      signatureContext: TEST_COORDINATION_SIGNATURE_CONTEXT,
      clockDisparityMs: TEST_CLOCK_DISPARITY_MS,
    });
    proposer = Secp256k1Signer.random();
    attester = Secp256k1Signer.random();
  });

  it('rejects foreign signature context with low tolerance error', async () => {
    const mockAttestation = makeCheckpointAttestation({
      attesterSigner: attester,
      proposerSigner: proposer,
      signatureContext: {
        ...TEST_COORDINATION_SIGNATURE_CONTEXT,
        chainId: TEST_COORDINATION_SIGNATURE_CONTEXT.chainId + 1,
      },
    });

    const result = await validator.validate(mockAttestation);
    expect(result).toEqual({ result: 'reject', severity: PeerErrorSeverity.LowToleranceError });
  });

  it('ignores a slot outside its receive window without penalty', async () => {
    // Attestation for slot 97 (target 98). Slot 97 attestation deadline = 97*72 + 48 = 7032s; set now
    // just past it so the message falls outside its liberal receive window.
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
  });

  it('accepts a previous-slot attestation that is still within its receive window', async () => {
    // Attestation for slot 97 (target 98). Slot 97 build frame opens at 97*72 - 84 = 6900s; now is
    // shortly after, well within slot 97's liberal attestation window, so it falls through and accepts.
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
      ts: 6905n,
      nowMs: 6905_000n, // within slot 97's window [6900, 7032]
    });
    epochCache.lookupMembership.mockResolvedValue(makeMembershipLookup(true));
    epochCache.lookupProposer.mockResolvedValue(makeProposerLookup(proposer.address));

    const result = await validator.validate(mockAttestation);
    expect(result).toEqual({ result: 'accept' });
  });

  it('accepts attestation for current slot inside the straggler window', async () => {
    // Attestation is for slot 98 (current wallclock slot), but targetSlot is 99 (pipelining). Slot 98's
    // liberal attestation window is [98*72-84, 98*72+48] = [6972, 7104]s; now sits comfortably inside.
    const header = CheckpointHeader.random({ slotNumber: SlotNumber(98) });
    const mockAttestation = makeCheckpointAttestation({
      header,
      attesterSigner: attester,
      proposerSigner: proposer,
    });

    epochCache.getTargetAndNextSlot.mockReturnValue({
      targetSlot: SlotNumber(99),
      nextSlot: SlotNumber(100),
    });
    epochCache.getSlotNow.mockReturnValue(SlotNumber(98));
    epochCache.getEpochAndSlotNow.mockReturnValue({
      epoch: EpochNumber(1),
      slot: SlotNumber(98),
      ts: 6980n,
      nowMs: 6980_000n, // within slot 98's window [6972, 7104]
    });
    epochCache.lookupMembership.mockResolvedValue(makeMembershipLookup(true));
    epochCache.lookupProposer.mockResolvedValue(makeProposerLookup(proposer.address));

    const result = await validator.validate(mockAttestation);
    expect(result).toEqual({ result: 'accept' });
  });

  it('accepts attestation arriving well into the target slot (liberal window)', async () => {
    // Slot 98 attestation; now is 30s past target_slot_start(98)=7056 ⇒ 7086s, still within [6972, 7104].
    const header = CheckpointHeader.random({ slotNumber: SlotNumber(98) });
    const mockAttestation = makeCheckpointAttestation({
      header,
      attesterSigner: attester,
      proposerSigner: proposer,
    });

    epochCache.getTargetAndNextSlot.mockReturnValue({
      targetSlot: SlotNumber(99),
      nextSlot: SlotNumber(100),
    });
    epochCache.getSlotNow.mockReturnValue(SlotNumber(98));
    epochCache.getEpochAndSlotNow.mockReturnValue({
      epoch: EpochNumber(1),
      slot: SlotNumber(98),
      ts: 7086n,
      nowMs: 7086_000n,
    });
    epochCache.lookupMembership.mockResolvedValue(makeMembershipLookup(true));
    epochCache.lookupProposer.mockResolvedValue(makeProposerLookup(proposer.address));

    const result = await validator.validate(mockAttestation);
    expect(result).toEqual({ result: 'accept' });
  });

  it('ignores an attestation for the current slot past the straggler window', async () => {
    // Slot 98 attestation; now is past slot 98's attestation deadline (7104s) + disparity.
    const header = CheckpointHeader.random({ slotNumber: SlotNumber(98) });
    const mockAttestation = makeCheckpointAttestation({
      header,
      attesterSigner: attester,
      proposerSigner: proposer,
    });

    epochCache.getTargetAndNextSlot.mockReturnValue({
      targetSlot: SlotNumber(99),
      nextSlot: SlotNumber(100),
    });
    epochCache.getTargetSlot.mockReturnValue(SlotNumber(99));
    epochCache.getSlotNow.mockReturnValue(SlotNumber(98));
    epochCache.getEpochAndSlotNow.mockReturnValue({
      epoch: EpochNumber(1),
      slot: SlotNumber(98),
      ts: 7105n,
      nowMs: 7105_000n, // past slot 98's attestation deadline (7104s) + disparity
    });
    epochCache.lookupMembership.mockResolvedValue(makeMembershipLookup(true));

    const result = await validator.validate(mockAttestation);
    expect(result).toEqual({ result: 'ignore' });
  });

  it('returns high tolerance error if attester is not in committee', async () => {
    const header = CheckpointHeader.random({ slotNumber: SlotNumber(100) });
    const mockAttestation = makeCheckpointAttestation({
      header,
      attesterSigner: attester,
      proposerSigner: proposer,
    });

    epochCache.getTargetAndNextSlot.mockReturnValue({
      targetSlot: SlotNumber(100),
      nextSlot: SlotNumber(101),
    });
    // Slot 100 attestation window [7116, 7248]s; now inside so the committee check is reached.
    epochCache.getEpochAndSlotNow.mockReturnValue({
      epoch: EpochNumber(1),
      slot: SlotNumber(100),
      ts: 7150n,
      nowMs: 7150_000n,
    });
    epochCache.lookupMembership.mockResolvedValue(makeMembershipLookup(false));

    const result = await validator.validate(mockAttestation);
    expect(result).toEqual({ result: 'reject', severity: PeerErrorSeverity.HighToleranceError });
  });

  it('returns accept if checkpoint attestation is valid (current slot)', async () => {
    const header = CheckpointHeader.random({ slotNumber: SlotNumber(100) });
    const mockAttestation = makeCheckpointAttestation({
      header,
      attesterSigner: attester,
      proposerSigner: proposer,
    });

    epochCache.getTargetAndNextSlot.mockReturnValue({
      targetSlot: SlotNumber(100),
      nextSlot: SlotNumber(101),
    });
    // Slot 100 attestation window [7116, 7248]s; now sits inside it.
    epochCache.getEpochAndSlotNow.mockReturnValue({
      epoch: EpochNumber(1),
      slot: SlotNumber(100),
      ts: 7150n,
      nowMs: 7150_000n,
    });
    epochCache.lookupMembership.mockResolvedValue(makeMembershipLookup(true));
    epochCache.lookupProposer.mockResolvedValue(makeProposerLookup(proposer.address));

    const result = await validator.validate(mockAttestation);
    expect(result).toEqual({ result: 'accept' });
  });

  it('returns accept if checkpoint attestation is valid (next slot)', async () => {
    const header = CheckpointHeader.random({ slotNumber: SlotNumber(101) });
    const mockAttestation = makeCheckpointAttestation({
      header,
      attesterSigner: attester,
      proposerSigner: proposer,
    });

    epochCache.getTargetAndNextSlot.mockReturnValue({
      targetSlot: SlotNumber(100),
      nextSlot: SlotNumber(101),
    });
    // Slot 101 attestation window [7188, 7320]s; now sits inside it.
    epochCache.getEpochAndSlotNow.mockReturnValue({
      epoch: EpochNumber(1),
      slot: SlotNumber(101),
      ts: 7250n,
      nowMs: 7250_000n,
    });
    epochCache.lookupMembership.mockResolvedValue(makeMembershipLookup(true));
    epochCache.lookupProposer.mockResolvedValue(makeProposerLookup(proposer.address));

    const result = await validator.validate(mockAttestation);
    expect(result).toEqual({ result: 'accept' });
  });

  it('returns high tolerance error if proposer signature is invalid', async () => {
    const wrongProposer = Secp256k1Signer.random();
    const header = CheckpointHeader.random({ slotNumber: SlotNumber(100) });
    const mockAttestation = makeCheckpointAttestation({
      header,
      attesterSigner: attester,
      proposerSigner: wrongProposer,
    });

    epochCache.getTargetAndNextSlot.mockReturnValue({
      targetSlot: SlotNumber(100),
      nextSlot: SlotNumber(101),
    });
    // Slot 100 attestation window [7116, 7248]s; now inside so the proposer check is reached.
    epochCache.getEpochAndSlotNow.mockReturnValue({
      epoch: EpochNumber(1),
      slot: SlotNumber(100),
      ts: 7150n,
      nowMs: 7150_000n,
    });
    epochCache.lookupMembership.mockResolvedValue(makeMembershipLookup(true));
    epochCache.lookupProposer.mockResolvedValue(makeProposerLookup(proposer.address));

    const result = await validator.validate(mockAttestation);
    expect(result).toEqual({ result: 'reject', severity: PeerErrorSeverity.HighToleranceError });
  });

  it('returns low tolerance error if no committee exists', async () => {
    const header = CheckpointHeader.random({ slotNumber: SlotNumber(100) });
    const mockAttestation = makeCheckpointAttestation({
      header,
      attesterSigner: attester,
      proposerSigner: proposer,
    });

    epochCache.getTargetAndNextSlot.mockReturnValue({
      targetSlot: SlotNumber(100),
      nextSlot: SlotNumber(101),
    });
    // Slot 100 attestation window [7116, 7248]s; now inside so the committee lookup is reached.
    epochCache.getEpochAndSlotNow.mockReturnValue({
      epoch: EpochNumber(1),
      slot: SlotNumber(100),
      ts: 7150n,
      nowMs: 7150_000n,
    });
    epochCache.lookupMembership.mockResolvedValue(makeMembershipLookup(true));
    epochCache.lookupProposer.mockResolvedValue({ state: 'none' });

    const result = await validator.validate(mockAttestation);
    expect(result).toEqual({ result: 'reject', severity: PeerErrorSeverity.LowToleranceError });
  });

  it('ignores (no peer penalty) when a local committee lookup fails with a non-committee error', async () => {
    const header = CheckpointHeader.random({ slotNumber: SlotNumber(100) });
    const mockAttestation = makeCheckpointAttestation({
      header,
      attesterSigner: attester,
      proposerSigner: proposer,
    });

    epochCache.getTargetAndNextSlot.mockReturnValue({
      targetSlot: SlotNumber(100),
      nextSlot: SlotNumber(101),
    });
    // Slot 100 attestation window [7116, 7248]s; now inside so the committee lookup is reached.
    epochCache.getEpochAndSlotNow.mockReturnValue({
      epoch: EpochNumber(1),
      slot: SlotNumber(100),
      ts: 7150n,
      nowMs: 7150_000n,
    });

    // A receiver-local lookup failure must not penalize the relaying peer: validate returns a
    // non-penalizing `ignore`, not a throw. See attestation_validator.ts.
    epochCache.lookupMembership.mockRejectedValue(new Error('l1 rpc unavailable'));
    expect(await validator.validate(mockAttestation)).toEqual({ result: 'ignore' });

    // Same for the proposer-lookup helper.
    epochCache.lookupMembership.mockResolvedValue(makeMembershipLookup(true));
    epochCache.lookupProposer.mockRejectedValue(new Error('l1 node not synced'));
    expect(await validator.validate(mockAttestation)).toEqual({ result: 'ignore' });

    // And for a committee whose seed is not fixed on L1 yet.
    epochCache.lookupMembership.mockResolvedValue(makeUnstableCommittee(EpochNumber(1), 100n));
    expect(await validator.validate(mockAttestation)).toEqual({ result: 'ignore' });
  });

  describe('committee states', () => {
    let mockAttestation: CheckpointAttestation;

    beforeEach(() => {
      const header = CheckpointHeader.random({ slotNumber: SlotNumber(100) });
      mockAttestation = makeCheckpointAttestation({ header, attesterSigner: attester, proposerSigner: proposer });
      epochCache.getTargetAndNextSlot.mockReturnValue({ targetSlot: SlotNumber(100), nextSlot: SlotNumber(101) });
      // Slot 100 attestation window [7116, 7248]s; now inside so the committee lookup is reached.
      epochCache.getEpochAndSlotNow.mockReturnValue({
        epoch: EpochNumber(1),
        slot: SlotNumber(100),
        ts: 7150n,
        nowMs: 7150_000n,
      });
    });

    it.each(['open', 'none'] as const)('rejects an attester of a committee that is %s', async state => {
      epochCache.lookupMembership.mockResolvedValue({ state });
      epochCache.lookupProposer.mockResolvedValue(makeProposerLookup(proposer.address));

      expect(await validator.validate(mockAttestation)).toEqual({
        result: 'reject',
        severity: PeerErrorSeverity.HighToleranceError,
      });
    });

    it('rejects when anyone may propose, as no proposer could have signed', async () => {
      epochCache.lookupMembership.mockResolvedValue(makeMembershipLookup(true));
      epochCache.lookupProposer.mockResolvedValue({ state: 'open' });

      expect(await validator.validate(mockAttestation)).toEqual({
        result: 'reject',
        severity: PeerErrorSeverity.HighToleranceError,
      });
    });

    it('ignores without a penalty when the proposer lookup is unstable', async () => {
      epochCache.lookupMembership.mockResolvedValue(makeMembershipLookup(true));
      epochCache.lookupProposer.mockResolvedValue(makeUnstableCommittee(EpochNumber(1), 100n));

      expect(await validator.validate(mockAttestation)).toEqual({ result: 'ignore' });
    });
  });

  describe('clock-disparity widening of the attestation receive window', () => {
    // Attestation window for slot 100 is [buildFrameStart, attestationDeadline] = [7116, 7248]s,
    // widened by TEST_CLOCK_DISPARITY_MS (0.5s) on both ends. These pin the exact widened boundaries.
    const buildFrameStart = 100 * 72 - 72 - 12; // 7116
    const attestationDeadline = 100 * 72 + 72 - 2 * 12; // 7248
    const deltaSeconds = TEST_CLOCK_DISPARITY_MS / 1000;

    function validateAt(nowSeconds: number) {
      const header = CheckpointHeader.random({ slotNumber: SlotNumber(100) });
      const mockAttestation = makeCheckpointAttestation({ header, attesterSigner: attester, proposerSigner: proposer });
      epochCache.getTargetAndNextSlot.mockReturnValue({ targetSlot: SlotNumber(100), nextSlot: SlotNumber(101) });
      epochCache.lookupMembership.mockResolvedValue(makeMembershipLookup(true));
      epochCache.lookupProposer.mockResolvedValue(makeProposerLookup(proposer.address));
      epochCache.getEpochAndSlotNow.mockReturnValue({
        epoch: EpochNumber(1),
        slot: SlotNumber(100),
        ts: BigInt(Math.floor(nowSeconds)),
        nowMs: BigInt(Math.round(nowSeconds * 1000)),
      });
      return validator.validate(mockAttestation);
    }

    it('accepts at the build frame start minus the disparity', async () => {
      expect(await validateAt(buildFrameStart - deltaSeconds)).toEqual({ result: 'accept' });
    });

    it('ignores just before the build frame start minus the disparity', async () => {
      expect(await validateAt(buildFrameStart - deltaSeconds - 0.001)).toEqual({ result: 'ignore' });
    });

    it('accepts at the attestation deadline plus the disparity', async () => {
      expect(await validateAt(attestationDeadline + deltaSeconds)).toEqual({ result: 'accept' });
    });

    it('ignores just after the attestation deadline plus the disparity', async () => {
      expect(await validateAt(attestationDeadline + deltaSeconds + 0.001)).toEqual({ result: 'ignore' });
    });

    it('ignores an attestation just past the deadline, within the propagation grace', async () => {
      // 300ms past the widened window, under the ignore grace: a benign just-expired forward.
      expect(await validateAt(attestationDeadline + deltaSeconds + 0.3)).toEqual({ result: 'ignore' });
    });

    it('rejects an attestation past the deadline beyond the propagation grace', async () => {
      // 600ms past the widened window, over the ignore grace: clearly stale, so penalize.
      expect(await validateAt(attestationDeadline + deltaSeconds + 0.6)).toEqual({
        result: 'reject',
        severity: PeerErrorSeverity.HighToleranceError,
      });
    });

    it('rejects an attestation before the window beyond the propagation grace', async () => {
      expect(await validateAt(buildFrameStart - deltaSeconds - 0.6)).toEqual({
        result: 'reject',
        severity: PeerErrorSeverity.HighToleranceError,
      });
    });
  });
});
