import { RollupAbi } from '@aztec-foundation/l1-artifacts';

import { BatchedBlob } from '@aztec-labs/blob-lib/types';
import {
  GUARDED_PROOF_ABI,
  type RollupContract,
  type ViemCommitteeAttestations,
  computeAttestationsHash,
} from '@aztec-labs/ethereum/contracts';
import { randomL1ContractAddresses } from '@aztec-labs/ethereum/l1-contract-addresses';
import { L1TxNotApprovedError, type L1TxState, type L1TxUtils } from '@aztec-labs/ethereum/l1-tx-utils';
import type { PublisherManager } from '@aztec-labs/ethereum/publisher-manager';
import type { ViemPublicClient } from '@aztec-labs/ethereum/types';
import { CheckpointNumber, EpochNumber, SlotNumber } from '@aztec-labs/foundation/branded-types';
import { Buffer32 } from '@aztec-labs/foundation/buffer';
import { times } from '@aztec-labs/foundation/collection';
import { SecretValue } from '@aztec-labs/foundation/config';
import { randomBytes } from '@aztec-labs/foundation/crypto/random';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { bufferToHex } from '@aztec-labs/foundation/string';
import type { PublisherConfig, TxSenderConfig } from '@aztec-labs/sequencer-client';
import { CommitteeAttestation, CommitteeAttestationsAndSigners } from '@aztec-labs/stdlib/block';
import type {
  ProofCostApprovalContext,
  ProofRecordingStatus,
  ProofSubmissionCost,
} from '@aztec-labs/stdlib/interfaces/server';
import { Proof } from '@aztec-labs/stdlib/proofs';
import { CheckpointHeader, RootRollupPublicInputs } from '@aztec-labs/stdlib/rollup';
import { jest } from '@jest/globals';
import { Buffer } from 'buffer';
import { type MockProxy, mock } from 'jest-mock-extended';
import {
  type GetBlockReturnType,
  type Hex,
  type Log,
  type TransactionReceipt,
  decodeFunctionData,
  encodeEventTopics,
  getAddress,
} from 'viem';

import { type EpochProofSubmission, ProverNodePublisher } from './prover-node-publisher.js';
import { ProverPublisherFactory } from './prover-publisher-factory.js';
import { TestSpendLimit } from './test/spend_limit.js';

/**
 * A packed attestations tuple for a committee of `committeeSize`, optionally with one of the bitmap's spare bits
 * set. Spare bits exist whenever the committee size is not a multiple of eight: no decoder on either side reads
 * them, but the `attestationsHash` the rollup stores at propose time covers them.
 */
const makePackedAttestations = (committeeSize: number, { spareBit = false } = {}): ViemCommitteeAttestations => {
  const attestations = times(committeeSize, () => CommitteeAttestation.fromAddress(EthAddress.random()));
  const packed = CommitteeAttestationsAndSigners.packAttestations(attestations);
  if (!spareBit) {
    return packed;
  }
  const bitmap = Buffer.from(packed.signatureIndices.slice(2), 'hex');
  // Bit 0 of the last byte is committee position `8 * bitmap.length - 1`, past the end of a committee of 3.
  bitmap[bitmap.length - 1] |= 1;
  return { ...packed, signatureIndices: bufferToHex(bitmap) };
};

const makeHeadersForRange = (fromCheckpoint: number, toCheckpoint: number) =>
  times(toCheckpoint - fromCheckpoint + 1, () => CheckpointHeader.random());

describe('prover-node-publisher', () => {
  const rollupAddress = EthAddress.random().toString();

  // Prover publisher dependencies
  let rollup: MockProxy<RollupContract>;
  let l1Utils: MockProxy<L1TxUtils>;
  /** The tuple the checkpoint being proven was proposed with, as the archiver stored it. */
  let postedAttestations: ViemCommitteeAttestations;

  let publisher: ProverNodePublisher;

  let config: TxSenderConfig & PublisherConfig;

  beforeEach(() => {
    rollup = mock<RollupContract>({ address: rollupAddress });
    rollup.getHasSubmittedProof.mockResolvedValue(false);
    rollup.getHasSubmittedFullEpochProof.mockResolvedValue(false);
    l1Utils = mock<L1TxUtils>();
    postedAttestations = makePackedAttestations(3);

    config = {
      l1ChainId: 1,
      l1RpcUrls: ['http://localhost:8545'],
      l1DebugRpcUrls: [],
      publisherPrivateKeys: [new SecretValue('0x1234')],
      viemPollingIntervalMS: 1000,
      ...randomL1ContractAddresses(),
    };
  });

  beforeEach(() => {
    publisher = new ProverNodePublisher(config, { rollupContract: rollup, l1TxUtils: l1Utils });
  });

  const setupPublishData = (pending: number, proven: number, fromCheckpoint: number, toCheckpoint: number) => {
    // Create public inputs for every checkpoint
    const checkpoints = times(100, () => {
      return RootRollupPublicInputs.random();
    });

    // Return the tips specified by the test
    rollup.getTips.mockResolvedValue({
      pending: CheckpointNumber(pending),
      proven: CheckpointNumber(proven),
    });

    // Return the requested checkpoint
    rollup.getCheckpoint.mockImplementation((checkpointNumber: CheckpointNumber) =>
      Promise.resolve({
        archive: checkpoints[checkpointNumber - 1].endArchiveRoot,
        attestationsHash: Buffer32.fromString(computeAttestationsHash(postedAttestations)),
        payloadDigest: Buffer32.ZERO, // unused,
        headerHash: Buffer32.ZERO, // unused,
        blobCommitmentsHash: Buffer32.ZERO, // unused,
        outHash: '0x', // unused,
        slotNumber: SlotNumber(0), // unused,
        feeHeader: {
          excessMana: 0n, // unused
          manaUsed: 0n, // unused
          ethPerFeeAsset: 0n, // unused
          protocolFee: 0n, // unused
          proverCost: 0n, // unused
        },
      }),
    );

    // We have built a rollup proof of the range fromCheckpoint - toCheckpoint
    // so we need to set our archives and hashes accordingly
    const ourPublicInputs = RootRollupPublicInputs.random();
    ourPublicInputs.previousArchiveRoot = checkpoints[fromCheckpoint - 2]?.endArchiveRoot ?? Fr.ZERO;
    ourPublicInputs.endArchiveRoot = checkpoints[toCheckpoint - 1]?.endArchiveRoot ?? Fr.ZERO;

    const ourBatchedBlob = new BatchedBlob(
      ourPublicInputs.blobPublicInputs.blobCommitmentsHash,
      ourPublicInputs.blobPublicInputs.z,
      ourPublicInputs.blobPublicInputs.y,
      ourPublicInputs.blobPublicInputs.c,
      ourPublicInputs.blobPublicInputs.c.negate(), // Fill with dummy value
    );

    // Return our public inputs
    const totalFields = ourPublicInputs.toFields();
    rollup.getEpochProofPublicInputs.mockResolvedValue(totalFields);

    return {
      epochNumber: EpochNumber(2),
      kind: 'full' as const,
      fromCheckpoint: CheckpointNumber(fromCheckpoint),
      toCheckpoint: CheckpointNumber(toCheckpoint),
      publicInputs: ourPublicInputs,
      headers: makeHeadersForRange(fromCheckpoint, toCheckpoint),
      proof: Proof.empty(),
      batchedBlobInputs: ourBatchedBlob,
      attestations: postedAttestations,
    };
  };

  const makeReceipt = (
    values: Partial<Pick<TransactionReceipt, 'status' | 'effectiveGasPrice' | 'gasUsed' | 'transactionHash'>>,
    logs: Log<bigint, number, false>[],
  ): TransactionReceipt => Object.assign(mock<TransactionReceipt>(values), { logs });

  type PublishData = ReturnType<typeof setupPublishData>;

  /** What the rollup logs when it accepts a proof. */
  const makeProofLog = (
    { publicInputs, toCheckpoint }: Pick<PublishData, 'publicInputs' | 'toCheckpoint'>,
    address: Hex = rollupAddress,
  ): Log<bigint, number, false> => {
    const proverId = EthAddress.fromField(publicInputs.constants.proverId).toString();
    const args = { checkpointNumber: BigInt(toCheckpoint), proverId };
    const topics = encodeEventTopics({ abi: RollupAbi, eventName: 'L2ProofVerified', args });
    return {
      address,
      topics: topics as Log['topics'],
      data: '0x',
      blockHash: bufferToHex(randomBytes(32)),
      blockNumber: 1n,
      transactionHash: bufferToHex(randomBytes(32)),
      transactionIndex: 0,
      logIndex: 0,
      removed: false,
    };
  };

  const testCases: {
    pending: number;
    proven: number;
    fromCheckpoint: number;
    toCheckpoint: number;
    kind: 'full' | 'partial';
    expectedPublish: boolean;
    message?: string;
  }[] = [
    // Usual case of proving full epoch
    { pending: 65, proven: 32, fromCheckpoint: 33, toCheckpoint: 64, kind: 'full', expectedPublish: true, message: '' },
    // Failure case of proving beyond the pending chain
    {
      pending: 65,
      proven: 32,
      fromCheckpoint: 33,
      toCheckpoint: 66,
      kind: 'full',
      expectedPublish: false,
      message: 'Cannot submit epoch proof for 33-66 as proposed checkpoint is 65',
    },
    // Some successful partial epochs
    {
      pending: 33,
      proven: 32,
      fromCheckpoint: 33,
      toCheckpoint: 33,
      kind: 'partial',
      expectedPublish: true,
      message: '',
    },
    {
      pending: 65,
      proven: 32,
      fromCheckpoint: 33,
      toCheckpoint: 38,
      kind: 'partial',
      expectedPublish: true,
      message: '',
    },
    {
      pending: 40,
      proven: 32,
      fromCheckpoint: 33,
      toCheckpoint: 33,
      kind: 'partial',
      expectedPublish: true,
      message: '',
    },

    // Somebody else proved the entire epoch already

    // We try and prove the full epoch - succeeds
    { pending: 65, proven: 64, fromCheckpoint: 33, toCheckpoint: 64, kind: 'full', expectedPublish: true, message: '' },

    // We try and prove a partial epoch that falls short of the end - fails as pointless to publish
    {
      pending: 65,
      proven: 64,
      fromCheckpoint: 33,
      toCheckpoint: 35,
      kind: 'partial',
      expectedPublish: false,
      message: 'Cannot submit epoch proof for 33-35 as proven checkpoint is 64',
    },

    // Somebody else proved the entire epoch and then part of the next one, so the proven tip now sits
    // beyond our epoch. Our full-epoch proof is still accepted by L1 and still registers reward shares.
    {
      pending: 100,
      proven: 70,
      fromCheckpoint: 33,
      toCheckpoint: 64,
      kind: 'full',
      expectedPublish: true,
      message: '',
    },

    // Same situation, but ours is a partial proof - it can never match the epoch's longest proven length
    {
      pending: 100,
      proven: 70,
      fromCheckpoint: 33,
      toCheckpoint: 45,
      kind: 'partial',
      expectedPublish: false,
      message: 'Cannot submit epoch proof for 33-45 as proven checkpoint is 70',
    },

    // Somebody else partially proved the epoch already

    // We try and prove the rest of the epoch - succeeds
    {
      pending: 65,
      proven: 40,
      fromCheckpoint: 41,
      toCheckpoint: 64,
      kind: 'partial',
      expectedPublish: true,
      message: '',
    },

    // We try and prove all of the epoch - succeeds
    { pending: 65, proven: 40, fromCheckpoint: 33, toCheckpoint: 64, kind: 'full', expectedPublish: true, message: '' },

    // We try and partially prove the epoch after their proof - succeeds again
    {
      pending: 65,
      proven: 40,
      fromCheckpoint: 41,
      toCheckpoint: 45,
      kind: 'partial',
      expectedPublish: true,
      message: '',
    },

    // We try and partially prove the epoch on top of their proof - succeeds again
    {
      pending: 65,
      proven: 40,
      fromCheckpoint: 33,
      toCheckpoint: 45,
      kind: 'partial',
      expectedPublish: true,
      message: '',
    },

    // We try and partially prove the epoch and partially on top of their proof - succeeds again
    {
      pending: 65,
      proven: 40,
      fromCheckpoint: 35,
      toCheckpoint: 45,
      kind: 'partial',
      expectedPublish: true,
      message: '',
    },

    // We try and partially prove the epoch but less than was already proven - fails as pointless
    {
      pending: 65,
      proven: 40,
      fromCheckpoint: 33,
      toCheckpoint: 39,
      kind: 'partial',
      expectedPublish: false,
      message: 'Cannot submit epoch proof for 33-39 as proven checkpoint is 40',
    },

    // We try and partially prove the epoch but the same as was already proven - should possibly fail but succeeds for now, quite an edge case
    {
      pending: 65,
      proven: 40,
      fromCheckpoint: 33,
      toCheckpoint: 40,
      kind: 'partial',
      expectedPublish: true,
    },
  ];

  test.each(testCases)(
    'submits $kind proof for epoch with proposed checkpoint: $pending, proven checkpoint: $proven, fromCheckpoint: $fromCheckpoint, toCheckpoint: $toCheckpoint',
    async ({ pending, proven, fromCheckpoint, toCheckpoint, kind, expectedPublish, message }) => {
      const publishData = { ...setupPublishData(pending, proven, fromCheckpoint, toCheckpoint), kind };

      const result = await publisher
        .submitEpochProof(publishData)
        .then(() => 'Success')
        .catch(error => error.message);

      if (expectedPublish) {
        expect(result).toBe('Success');
        expect(l1Utils.sendAndMonitorTransaction).toHaveBeenCalled();
      } else {
        expect(result).toBe(message);
        expect(l1Utils.sendAndMonitorTransaction).not.toHaveBeenCalled();
      }
    },
  );

  describe('when this prover has already registered a proof of the same length', () => {
    /** Makes L1 report a registration for epoch 2 and length 32 under the prover id in `args`. */
    const registerProof = (args: { publicInputs: RootRollupPublicInputs }, { fullEpoch }: { fullEpoch: boolean }) => {
      const proverId = EthAddress.fromField(args.publicInputs.constants.proverId);
      const isRegistered = (epoch: EpochNumber, length: number, prover: Hex | EthAddress) =>
        Promise.resolve(
          epoch === EpochNumber(2) && length === 32 && proverId.equals(EthAddress.fromString(prover.toString())),
        );
      rollup.getHasSubmittedProof.mockImplementation(isRegistered);
      rollup.getHasSubmittedFullEpochProof.mockImplementation((epoch, length, prover) =>
        fullEpoch ? isRegistered(epoch, length, prover) : Promise.resolve(false),
      );
    };

    it('does not send a full proof when L1 holds a full-epoch registration', async () => {
      const args = setupPublishData(65, 32, 33, 64);
      registerProof(args, { fullEpoch: true });

      await expect(publisher.submitEpochProof(args)).resolves.toEqual('already-submitted');
      expect(l1Utils.sendAndMonitorTransaction).not.toHaveBeenCalled();
    });

    it('sends a full proof when L1 only holds a non-full registration', async () => {
      // A proof of this range submitted while the epoch was still open registers as non-full and does not raise the
      // activity score. It may be our own partial proof or a third party proving under our prover id. The rollup lets
      // a full-epoch proof replace that registration.
      const args = setupPublishData(65, 32, 33, 64);
      registerProof(args, { fullEpoch: false });
      l1Utils.sendAndMonitorTransaction.mockResolvedValue({
        state: mock<L1TxState>(),
        receipt: makeReceipt(
          {
            status: 'success',
            effectiveGasPrice: 1n,
            gasUsed: 1n,
            transactionHash: bufferToHex(randomBytes(32)),
          },
          [makeProofLog(args)],
        ),
      });
      l1Utils.getTransactionStats.mockResolvedValue({
        calldataGas: 1,
        calldataSize: 1,
        sender: EthAddress.random().toString(),
        transactionHash: bufferToHex(randomBytes(32)),
      });

      await expect(publisher.submitEpochProof(args)).resolves.toEqual('published');
    });

    it('does not send a partial proof', async () => {
      const args = { ...setupPublishData(65, 32, 33, 64), kind: 'partial' as const };
      registerProof(args, { fullEpoch: false });

      await expect(publisher.submitEpochProof(args)).resolves.toEqual('already-submitted');
      expect(l1Utils.sendAndMonitorTransaction).not.toHaveBeenCalled();
    });
  });

  describe('committee attestations', () => {
    /** The `CommitteeAttestations` tuple of the mined submitEpochRootProof tx. */
    const submittedAttestations = (): ViemCommitteeAttestations => {
      const [{ data }] = l1Utils.sendAndMonitorTransaction.mock.calls[0];
      const decoded = decodeFunctionData({ abi: RollupAbi, data: data! });
      if (decoded.functionName !== 'submitEpochRootProof') {
        throw new Error(`Unexpected function ${decoded.functionName}`);
      }
      return decoded.args[0].attestations;
    };

    it('submits the tuple posted on L1 byte for byte, spare bitmap bits included', async () => {
      // A committee of 3 leaves five bitmap bits that map to no committee position. A proposer can set one of
      // them: neither L1 nor the node reads it, but it is inside the attestationsHash stored at propose time,
      // so an epoch proof that rebuilds the tuple from decoded attestations reverts forever.
      postedAttestations = makePackedAttestations(3, { spareBit: true });

      await publisher.submitEpochProof(setupPublishData(65, 32, 33, 64));

      expect(submittedAttestations()).toEqual(postedAttestations);
      expect(computeAttestationsHash(submittedAttestations())).toEqual(
        (await rollup.getCheckpoint(CheckpointNumber(64))).attestationsHash.toString(),
      );
    });

    it('refuses to send a tuple that does not hash to the stored attestations hash', async () => {
      const args = setupPublishData(65, 32, 33, 64);

      await expect(
        publisher.submitEpochProof({ ...args, attestations: makePackedAttestations(3, { spareBit: true }) }),
      ).rejects.toThrow('Attestations hash mismatch for checkpoint 64');
      expect(l1Utils.sendAndMonitorTransaction).not.toHaveBeenCalled();
    });
  });

  describe('compact checkpoint headers', () => {
    it.each([
      { proven: 32, end: 48, prefixLength: 0 },
      { proven: 40, end: 48, prefixLength: 8 },
      { proven: 48, end: 48, prefixLength: 16 },
    ])('encodes $prefixLength compact entries when proven is $proven', async ({ proven, end, prefixLength }) => {
      const args = setupPublishData(64, proven, 33, end);
      await publisher.submitEpochProof(args);
      const [{ data }] = l1Utils.sendAndMonitorTransaction.mock.calls[0];
      const decoded = decodeFunctionData({ abi: RollupAbi, data: data! });
      if (decoded.functionName !== 'submitEpochRootProof') {
        throw new Error(`Unexpected function ${decoded.functionName}`);
      }
      const [submission] = decoded.args;
      const fullHeaders = args.headers.map(header => header.toViem());
      const headers = fullHeaders.map(header => ({ ...header, coinbase: getAddress(header.coinbase) }));
      expect(submission.provenCheckpointFees).toEqual(
        headers.slice(0, prefixLength).map(({ coinbase, accumulatedFees }) => ({ coinbase, accumulatedFees })),
      );
      expect(submission.headers).toEqual(headers.slice(prefixLength));
      expect(rollup.getEpochProofPublicInputs.mock.calls[0][0][3]).toEqual(fullHeaders);
    });
  });

  /** Says that a relay proof forwarder can always be used. */
  const useForwarder = (forwarder: EthAddress) => ({ check: () => Promise.resolve({ forwarder }) });

  describe('proof submission target', () => {
    it('defaults the submit tx target to the rollup address', async () => {
      publisher = new ProverNodePublisher(config, { rollupContract: rollup, l1TxUtils: l1Utils });

      await publisher.submitEpochProof(setupPublishData(65, 32, 33, 64));
      expect(l1Utils.sendAndMonitorTransaction.mock.calls.map(([{ to }]) => to)).toEqual([rollupAddress]);
    });

    it('redirects the submit tx to the configured proof submission target', async () => {
      const target = EthAddress.random();
      publisher = new ProverNodePublisher(config, {
        rollupContract: rollup,
        l1TxUtils: l1Utils,
        proofSubmissionTarget: target,
      });

      await publisher.submitEpochProof(setupPublishData(65, 32, 33, 64));
      expect(l1Utils.sendAndMonitorTransaction.mock.calls.map(([{ to }]) => to)).toEqual([target.toString()]);
    });

    it('sends to a relay proof forwarder with the gas limit estimated for it, also after running out of gas', async () => {
      const target = EthAddress.random();
      publisher = new ProverNodePublisher(config, {
        rollupContract: rollup,
        l1TxUtils: l1Utils,
        relayProofForwarder: useForwarder(target),
      });
      l1Utils.getSenderAddress.mockReturnValue(EthAddress.random());
      l1Utils.getInitialFeesPerGas.mockResolvedValue({ maxFeePerGas: 1n, maxPriorityFeePerGas: 1n });
      l1Utils.getSenderBalance.mockResolvedValue(10n ** 18n);
      l1Utils.estimateGas.mockResolvedValueOnce(1_000_000n).mockResolvedValueOnce(1_500_000n);
      l1Utils.sendAndMonitorTransaction.mockImplementation((_request, gasConfig) =>
        Promise.resolve({
          state: mock<L1TxState>({ gasLimit: gasConfig!.gasLimit }),
          receipt: mock<TransactionReceipt>({ status: 'reverted' }),
        }),
      );
      l1Utils.estimateGas.mockRejectedValue(new Error('Rollup__InvalidProof'));

      await expect(publisher.submitEpochProof(setupPublishData(65, 32, 33, 64))).resolves.toEqual('failed');
      const sent = l1Utils.sendAndMonitorTransaction.mock.calls;
      expect(sent.map(([{ to }, gasConfig]) => [to, gasConfig?.gasLimit])).toEqual([
        [target.toString(), 1_000_000n],
        [target.toString(), 1_500_000n],
      ]);
      const estimated = l1Utils.estimateGas.mock.calls.slice(0, 2).map(([, request]) => request);
      expect(estimated).toEqual(sent.map(([{ to, data }]) => ({ to, data })));
    });
  });

  describe('after a transaction to the relay proof forwarder ran out of gas', () => {
    const forwarder = EthAddress.random();
    const balance = 10n ** 18n;
    let logs: Log<bigint, number, false>[];

    beforeEach(() => {
      publisher = new ProverNodePublisher(config, {
        rollupContract: rollup,
        l1TxUtils: l1Utils,
        relayProofForwarder: useForwarder(forwarder),
      });
      l1Utils.getSenderAddress.mockReturnValue(EthAddress.random());
      l1Utils.getInitialFeesPerGas.mockResolvedValue({ maxFeePerGas: 1n, maxPriorityFeePerGas: 1n });
      l1Utils.getSenderBalance.mockResolvedValue(balance);
      l1Utils.estimateGas.mockResolvedValueOnce(1_000_000n);
      l1Utils.sendAndMonitorTransaction.mockImplementation(async ({ to }, gasConfig, _blobs, opts) => {
        const gasLimit = gasConfig!.gasLimit!;
        const cost = { gasLimit, feesPerGas: { maxFeePerGas: 1n, maxPriorityFeePerGas: 1n } };
        if (
          opts?.spendingControl &&
          !(await opts.spendingControl.approve(cost, { phase: 'commit', attemptId: 'initial', nonce: 0 }))
        ) {
          throw new L1TxNotApprovedError(false);
        }
        const status = to === forwarder.toString() ? 'reverted' : 'success';
        const receipt = makeReceipt({ status, effectiveGasPrice: 1n, gasUsed: gasLimit }, logs);
        return { state: mock<L1TxState>({ gasLimit }), receipt };
      });
      l1Utils.getTransactionStats.mockResolvedValue({
        calldataGas: 1,
        calldataSize: 1,
        sender: EthAddress.random().toString(),
        transactionHash: bufferToHex(randomBytes(32)),
      });
    });

    /** Makes the second transaction possible only without the forwarder. */
    const failures: [string, () => void][] = [
      [
        'the account can only pay for the proof',
        () => {
          l1Utils.getSenderBalance.mockResolvedValueOnce(balance).mockResolvedValue(1_600_000n);
          l1Utils.estimateGas.mockResolvedValueOnce(1_500_000n).mockResolvedValue(900_000n);
        },
      ],
      [
        'its cost cannot be estimated',
        () => l1Utils.estimateGas.mockRejectedValueOnce(new Error('No answer')).mockResolvedValue(900_000n),
      ],
    ];

    it.each(failures)('sends the proof to the rollup if %s', async (_, fail) => {
      fail();
      const args = setupPublishData(65, 32, 33, 64);
      logs = [makeProofLog(args)];
      await expect(publisher.submitEpochProof(args)).resolves.toEqual('published');
      const sent = l1Utils.sendAndMonitorTransaction.mock.calls;
      expect(sent.map(([{ to }, gasConfig]) => [to, gasConfig?.gasLimit])).toEqual([
        [forwarder.toString(), 1_000_000n],
        [rollupAddress, 900_000n],
      ]);
    });

    it.each(failures)('does not send a discretionary proof again if %s', async (_, fail) => {
      fail();
      const args = { ...setupPublishData(65, 32, 33, 40), kind: 'partial' as const };
      const approveCost = () => Promise.resolve({ minimumNew: 1 });
      await expect(
        publisher.submitEpochProof({ ...args, discretionary: { approveCost, isAbandoned: () => false } }),
      ).resolves.toEqual('failed');
      expect(l1Utils.sendAndMonitorTransaction).toHaveBeenCalledTimes(1);
    });

    it('needs room in the limit again to send a partial proof again', async () => {
      l1Utils.estimateGas.mockResolvedValue(1_500_000n);
      const spendLimit = new TestSpendLimit();
      const send = l1Utils.sendAndMonitorTransaction.getMockImplementation()!;
      let nonce = 0;
      l1Utils.sendAndMonitorTransaction.mockImplementation(async (request, gasConfig, blobs, opts) => {
        const cost = { gasLimit: gasConfig!.gasLimit!, feesPerGas: { maxFeePerGas: 1n, maxPriorityFeePerGas: 1n } };
        if (!(await opts!.spendingControl!.reserve!({ ...cost, nonce }))) {
          throw new L1TxNotApprovedError(false);
        }
        nonce++;
        return await send(request, gasConfig, blobs, opts);
      });
      spendLimit.limit = 1_000_000n;
      const args = { ...setupPublishData(65, 32, 33, 40), kind: 'partial' as const, spendLimit };
      await expect(publisher.submitEpochProof(args)).rejects.toThrow(L1TxNotApprovedError);
      expect(spendLimit.asked.map(([{ nonce }]) => nonce)).toEqual([0, 1]);
      expect(nonce).toBe(1);
    });
  });

  describe('discretionary proofs', () => {
    const forwarder = EthAddress.random();
    const cheap = 1_200_000n;
    let args: Omit<EpochProofSubmission, 'discretionary'>;
    let costs: ProofSubmissionCost[];
    /** What the proof has to add, by its cost. */
    let getMinimumNew: (cost: ProofSubmissionCost) => number | undefined;
    /** What each transaction asks to be approved: the first one, and its replacements. */
    let maxFeesPerGas: bigint[];
    let sent: { to: string; minimumNew: bigint; gasLimit: bigint; maxFeePerGas: bigint }[];

    const submit = () =>
      publisher.submitEpochProof({
        ...args,
        discretionary: {
          approveCost: cost => {
            costs.push(cost);
            const minimumNew = getMinimumNew(cost);
            return Promise.resolve(minimumNew === undefined ? undefined : { minimumNew });
          },
          isAbandoned: () => false,
        },
      });

    /** Has the arguments of the forwarder if the call has a minimum. */
    const decodeMinimum = (data: Hex | undefined) => {
      const { functionName, args } = decodeFunctionData({ abi: [...RollupAbi, ...GUARDED_PROOF_ABI], data: data! });
      if (functionName !== 'submitEpochRootProofGuarded') {
        throw new Error(`A discretionary proof went out without a minimum, with ${functionName}`);
      }
      return args[1];
    };

    beforeEach(() => {
      args = { ...setupPublishData(65, 32, 33, 40), kind: 'partial' };
      costs = [];
      getMinimumNew = () => 3;
      maxFeesPerGas = [5n];
      sent = [];
      publisher = new ProverNodePublisher(config, {
        rollupContract: rollup,
        l1TxUtils: l1Utils,
        relayProofForwarder: useForwarder(forwarder),
      });
      l1Utils.getSenderAddress.mockReturnValue(EthAddress.random());
      l1Utils.getInitialFeesPerGas.mockResolvedValue({ maxFeePerGas: 5n, maxPriorityFeePerGas: 1n });
      l1Utils.getSenderBalance.mockResolvedValue(10n ** 18n);
      l1Utils.estimateGas.mockResolvedValueOnce(cheap);
      l1Utils.getTransactionStats.mockResolvedValue(undefined);
      // Runs out of gas.
      l1Utils.sendAndMonitorTransaction.mockImplementation(async ({ to, data }, gasConfig, _blobs, opts) => {
        const gasLimit = gasConfig!.gasLimit!;
        for (const [index, maxFeePerGas] of maxFeesPerGas.entries()) {
          const cost = { gasLimit, feesPerGas: { maxFeePerGas, maxPriorityFeePerGas: 1n } };
          if (
            !(await opts!.spendingControl!.approve(cost, { phase: 'commit', attemptId: `attempt-${index}`, nonce: 0 }))
          ) {
            throw new L1TxNotApprovedError(sent.length > 0);
          }
          sent.push({ to: to!, minimumNew: decodeMinimum(data), gasLimit, maxFeePerGas });
        }
        return { state: mock<L1TxState>({ gasLimit }), receipt: mock<TransactionReceipt>({ status: 'reverted' }) };
      });
    });

    it('go to the forwarder with the minimum that was approved', async () => {
      l1Utils.estimateGas.mockRejectedValue(new Error('RelayProofForwarder__TooFewNewCheckpoints'));
      await expect(submit()).resolves.toEqual('failed');
      expect(sent).toEqual([{ to: forwarder.toString(), minimumNew: 3n, gasLimit: cheap, maxFeePerGas: 5n }]);
      const cost = { gasLimit: cheap, maxFeePerGas: 5n, recordsProof: true };
      expect(costs).toEqual([cost, { ...cost, isPublic: true }]);
    });

    it('quotes route selection and forwards commit, revalidate and onNotSent through spending control', async () => {
      const phases: ProofCostApprovalContext[] = [];
      const notSent: string[] = [];
      l1Utils.sendAndMonitorTransaction.mockImplementationOnce(async (_req, gasConfig, _blobs, opts) => {
        const cost = { gasLimit: gasConfig!.gasLimit!, feesPerGas: { maxFeePerGas: 5n, maxPriorityFeePerGas: 1n } };
        expect(await opts!.spendingControl!.approve(cost, { phase: 'commit', attemptId: 'pub-1', nonce: 0 })).toBe(
          true,
        );
        expect(await opts!.spendingControl!.approve(cost, { phase: 'revalidate', attemptId: 'pub-1', nonce: 0 })).toBe(
          true,
        );
        opts!.spendingControl!.onNotSent?.('pub-1');
        throw new L1TxNotApprovedError(false);
      });

      await expect(
        publisher.submitEpochProof({
          ...args,
          discretionary: {
            approveCost: (_cost, ctx) => {
              phases.push(ctx);
              return Promise.resolve({ minimumNew: 3 });
            },
            onNotSent: id => notSent.push(id),
            isAbandoned: () => false,
          },
        }),
      ).rejects.toThrow(L1TxNotApprovedError);

      expect(phases).toEqual([
        { phase: 'quote' },
        { phase: 'commit', attemptId: 'pub-1', minimumNew: 3 },
        { phase: 'revalidate', attemptId: 'pub-1', minimumNew: 3 },
      ]);
      expect(notSent).toEqual(['pub-1']);
    });

    it('are told apart from the ones that it has to send', async () => {
      const sentFor: (string | undefined)[] = [];
      l1Utils.estimateGas.mockResolvedValue(cheap);
      l1Utils.sendAndMonitorTransaction.mockImplementation((_request, _gasConfig, _blobs, opts) => {
        sentFor.push(opts?.purpose);
        return Promise.reject(new Error('Not sent'));
      });
      await submit();
      await publisher.submitEpochProof(args);
      expect(sentFor).toEqual(['discretionary_proof', 'mandatory_proof']);
    });

    it('are only sent again after they run out of gas with a new approval, and its minimum', async () => {
      l1Utils.estimateGas.mockResolvedValueOnce(1_300_000n);
      getMinimumNew = ({ gasLimit }) => (gasLimit > cheap ? 5 : 3);
      l1Utils.estimateGas.mockRejectedValue(new Error('RelayProofForwarder__TooFewNewCheckpoints'));
      await expect(submit()).resolves.toEqual('failed');
      expect(sent.map(({ gasLimit, minimumNew }) => [gasLimit, minimumNew])).toEqual([
        [cheap, 3n],
        [1_300_000n, 5n],
      ]);
    });

    it('are not replaced if the higher price needs more new checkpoints than the transaction asks for', async () => {
      maxFeesPerGas = [5n, 6n, 7n];
      getMinimumNew = ({ maxFeePerGas }) => (maxFeePerGas > 6n ? 4 : 3);
      await expect(submit()).rejects.toThrow(L1TxNotApprovedError);
      expect(sent.map(({ maxFeePerGas }) => maxFeePerGas)).toEqual([5n, 6n]);
    });

    it.each<[string, () => void]>([
      ['the cost is not approved', () => (getMinimumNew = () => undefined)],
      ['they add less than the minimum by now', () => (getMinimumNew = () => 9)],
      ['they need a minimum of nothing', () => (getMinimumNew = () => 0)],
      ['their gas cannot be estimated', () => l1Utils.estimateGas.mockReset().mockRejectedValue(new Error('No'))],
      ['the account cannot pay for the forwarder', () => l1Utils.getSenderBalance.mockResolvedValue(1n)],
      [
        'the forwarder cannot be used',
        () => {
          const relayProofForwarder = { check: () => Promise.resolve({ problem: 'there is no contract' }) };
          publisher = new ProverNodePublisher(config, {
            rollupContract: rollup,
            l1TxUtils: l1Utils,
            relayProofForwarder,
          });
        },
      ],
      [
        'there is no forwarder',
        () => (publisher = new ProverNodePublisher(config, { rollupContract: rollup, l1TxUtils: l1Utils })),
      ],
    ])('are neither sent nor prepared if %s', async (_, fail) => {
      fail();
      await expect(submit()).rejects.toThrow(L1TxNotApprovedError);
      const discretionary = {
        approveCost: (cost: ProofSubmissionCost) => {
          const minimumNew = getMinimumNew(cost);
          return Promise.resolve(minimumNew === undefined ? undefined : { minimumNew });
        },
        isAbandoned: () => false,
      };
      await expect(publisher.prepareEpochProof({ ...args, discretionary })).rejects.toThrow(L1TxNotApprovedError);
      expect(sent).toEqual([]);
    });
  });

  it.each([32, 40, 64])('estimates compact calldata without sending when proven is %i', async proven => {
    const fromCheckpoint = 33;
    const toCheckpoint = 64;

    rollup.getTips.mockResolvedValue({ pending: CheckpointNumber(65), proven: CheckpointNumber(proven) });

    const checkpoints = times(100, () => RootRollupPublicInputs.random());
    rollup.getCheckpoint.mockImplementation((n: CheckpointNumber) =>
      Promise.resolve({
        archive: checkpoints[n - 1].endArchiveRoot,
        attestationsHash: Buffer32.fromString(computeAttestationsHash(postedAttestations)),
        payloadDigest: Buffer32.ZERO,
        headerHash: Buffer32.ZERO,
        blobCommitmentsHash: Buffer32.ZERO,
        outHash: '0x',
        slotNumber: SlotNumber(0),
        feeHeader: { excessMana: 0n, manaUsed: 0n, ethPerFeeAsset: 0n, protocolFee: 0n, proverCost: 0n },
      }),
    );

    const ourPublicInputs = RootRollupPublicInputs.random();
    ourPublicInputs.previousArchiveRoot = checkpoints[fromCheckpoint - 2].endArchiveRoot;
    ourPublicInputs.endArchiveRoot = checkpoints[toCheckpoint - 1].endArchiveRoot;
    rollup.getEpochProofPublicInputs.mockResolvedValue([...ourPublicInputs.toFields()]);

    jest.spyOn(l1Utils, 'getSenderAddress').mockReturnValue(EthAddress.random());
    jest.spyOn(l1Utils, 'estimateGas').mockResolvedValue(500_000n);
    jest
      .spyOn(l1Utils, 'getFeesPerGas')
      .mockResolvedValue({ maxFeePerGas: 20_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n });
    const client = mock<ViemPublicClient>();
    client.getBlock.mockResolvedValue(mock<GetBlockReturnType>({ baseFeePerGas: 10_000_000_000n }));
    l1Utils.client = client;

    const batchedBlob = new BatchedBlob(
      ourPublicInputs.blobPublicInputs.blobCommitmentsHash,
      ourPublicInputs.blobPublicInputs.z,
      ourPublicInputs.blobPublicInputs.y,
      ourPublicInputs.blobPublicInputs.c,
      ourPublicInputs.blobPublicInputs.c.negate(),
    );

    const headers = makeHeadersForRange(fromCheckpoint, toCheckpoint);
    await publisher.analyzeEpochProofSubmission({
      epochNumber: EpochNumber(2),
      kind: 'full',
      fromCheckpoint: CheckpointNumber(fromCheckpoint),
      toCheckpoint: CheckpointNumber(toCheckpoint),
      publicInputs: ourPublicInputs,
      headers,
      proof: Proof.empty(),
      batchedBlobInputs: batchedBlob,
      attestations: postedAttestations,
    });

    const [, { data }] = l1Utils.estimateGas.mock.calls[0];
    const decoded = decodeFunctionData({ abi: RollupAbi, data: data! });
    if (decoded.functionName !== 'submitEpochRootProof') {
      throw new Error(`Unexpected function ${decoded.functionName}`);
    }
    const [submission] = decoded.args;
    const prefixLength = proven - fromCheckpoint + 1;
    const expectedHeaders = headers.map(header => {
      const viem = header.toViem();
      return { ...viem, coinbase: getAddress(viem.coinbase) };
    });
    expect(submission.provenCheckpointFees).toEqual(
      expectedHeaders.slice(0, prefixLength).map(({ coinbase, accumulatedFees }) => ({ coinbase, accumulatedFees })),
    );
    expect(submission.headers).toEqual(expectedHeaders.slice(prefixLength));
    expect(l1Utils.getFeesPerGas).toHaveBeenCalled();
    expect(l1Utils.sendAndMonitorTransaction).not.toHaveBeenCalled();
  });

  describe('when the proof tx reverts', () => {
    // L1 state changes between our estimate and inclusion can raise the proof's gas cost, so the proof runs out of
    // gas though the rollup accepts it with a fresh estimate.
    const firstGasLimit = 1_000_000n;
    const deadline = new Date(Date.now() + 60_000);

    const mined = (
      status: 'success' | 'reverted',
      gasLimit: bigint = firstGasLimit,
      logs: Log<bigint, number, false>[] = [],
    ) => ({
      state: mock<L1TxState>({ gasLimit }),
      receipt: makeReceipt(
        { status, effectiveGasPrice: 1n, gasUsed: gasLimit, transactionHash: bufferToHex(randomBytes(32)) },
        logs,
      ),
    });

    beforeEach(() => {
      l1Utils.getSenderAddress.mockReturnValue(EthAddress.random());
      l1Utils.getTransactionStats.mockResolvedValue({
        calldataGas: 1,
        calldataSize: 1,
        sender: EthAddress.random().toString(),
        transactionHash: bufferToHex(randomBytes(32)),
      });
    });

    it('resends the same proof with a fresh, larger gas limit after running out of gas', async () => {
      const args = setupPublishData(65, 32, 33, 64);
      l1Utils.sendAndMonitorTransaction
        .mockResolvedValueOnce(mined('reverted'))
        .mockResolvedValueOnce(mined('success', 1_500_000n, [makeProofLog(args)]));
      l1Utils.estimateGas.mockResolvedValue(1_500_000n);

      await expect(publisher.submitEpochProof({ ...args, deadline })).resolves.toEqual('published');

      const [[first], [retry, retryConfig]] = l1Utils.sendAndMonitorTransaction.mock.calls;
      expect(retry).toEqual(first);
      expect(retryConfig).toEqual({ gasLimit: 1_500_000n, txTimeoutAt: deadline });
    });

    it('does not resend a proof the rollup would reject again', async () => {
      l1Utils.sendAndMonitorTransaction.mockResolvedValue(mined('reverted'));
      l1Utils.estimateGas.mockRejectedValue(new Error('Rollup__InvalidPreviousArchive'));

      await expect(publisher.submitEpochProof(setupPublishData(65, 32, 33, 64))).resolves.toEqual('failed');
      expect(l1Utils.sendAndMonitorTransaction).toHaveBeenCalledTimes(1);
    });

    it('does not resend when a fresh estimate fits within the reverted gas limit', async () => {
      l1Utils.sendAndMonitorTransaction.mockResolvedValue(mined('reverted'));
      l1Utils.estimateGas.mockResolvedValue(firstGasLimit);

      await expect(publisher.submitEpochProof(setupPublishData(65, 32, 33, 64))).resolves.toEqual('failed');
      expect(l1Utils.sendAndMonitorTransaction).toHaveBeenCalledTimes(1);
    });

    it('stops resending after a bounded number of attempts', async () => {
      l1Utils.sendAndMonitorTransaction.mockImplementation((_request, config) =>
        Promise.resolve(mined('reverted', config?.gasLimit ?? firstGasLimit)),
      );
      let estimate = firstGasLimit;
      l1Utils.estimateGas.mockImplementation(() => Promise.resolve((estimate += 100_000n)));

      await expect(publisher.submitEpochProof(setupPublishData(65, 32, 33, 64))).resolves.toEqual('failed');
      expect(l1Utils.sendAndMonitorTransaction).toHaveBeenCalledTimes(3);
    });
  });

  describe('when the proof tx succeeds without a proof', () => {
    const target = EthAddress.random();
    let args: PublishData;
    let sentTo: string[];
    /** What is in the receipt of a transaction to the submission target, and to the rollup. */
    let targetLogs: Log<bigint, number, false>[];
    let rollupLogs: Log<bigint, number, false>[];

    beforeEach(() => {
      args = setupPublishData(65, 32, 33, 64);
      sentTo = [];
      targetLogs = [];
      rollupLogs = [makeProofLog(args)];
      l1Utils.getSenderAddress.mockReturnValue(EthAddress.random());
      l1Utils.getTransactionStats.mockResolvedValue(undefined);
      l1Utils.sendAndMonitorTransaction.mockImplementation(({ to }) => {
        sentTo.push(to!);
        const logs = to === rollupAddress ? rollupLogs : targetLogs;
        const receipt = makeReceipt({ status: 'success', effectiveGasPrice: 1n, gasUsed: 1n }, logs);
        return Promise.resolve({ state: mock<L1TxState>({ gasLimit: 1n }), receipt });
      });
      publisher = new ProverNodePublisher(config, {
        rollupContract: rollup,
        l1TxUtils: l1Utils,
        proofSubmissionTarget: target,
      });
    });

    it.each<[string, () => Log<bigint, number, false>[]]>([
      ['nothing', () => []],
      ['the event of another contract', () => [makeProofLog(args, target.toString())]],
      ['a proof of other checkpoints', () => [makeProofLog({ ...args, toCheckpoint: CheckpointNumber(63) })]],
      ['a proof of another prover', () => [makeProofLog({ ...args, publicInputs: RootRollupPublicInputs.random() })]],
    ])('sends the proof to the rollup if the receipt has %s', async (_, getLogs) => {
      targetLogs = getLogs();
      await expect(publisher.submitEpochProof(args)).resolves.toEqual('published');
      expect(sentTo).toEqual([target.toString(), rollupAddress]);
    });

    it('sends nothing else if the receipt has the proof', async () => {
      targetLogs = [makeProofLog(args)];
      await expect(publisher.submitEpochProof(args)).resolves.toEqual('published');
      expect(sentTo).toEqual([target.toString()]);
    });

    it('sends nothing else if somebody registered the proof meanwhile', async () => {
      rollup.getHasSubmittedFullEpochProof.mockResolvedValueOnce(false).mockResolvedValue(true);
      await expect(publisher.submitEpochProof(args)).resolves.toEqual('already-submitted');
      expect(sentTo).toEqual([target.toString()]);
    });

    it('sends the proof with the headers that the rollup needs by then', async () => {
      const tips = { pending: CheckpointNumber(65), proven: CheckpointNumber(32) };
      rollup.getTips.mockResolvedValueOnce(tips).mockResolvedValue({ ...tips, proven: CheckpointNumber(40) });
      await expect(publisher.submitEpochProof(args)).resolves.toEqual('published');
      const { data } = l1Utils.sendAndMonitorTransaction.mock.calls[1][0];
      const decoded = decodeFunctionData({ abi: RollupAbi, data: data! });
      if (decoded.functionName !== 'submitEpochRootProof') {
        throw new Error(`Unexpected function ${decoded.functionName}`);
      }
      const [submission] = decoded.args;
      expect(submission.provenCheckpointFees).toHaveLength(8);
      expect(submission.headers).toHaveLength(24);
    });

    it('fails if the rollup does not log the proof either', async () => {
      rollupLogs = [];
      await expect(publisher.submitEpochProof(args)).resolves.toEqual('failed');
      expect(sentTo).toEqual([target.toString(), rollupAddress]);
    });

    it('does not send a discretionary proof to the rollup', async () => {
      publisher = new ProverNodePublisher(config, {
        rollupContract: rollup,
        l1TxUtils: l1Utils,
        relayProofForwarder: useForwarder(target),
      });
      l1Utils.getInitialFeesPerGas.mockResolvedValue({ maxFeePerGas: 1n, maxPriorityFeePerGas: 1n });
      l1Utils.getSenderBalance.mockResolvedValue(10n ** 18n);
      l1Utils.estimateGas.mockResolvedValue(1_000_000n);
      const discretionary = { approveCost: () => Promise.resolve({ minimumNew: 1 }), isAbandoned: () => false };
      await expect(publisher.submitEpochProof({ ...args, discretionary })).resolves.toEqual('failed');
      expect(sentTo).toEqual([target.toString()]);
    });
  });

  it('handles reverted txs correctly', async () => {
    const checkpoints = [RootRollupPublicInputs.random(), RootRollupPublicInputs.random()];

    // Return the tips specified by the test
    rollup.getTips.mockResolvedValue({
      pending: CheckpointNumber(2),
      proven: CheckpointNumber(1),
    });

    // Return the requested checkpoint
    rollup.getCheckpoint.mockImplementation((checkpointNumber: CheckpointNumber) =>
      Promise.resolve({
        archive: checkpoints[checkpointNumber - 1].endArchiveRoot,
        attestationsHash: Buffer32.fromString(computeAttestationsHash(postedAttestations)),
        payloadDigest: Buffer32.ZERO, // unused,
        headerHash: Buffer32.ZERO, // unused,
        blobCommitmentsHash: Buffer32.ZERO, // unused,
        outHash: '0x', // unused,
        slotNumber: SlotNumber(0), // unused,
        feeHeader: {
          excessMana: 0n, // unused
          manaUsed: 0n, // unused
          ethPerFeeAsset: 0n, // unused
          protocolFee: 0n, // unused
          proverCost: 0n, // unused
        },
      }),
    );

    // We have built a rollup proof of the range fromCheckpoint - toCheckpoint
    // so we need to set our archives and hashes accordingly
    const ourPublicInputs = RootRollupPublicInputs.random();
    ourPublicInputs.previousArchiveRoot = checkpoints[0].endArchiveRoot ?? Fr.ZERO;
    ourPublicInputs.endArchiveRoot = checkpoints[1].endArchiveRoot ?? Fr.ZERO;

    const ourBatchedBlob = new BatchedBlob(
      ourPublicInputs.blobPublicInputs.blobCommitmentsHash,
      ourPublicInputs.blobPublicInputs.z,
      ourPublicInputs.blobPublicInputs.y,
      ourPublicInputs.blobPublicInputs.c,
      ourPublicInputs.blobPublicInputs.c.negate(), // Fill with dummy value
    );

    // Return our public inputs
    const totalFields = ourPublicInputs.toFields();
    rollup.getEpochProofPublicInputs.mockResolvedValue(totalFields);

    jest.spyOn(l1Utils, 'getSenderBalance').mockResolvedValue(42n);
    jest.spyOn(l1Utils, 'getSenderAddress').mockReturnValue(EthAddress.random());

    jest.spyOn(l1Utils, 'sendAndMonitorTransaction').mockResolvedValue({
      state: mock<L1TxState>(),
      receipt: mock<TransactionReceipt>({
        status: 'reverted',
        effectiveGasPrice: 1n,
        gasUsed: 1n,
        transactionHash: bufferToHex(randomBytes(32)),
        cumulativeGasUsed: 1n,
        blockNumber: 42n,
        blockHash: bufferToHex(randomBytes(32)),
        from: EthAddress.random().toString(),
      }),
    });

    jest.spyOn(l1Utils, 'getTransactionStats').mockResolvedValue({
      calldataGas: 1,
      calldataSize: 1,
      sender: EthAddress.random().toString(),
      transactionHash: bufferToHex(randomBytes(32)),
    });

    const result = await publisher.submitEpochProof({
      epochNumber: EpochNumber(2),
      kind: 'full',
      fromCheckpoint: CheckpointNumber(2),
      toCheckpoint: CheckpointNumber(2),
      publicInputs: ourPublicInputs,
      headers: makeHeadersForRange(2, 2),
      proof: Proof.empty(),
      batchedBlobInputs: ourBatchedBlob,
      attestations: postedAttestations,
    });

    expect(result).toBe('failed');
  });

  describe('published proof counting', () => {
    it('counts each published proof once across publisher instances from the same factory', async () => {
      const recorded: ProofRecordingStatus[] = [];
      const publisherManager = mock<PublisherManager<L1TxUtils>>({
        getAvailablePublisher: jest.fn<() => Promise<L1TxUtils>>().mockResolvedValue(l1Utils),
      });
      const factory = new ProverPublisherFactory(config, {
        rollupContract: rollup,
        publisherManager,
        publishedProofCounter: { countPublished: status => recorded.push(status) },
      });

      const publishOne = async () => {
        const args = setupPublishData(65, 32, 33, 64);
        l1Utils.getSenderAddress.mockReturnValue(EthAddress.random());
        l1Utils.getTransactionStats.mockResolvedValue(undefined);
        l1Utils.sendAndMonitorTransaction.mockResolvedValue({
          state: mock<L1TxState>({ gasLimit: 1n }),
          receipt: makeReceipt({ status: 'success', effectiveGasPrice: 1n, gasUsed: 1n }, [makeProofLog(args)]),
        });
        const created = await factory.create();
        await expect(created.submitEpochProof(args)).resolves.toEqual('published');
      };

      await publishOne();
      await publishOne();
      expect(recorded).toEqual(['bypassed', 'bypassed']);
    });
  });
});
