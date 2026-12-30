import { EmpireBaseAbi, RollupAbi } from '@aztec-foundation/l1-artifacts';

import type { BlobClientInterface } from '@aztec-labs/blob-client/client';
import { getBlobsPerL1Block, getPrefixedEthBlobCommitments } from '@aztec-labs/blob-lib';
import type { EpochCache } from '@aztec-labs/epoch-cache';
import { makeCommitteeLookup } from '@aztec-labs/epoch-cache/test';
import {
  type GovernanceProposerContract,
  Multicall3,
  MulticallForwarderRevertedError,
  type RollupContract,
  type SlashingProposerContract,
  type ViemCommitteeAttestations,
} from '@aztec-labs/ethereum/contracts';
import {
  type L1TxState,
  L1TxTimeoutError,
  type L1TxUtils,
  MAX_L1_TX_LIMIT,
  type SendCostRequirement,
  defaultL1TxUtilsConfig,
} from '@aztec-labs/ethereum/l1-tx-utils';
import { Publisher, PublisherManager, SharedL1Sender } from '@aztec-labs/ethereum/publisher-manager';
import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';
import { BlockNumber, CheckpointNumber, EpochNumber, SlotNumber } from '@aztec-labs/foundation/branded-types';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { TimeoutError } from '@aztec-labs/foundation/error';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { jsonParseWithSchema } from '@aztec-labs/foundation/json-rpc';
import { type Logger, logger, registerLoggingStream } from '@aztec-labs/foundation/log';
import { sleep } from '@aztec-labs/foundation/sleep';
import { bufferToHex } from '@aztec-labs/foundation/string';
import { TestDateProvider } from '@aztec-labs/foundation/timer';
import {
  CommitteeAttestationsAndSigners,
  L2Block,
  Signature,
  type ValidateCheckpointResult,
} from '@aztec-labs/stdlib/block';
import { Checkpoint } from '@aztec-labs/stdlib/checkpoint';
import { EmptyL1RollupConstants } from '@aztec-labs/stdlib/epoch-helpers';
import { CheckpointHeader } from '@aztec-labs/stdlib/rollup';
import { jest } from '@jest/globals';
import { Buffer } from 'buffer';
import { type MockProxy, mock } from 'jest-mock-extended';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import {
  type GetBlockReturnType,
  type GetCodeReturnType,
  type GetTransactionReceiptReturnType,
  type Hex,
  type PrivateKeyAccount,
  type TransactionReceipt,
  decodeFunctionData,
  encodeFunctionData,
  encodeFunctionResult,
  multicall3Abi,
  toHex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { PROPOSE_WITH_SETUP_EPOCH_GAS } from './gas_constants.js';
import { type FailedL1Tx, FailedL1TxSchema } from './l1_tx_failed_store/index.js';
import type { SequencerPublisherMetrics } from './sequencer-publisher-metrics.js';
import { type Action, Actions, SequencerPublisher, compareActions } from './sequencer-publisher.js';

// The failed-tx backup is fire-and-forget, so poll the store directory until the record lands.
async function waitForFailedTxRecord(dir: string): Promise<FailedL1Tx> {
  for (let i = 0; i < 40; i++) {
    const files = await readdir(dir).catch(() => [] as string[]);
    const jsonFile = files.find(f => f.endsWith('.json'));
    if (jsonFile) {
      return jsonParseWithSchema((await readFile(join(dir, jsonFile))).toString(), FailedL1TxSchema);
    }
    await sleep(100);
  }
  throw new Error(`No failed-tx record was written to ${dir}`);
}

/** Stubs a pre-Amsterdam L1 block mined at `timestamp`. */
const makeL1Block = (timestamp: bigint) => mock<GetBlockReturnType>({ timestamp });

// Ensures proposal actions are sorted before slashing votes/signals

describe('compareActions sorting', () => {
  it('places propose before vote-offenses', () => {
    const actions: Action[] = ['propose', 'vote-offenses'];
    const sorted = [...actions].sort(compareActions);

    expect(sorted.indexOf('propose')).toBeLessThan(sorted.indexOf('vote-offenses'));
  });

  it('places prune before propose', () => {
    const actions: Action[] = ['propose', 'prune'];
    const sorted = [...actions].sort(compareActions);

    expect(sorted.indexOf('prune')).toBeLessThan(sorted.indexOf('propose'));
  });
});

const mockRollupAddress = EthAddress.random().toString();
const mockGovernanceProposerAddress = EthAddress.random().toString();
const mockForwarderAddress = EthAddress.random().toString();
const testSignatureContext = {
  chainId: 1,
  rollupAddress: EthAddress.fromString(mockRollupAddress),
};

describe('SequencerPublisher', () => {
  let rollup: MockProxy<RollupContract>;
  let slashingProposerContract: MockProxy<SlashingProposerContract>;
  let governanceProposerContract: MockProxy<GovernanceProposerContract>;
  let epochCache: MockProxy<EpochCache>;
  let l1TxUtils: MockProxy<L1TxUtils>;
  let l1Metrics: MockProxy<SequencerPublisherMetrics>;
  let forwardSpy: jest.SpiedFunction<typeof Multicall3.forward>;
  let dateProvider: TestDateProvider;
  let log: MockProxy<Logger>;

  let proposeTxHash: `0x${string}`;
  let proposeTxReceipt: GetTransactionReceiptReturnType;
  let l2Block: L2Block;

  let header: CheckpointHeader;
  let archive: Buffer;

  let blobClient: MockProxy<BlobClientInterface>;

  // An l1 publisher with some private methods exposed
  let publisher: SequencerPublisher;
  let slasherListeners: Set<number>;

  let testHarnessAttesterAccount: PrivateKeyAccount;

  const GAS_GUESS = 300_000n;

  beforeEach(async () => {
    jest.clearAllMocks();

    blobClient = mock<BlobClientInterface>();
    blobClient.sendBlobsToFilestore.mockResolvedValue(true);

    l2Block = await L2Block.random(BlockNumber(42));

    header = CheckpointHeader.random();
    archive = l2Block.archive.root.toBuffer();

    proposeTxHash = bufferToHex(Buffer.from('txHashPropose')); // random tx hash

    proposeTxReceipt = mock<GetTransactionReceiptReturnType>({
      blockNumber: 1n,
      transactionHash: proposeTxHash,
      status: 'success',
      logs: [],
    });

    testHarnessAttesterAccount = privateKeyToAccount(
      '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
    );
    l1TxUtils = mock<L1TxUtils>();
    l1TxUtils.getBlock.mockResolvedValue(makeL1Block(12n));
    l1TxUtils.getBlockNumber.mockResolvedValue(1n);
    l1TxUtils.getSenderAddress.mockReturnValue(EthAddress.fromString(testHarnessAttesterAccount.address));
    l1TxUtils.getCode.mockReturnValue(Promise.resolve(`0x1` as GetCodeReturnType));
    const config = {
      l1RpcUrls: [`http://127.0.0.1:8545`],
      l1ChainId: 1,
      aztecSlotDuration: 36,
      sequencerPublisherPreviousL1BlockWaitTimeoutMs: 8_000,
      sequencerPublisherPreviousL1BlockWaitPollIntervalMs: 500,
      ...defaultL1TxUtilsConfig,
    };

    rollup = mock<RollupContract>({ address: mockRollupAddress });
    slasherListeners = new Set();
    let nextListenerId = 0;
    rollup.listenToSlasherChanged.mockImplementation(() => {
      const listener = nextListenerId++;
      slasherListeners.add(listener);
      return () => {
        slasherListeners.delete(listener);
      };
    });
    rollup.validateHeader.mockReturnValue(Promise.resolve());
    rollup.getL1StartBlock.mockResolvedValue(1n);
    forwardSpy = jest.spyOn(Multicall3, 'forward');

    slashingProposerContract = mock<SlashingProposerContract>();
    l1Metrics = mock<SequencerPublisherMetrics>();

    governanceProposerContract = mock<GovernanceProposerContract>();
    // By default the configured rollup is the canonical instance, so the canonicality guard passes.
    governanceProposerContract.getRollupAddress.mockResolvedValue(EthAddress.fromString(mockRollupAddress));
    governanceProposerContract.getPayloadProposalStatus.mockResolvedValue('none');

    epochCache = mock<EpochCache>();
    epochCache.getEpochAndSlotNow.mockReturnValue({ epoch: EpochNumber(1), slot: SlotNumber(2), ts: 3n, nowMs: 3000n });
    epochCache.getL1Constants.mockReturnValue(EmptyL1RollupConstants);
    epochCache.getSlotNow.mockReturnValue(SlotNumber(2));
    epochCache.getCommittee.mockResolvedValue(
      makeCommitteeLookup({
        committee: [],
        seed: 1n,
        epoch: EpochNumber(1),
        isEscapeHatchOpen: false,
      }),
    );

    dateProvider = new TestDateProvider();

    log = mock<Logger>();
    log.createChild.mockReturnValue(log);
    publisher = new SequencerPublisher(config, {
      log,
      blobClient,
      rollupContract: rollup,
      l1TxUtils,
      epochCache,
      slashingProposerContract,
      governanceProposerContract,
      dateProvider,
      metrics: l1Metrics,
      lastActions: {},
    });

    publisher.l1TxUtils = l1TxUtils;

    l1TxUtils.sendAndMonitorTransaction.mockResolvedValue({
      receipt: proposeTxReceipt,
      state: mock<L1TxState>({ feesPerGas: { maxFeePerGas: 1n, maxPriorityFeePerGas: 1n } }),
    });
    l1TxUtils.estimateGas.mockResolvedValue(GAS_GUESS);
    l1TxUtils.simulate.mockResolvedValue({ gasUsed: 1_000_000n, result: '0x' });
    l1TxUtils.bumpGasLimit.mockImplementation(val => val + (val * 20n) / 100n);
    l1TxUtils.getSenderBalance.mockResolvedValue(10_000_000_000_000_000_000n); // 10 ETH, sufficient for all tests
    l1TxUtils.getFeesPerGas.mockResolvedValue({ maxFeePerGas: 1_000_000_000n, maxPriorityFeePerGas: 1n });
    const client = mock<ExtendedViemWalletClient>({
      account: { address: '0x1234567890123456789012345678901234567890' },
    });
    client.getGasPrice.mockResolvedValue(1n);
    client.getBlock.mockResolvedValue(mock<GetBlockReturnType>({ timestamp: 0n }));
    l1TxUtils.client = client;

    const currentL2Slot = publisher.getCurrentL2Slot();

    l2Block = await L2Block.random(BlockNumber(42), { slotNumber: SlotNumber(Number(currentL2Slot)) });

    header = CheckpointHeader.random({ slotNumber: SlotNumber(Number(currentL2Slot)) });
    archive = l2Block.archive.root.toBuffer();
  });

  afterEach(() => {
    publisher?.dispose();
    forwardSpy.mockRestore();
  });

  it('releases its slasher subscription when its owning scope ends', () => {
    {
      using ownedPublisher = publisher;
      expect(ownedPublisher.slashingProposerContract).toBe(slashingProposerContract);
      expect(slasherListeners.size).toBe(1);
    }
    expect(slasherListeners.size).toBe(0);
    publisher.dispose();
    expect(slasherListeners.size).toBe(0);
    expect(l1TxUtils.interrupt).not.toHaveBeenCalled();
  });

  const mockGovernancePayload = () => {
    const govPayload = EthAddress.random();
    const voteSig = Signature.random();
    governanceProposerContract.getRoundInfo.mockResolvedValue({
      lastSignalSlot: SlotNumber(1),
      payloadWithMostSignals: govPayload.toString(),
      quorumReached: false,
      executed: false,
    });
    governanceProposerContract.createSignalRequestWithSignature.mockResolvedValue({
      to: mockGovernanceProposerAddress,
      data: encodeFunctionData({
        abi: EmpireBaseAbi,
        functionName: 'signalWithSig',
        args: [govPayload.toString(), voteSig.toViemSignature()],
      }),
    });
    return { govPayload, voteSig };
  };

  it.each([1, 20])(
    'keeps published checkpoint logs small with large payloads and %i extra requests',
    async extraRequests => {
      const checkpoint = new Checkpoint(l2Block.archive, header, [l2Block], l2Block.checkpointNumber);
      await publisher.enqueueProposeCheckpoint(
        checkpoint,
        CommitteeAttestationsAndSigners.empty(testSignatureContext),
        Signature.empty(),
        0n,
      );
      const data: Hex = `0x${'ab'.repeat(64 * 1024)}`;
      proposeTxReceipt.gasUsed = 300_000n;
      proposeTxReceipt.effectiveGasPrice = 2n;
      proposeTxReceipt.logs = [
        {
          address: mockRollupAddress,
          blockHash: '0x1234',
          blockNumber: 1n,
          data,
          topics: [],
          logIndex: 0,
          transactionHash: proposeTxHash,
          transactionIndex: 0,
          removed: false,
        },
      ];
      for (let i = 0; i < extraRequests; i++) {
        publisher.addRequest({
          action: 'vote-offenses',
          request: { to: mockRollupAddress, data },
          lastValidL2Slot: publisher.getCurrentL2Slot(),
          checkSuccess: () => true,
        });
      }
      const { govPayload } = mockGovernancePayload();
      expect(
        await publisher.enqueueGovernanceCastSignal(
          govPayload,
          SlotNumber(2),
          EthAddress.fromString(testHarnessAttesterAccount.address),
          msg => testHarnessAttesterAccount.signTypedData(msg),
        ),
      ).toBe(true);
      publisher.enqueueInvalidateCheckpoint({
        request: { to: mockRollupAddress, data: '0x' },
        reason: 'invalid-attestation',
        gasUsed: 100n,
        checkpointNumber: CheckpointNumber(1),
        forcePendingCheckpointNumber: CheckpointNumber(0),
        lastArchive: Fr.ZERO,
      });
      forwardSpy.mockResolvedValue({
        receipt: proposeTxReceipt,
        multicallData: data,
        stats: undefined,
        state: mock<L1TxState>(),
      });

      await publisher.sendRequests();
      const entries = log.verbose.mock.calls.filter(
        ([, context]) =>
          typeof context === 'object' &&
          context !== null &&
          'eventName' in context &&
          context.eventName === 'l1_bundle_published',
      );
      expect(entries).toHaveLength(1);
      const [message, context] = entries[0];
      const lines: string[] = [];
      registerLoggingStream(
        new Writable({
          write(chunk, _encoding, callback) {
            lines.push(chunk.toString());
            callback();
          },
        }),
      );
      logger.child({ module: 'sequencer:publisher' }, { level: 'verbose' }).verbose(context, message);
      expect(lines).toHaveLength(1);
      const line = lines[0];
      expect(Buffer.byteLength(line)).toBeLessThan(16 * 1024);
      expect(JSON.parse(line)).toMatchObject({
        level: 25,
        module: 'sequencer:publisher',
        result: {
          receipt: {
            transactionHash: proposeTxHash,
            blockNumber: '1',
            status: 'success',
            gasUsed: '300000',
            effectiveGasPrice: '2',
            logCount: 1,
          },
        },
      });
      expect(line).not.toContain(data);
      expect(JSON.parse(line).result.receipt.logs).toBeUndefined();
      for (const request of JSON.parse(line).requests) {
        expect(request.request.data).toBeUndefined();
      }
      expect(JSON.parse(line).requestCount).toBe(extraRequests + 3);
      expect(JSON.parse(line).omittedRequestCount).toBe(Math.max(0, extraRequests + 3 - 10));
      const actionLogs = [...log.info.mock.calls, ...log.warn.mock.calls, ...log.error.mock.calls].filter(
        ([, context]) => typeof context === 'object' && context !== null && 'receipt' in context,
      );
      expect(actionLogs).toHaveLength(2);
      for (const entry of actionLogs) {
        const actionLine = JSON.stringify(entry, (_, value) => (typeof value === 'bigint' ? value.toString() : value));
        expect(Buffer.byteLength(actionLine)).toBeLessThan(16 * 1024);
        expect(actionLine).not.toContain(data);
      }
    },
  );

  it('bundles propose and vote tx to l1', async () => {
    const checkpoint = new Checkpoint(l2Block.archive, header, [l2Block], l2Block.checkpointNumber);
    const expectedBlobs = await getBlobsPerL1Block(checkpoint.toBlobFields());
    await publisher.enqueueProposeCheckpoint(
      checkpoint,
      CommitteeAttestationsAndSigners.empty(testSignatureContext),
      Signature.empty(),
      0n,
    );

    const { govPayload, voteSig } = mockGovernancePayload();

    rollup.getProposerAt.mockResolvedValueOnce(EthAddress.fromString(mockForwarderAddress));

    expect(
      await publisher.enqueueGovernanceCastSignal(
        govPayload,
        SlotNumber(2),
        EthAddress.fromString(testHarnessAttesterAccount.address),
        msg => testHarnessAttesterAccount.signTypedData(msg),
      ),
    ).toEqual(true);

    forwardSpy.mockResolvedValue({
      receipt: proposeTxReceipt,
      stats: undefined,
      multicallData: '0x',
      state: mock<L1TxState>(),
    });

    await publisher.sendRequests();
    expect(forwardSpy).toHaveBeenCalledTimes(1);
    const blobInput = getPrefixedEthBlobCommitments(expectedBlobs);

    const args = [
      {
        header: header.toViem(),
        archive: toHex(archive),
        oracleInput: {
          feeAssetPriceModifier: 0n,
        },
        bucketHint: 0n,
      },
      CommitteeAttestationsAndSigners.packAttestations([]),
      [],
      Signature.empty().toViemSignature(),
      blobInput,
    ] as const;

    expect(forwardSpy).toHaveBeenCalledWith(
      [
        {
          to: mockRollupAddress,
          data: encodeFunctionData({ abi: RollupAbi, functionName: 'propose', args }),
        },
        {
          to: mockGovernanceProposerAddress,
          data: encodeFunctionData({
            abi: EmpireBaseAbi,
            functionName: 'signalWithSig',
            args: [govPayload.toString(), voteSig.toViemSignature()],
          }),
        },
      ],
      l1TxUtils,
      {
        gasLimit: expect.any(BigInt),
        txTimeoutAt: undefined,
        skipTipSanityCapOnSpeedUps: true,
      },
      expect.objectContaining({
        blobs: expect.any(Array),
      }),
      { gasLimitRequired: true },
    );

    expect(forwardSpy.mock.calls[0][2]?.gasLimit).toBeGreaterThan(2_000_000n);

    // Verify blob data (Buffer comparison requires manual content check)
    const actualBlobConfig = forwardSpy.mock.calls[0][3];
    expect(actualBlobConfig!.blobs).toHaveLength(expectedBlobs.length);
    expectedBlobs.forEach((expectedBlob, i) => {
      expect(Buffer.from(actualBlobConfig!.blobs[i]).equals(expectedBlob.data)).toBe(true);
    });
  });

  it('errors if forwarder tx fails', async () => {
    forwardSpy.mockRejectedValueOnce(new Error()).mockResolvedValueOnce({
      receipt: proposeTxReceipt,
      stats: undefined,
      multicallData: '0x',
      state: mock<L1TxState>(),
    });

    await publisher.enqueueProposeCheckpoint(
      new Checkpoint(l2Block.archive, header, [l2Block], l2Block.checkpointNumber),
      CommitteeAttestationsAndSigners.empty(testSignatureContext),
      Signature.empty(),
      0n,
    );
    const result = await publisher.sendRequests();
    expect(result).toEqual(undefined);
  });

  describe('publisher rotation on send failure', () => {
    let secondL1TxUtils: MockProxy<L1TxUtils>;
    let getNextPublisher: jest.MockedFunction<
      (excludeAddresses: EthAddress[], requirement?: SendCostRequirement) => Promise<L1TxUtils | undefined>
    >;
    let rotatingDateProvider: TestDateProvider;
    let rotatingPublisher: SequencerPublisher;

    beforeEach(() => {
      secondL1TxUtils = mock<L1TxUtils>();
      secondL1TxUtils.getBlockNumber.mockResolvedValue(1n);
      secondL1TxUtils.getSenderAddress.mockReturnValue(EthAddress.random());
      secondL1TxUtils.getSenderBalance.mockResolvedValue(10_000_000_000_000_000_000n); // 10 ETH
      const secondClient = mock<ExtendedViemWalletClient>({ account: { address: EthAddress.random().toString() } });
      secondClient.getGasPrice.mockResolvedValue(1n);
      secondL1TxUtils.client = secondClient;
      secondL1TxUtils.bumpGasLimit.mockImplementation(val => val + (val * 20n) / 100n);
      secondL1TxUtils.simulate.mockResolvedValue({ gasUsed: 1_000_000n, result: '0x' });

      getNextPublisher = jest.fn();

      const epochCache = mock<EpochCache>();
      epochCache.getEpochAndSlotNow.mockReturnValue({
        epoch: EpochNumber(1),
        slot: SlotNumber(2),
        ts: 3n,
        nowMs: 3000n,
      });
      epochCache.getSlotNow.mockReturnValue(SlotNumber(2));
      epochCache.getL1Constants.mockReturnValue(EmptyL1RollupConstants);
      epochCache.getCommittee.mockResolvedValue(
        makeCommitteeLookup({
          committee: [],
          seed: 1n,
          epoch: EpochNumber(1),
          isEscapeHatchOpen: false,
        }),
      );

      rotatingDateProvider = new TestDateProvider();
      rotatingPublisher = new SequencerPublisher(
        {
          ethereumSlotDuration: 12,
          aztecSlotDuration: 36,
          l1ChainId: 1,
          sequencerPublisherPreviousL1BlockWaitTimeoutMs: 8_000,
          sequencerPublisherPreviousL1BlockWaitPollIntervalMs: 500,
        },
        {
          blobClient,
          rollupContract: rollup,
          l1TxUtils,
          epochCache,
          slashingProposerContract,
          governanceProposerContract,
          dateProvider: rotatingDateProvider,
          metrics: l1Metrics,
          lastActions: {},
          getNextPublisher,
        },
      );
    });

    it('rotates to next publisher when forward throws and retries successfully', async () => {
      forwardSpy.mockRejectedValueOnce(new Error('RPC error')).mockResolvedValueOnce({
        receipt: proposeTxReceipt,
        stats: undefined,
        multicallData: '0x',
        state: mock<L1TxState>(),
      });
      getNextPublisher.mockResolvedValueOnce(secondL1TxUtils);

      await rotatingPublisher.enqueueProposeCheckpoint(
        new Checkpoint(l2Block.archive, header, [l2Block], l2Block.checkpointNumber),
        CommitteeAttestationsAndSigners.empty(testSignatureContext),
        Signature.empty(),
        0n,
      );
      const result = await rotatingPublisher.sendRequests();

      expect(forwardSpy).toHaveBeenCalledTimes(2);
      // First call uses original publisher, second uses the rotated one
      expect(forwardSpy).toHaveBeenNthCalledWith(
        1,
        expect.anything(),
        l1TxUtils,
        expect.anything(),
        expect.anything(),
        expect.anything(),
      );
      expect(forwardSpy).toHaveBeenNthCalledWith(
        2,
        expect.anything(),
        secondL1TxUtils,
        expect.anything(),
        expect.anything(),
        expect.anything(),
      );
      // Without a simulated gas limit, the proposal is costed at the gas ceiling it is sent with
      expect(getNextPublisher).toHaveBeenCalledWith([l1TxUtils.getSenderAddress()], {
        gasLimit: MAX_L1_TX_LIMIT,
        blobCount: expect.any(Number),
      });
      // Result is defined (rotation succeeded and tx was sent)
      expect(result).toBeDefined();
      expect(result?.sentActions).toContain('propose');
      // l1TxUtils updated to the one that succeeded
      expect(rotatingPublisher.l1TxUtils).toBe(secondL1TxUtils);
    });

    it('rotates away from a publisher that cannot afford the gas ceiling a fallback bundle is sent with', async () => {
      forwardSpy.mockResolvedValue({
        receipt: proposeTxReceipt,
        stats: undefined,
        multicallData: '0x',
        state: mock<L1TxState>(),
      });
      // Enough for the proposal gas constant at 1 gwei, but not for the MAX_L1_TX_LIMIT the fallback send uses
      const balance = ((PROPOSE_WITH_SETUP_EPOCH_GAS + MAX_L1_TX_LIMIT) / 2n) * 1_000_000_000n;
      l1TxUtils.getSenderBalance.mockResolvedValue(balance);
      getNextPublisher.mockResolvedValueOnce(secondL1TxUtils);

      await rotatingPublisher.enqueueProposeCheckpoint(
        new Checkpoint(l2Block.archive, header, [l2Block], l2Block.checkpointNumber),
        CommitteeAttestationsAndSigners.empty(testSignatureContext),
        Signature.empty(),
        0n,
      );
      const result = await rotatingPublisher.sendRequests();

      expect(forwardSpy).toHaveBeenCalledTimes(1);
      expect(forwardSpy.mock.calls[0][1]).toBe(secondL1TxUtils);
      expect(forwardSpy.mock.calls[0][2]?.gasLimit).toEqual(MAX_L1_TX_LIMIT);
      expect(getNextPublisher).toHaveBeenCalledWith([l1TxUtils.getSenderAddress()], {
        gasLimit: MAX_L1_TX_LIMIT,
        blobCount: expect.any(Number),
      });
      expect(result?.sentActions).toEqual(['propose']);
    });

    it('sends nothing when no publisher can afford the proposal', async () => {
      l1TxUtils.getSenderBalance.mockResolvedValue(1n);
      getNextPublisher.mockResolvedValueOnce(undefined);

      await rotatingPublisher.enqueueProposeCheckpoint(
        new Checkpoint(l2Block.archive, header, [l2Block], l2Block.checkpointNumber),
        CommitteeAttestationsAndSigners.empty(testSignatureContext),
        Signature.empty(),
        0n,
      );
      const result = await rotatingPublisher.sendRequests();

      expect(result).toBeUndefined();
      expect(forwardSpy).not.toHaveBeenCalled();
    });

    it('does not rotate on TimeoutError, re-throws instead', async () => {
      forwardSpy.mockRejectedValueOnce(new TimeoutError('timed out'));

      await rotatingPublisher.enqueueProposeCheckpoint(
        new Checkpoint(l2Block.archive, header, [l2Block], l2Block.checkpointNumber),
        CommitteeAttestationsAndSigners.empty(testSignatureContext),
        Signature.empty(),
        0n,
      );
      // TimeoutError propagates to the outer catch in sendRequests which returns undefined
      const result = await rotatingPublisher.sendRequests();

      expect(result).toBeUndefined();
      expect(getNextPublisher).not.toHaveBeenCalled();
      expect(forwardSpy).toHaveBeenCalledTimes(1);
    });

    it('returns undefined when all publishers are exhausted', async () => {
      forwardSpy
        .mockRejectedValueOnce(new Error('RPC error on first'))
        .mockRejectedValueOnce(new Error('RPC error on second'));
      getNextPublisher.mockResolvedValueOnce(secondL1TxUtils).mockResolvedValueOnce(undefined);

      await rotatingPublisher.enqueueProposeCheckpoint(
        new Checkpoint(l2Block.archive, header, [l2Block], l2Block.checkpointNumber),
        CommitteeAttestationsAndSigners.empty(testSignatureContext),
        Signature.empty(),
        0n,
      );
      const result = await rotatingPublisher.sendRequests();

      expect(forwardSpy).toHaveBeenCalledTimes(2);
      expect(getNextPublisher).toHaveBeenCalledTimes(2);
      expect(result).toBeUndefined();
    });

    it('does not enter the rotation loop when txTimeoutAt is already in the past', async () => {
      const pastTimeout = new Date(Date.now() - 1000);
      await rotatingPublisher.enqueueProposeCheckpoint(
        new Checkpoint(l2Block.archive, header, [l2Block], l2Block.checkpointNumber),
        CommitteeAttestationsAndSigners.empty(testSignatureContext),
        Signature.empty(),
        0n,
        { txTimeoutAt: pastTimeout },
      );
      const result = await rotatingPublisher.sendRequests();

      expect(result).toBeUndefined();
      expect(forwardSpy).not.toHaveBeenCalled();
      expect(getNextPublisher).not.toHaveBeenCalled();
    });

    it('stops rotating once txTimeoutAt elapses mid-rotation according to dateProvider', async () => {
      // First forward throws; getNextPublisher rotates to a new publisher; but by then the
      // deadline has elapsed according to dateProvider (even though wall-clock time has not
      // reached futureTimeout) and the rotation loop should bail before the second forward call.
      const futureTimeout = new Date(rotatingDateProvider.now() + 60_000);
      forwardSpy.mockImplementationOnce(() => {
        rotatingDateProvider.setTime(futureTimeout.getTime() + 5_000);
        return Promise.reject(new Error('RPC error on first'));
      });
      getNextPublisher.mockResolvedValueOnce(secondL1TxUtils);

      await rotatingPublisher.enqueueProposeCheckpoint(
        new Checkpoint(l2Block.archive, header, [l2Block], l2Block.checkpointNumber),
        CommitteeAttestationsAndSigners.empty(testSignatureContext),
        Signature.empty(),
        0n,
        { txTimeoutAt: futureTimeout },
      );
      const result = await rotatingPublisher.sendRequests();

      expect(result).toBeUndefined();
      // forward was attempted exactly once (the first publisher); rotation was aborted before
      // the second attempt because the deadline had passed.
      expect(forwardSpy).toHaveBeenCalledTimes(1);
    });

    it('does not rotate when forward throws MulticallForwarderRevertedError (on-chain failure)', async () => {
      forwardSpy.mockRejectedValueOnce(
        new MulticallForwarderRevertedError({ ...proposeTxReceipt, status: 'reverted' }),
      );

      await rotatingPublisher.enqueueProposeCheckpoint(
        new Checkpoint(l2Block.archive, header, [l2Block], l2Block.checkpointNumber),
        CommitteeAttestationsAndSigners.empty(testSignatureContext),
        Signature.empty(),
        0n,
      );
      const result = await rotatingPublisher.sendRequests();

      expect(forwardSpy).toHaveBeenCalledTimes(1);
      expect(getNextPublisher).not.toHaveBeenCalled();
      expect(result).toBeUndefined();
    });
  });

  it('does not send propose tx if rollup validation fails', async () => {
    await publisher.enqueueProposeCheckpoint(
      new Checkpoint(l2Block.archive, header, [l2Block], l2Block.checkpointNumber),
      CommitteeAttestationsAndSigners.empty(testSignatureContext),
      Signature.empty(),
      0n,
    );

    // Simulate the bundle-level validate returning a failed entry for the propose call.
    // When all entries fail, bundleSimulate returns undefined and sendRequests returns undefined.
    const failedResult = encodeFunctionResult({
      abi: multicall3Abi,
      functionName: 'aggregate3',
      result: [{ success: false, returnData: '0x' }],
    });
    l1TxUtils.simulate.mockResolvedValueOnce({ gasUsed: 0n, result: failedResult });

    const result = await publisher.sendRequests();
    expect(result).toEqual(undefined);
    expect(forwardSpy).not.toHaveBeenCalled();
    expect(l1TxUtils.simulate).toHaveBeenCalledTimes(1);
  });

  it('validates checkpoint headers when L1 head is already at the L2 slot boundary', async () => {
    epochCache.getL1Constants.mockReturnValue({
      ...EmptyL1RollupConstants,
      l1GenesisTime: 1000n,
      slotDuration: 72,
      ethereumSlotDuration: 12,
    });
    const slotStartTimestamp = 1360n;
    rollup.validateCheckpointHeaderAndInbox.mockImplementation((_l1TxUtils, _args, opts) => {
      if (opts.time <= slotStartTimestamp) {
        throw new Error(`simulated block timestamp must be greater than parent timestamp`);
      }
      return Promise.resolve(3n);
    });

    const header = CheckpointHeader.random({ slotNumber: SlotNumber(5) });
    await expect(
      publisher.validateCheckpointHeaderAndInbox(header, {
        expectedTotal: 7n,
        expectedParentCheckpointNumber: CheckpointNumber(2),
      }),
    ).resolves.toBe(3n);
    // Simulated at the last L1 slot of L2 slot 5: 1000 + 5 * 72 + 72 - 12.
    expect(rollup.validateCheckpointHeaderAndInbox).toHaveBeenCalledWith(
      l1TxUtils,
      expect.objectContaining({ expectedTotal: 7n, expectedParentCheckpointNumber: 2n, flags: { ignoreDA: true } }),
      expect.objectContaining({ time: 1420n }),
    );
  });

  it('simulates request bundles at the last L1 timestamp within the target L2 slot', async () => {
    epochCache.getL1Constants.mockReturnValue({
      ...EmptyL1RollupConstants,
      l1GenesisTime: 1000n,
      slotDuration: 72,
      ethereumSlotDuration: 12,
    });
    publisher.addRequest({
      action: 'invalidate-by-invalid-attestation',
      request: { to: mockRollupAddress, data: '0xdeadbeef' },
      lastValidL2Slot: SlotNumber(5),
      checkSuccess: () => true,
    });
    forwardSpy.mockResolvedValue({
      receipt: proposeTxReceipt,
      stats: undefined,
      multicallData: '0x',
      state: mock<L1TxState>(),
    });

    await publisher.sendRequests(SlotNumber(5));

    expect(l1TxUtils.simulate.mock.calls[0][1]).toEqual({
      time: 1420n,
      gasLimit: MAX_L1_TX_LIMIT * 2n,
    });
  });

  describe('bundle gas cap across the Amsterdam fork', () => {
    const gasNeeded = 30_000_000n;

    beforeEach(() => {
      publisher.addRequest({
        action: 'execute-slash',
        request: { to: mockRollupAddress, data: '0xdeadbeef' },
        lastValidL2Slot: SlotNumber(Number(publisher.getCurrentL2Slot()) + 2),
        checkSuccess: () => true,
      });
      // The bundle reverts in simulation unless it is given enough gas.
      l1TxUtils.simulate.mockImplementation(request =>
        Promise.resolve({
          gasUsed: gasNeeded,
          result: encodeFunctionResult({
            abi: multicall3Abi,
            functionName: 'aggregate3',
            result: [{ success: request.gas !== undefined && request.gas >= gasNeeded, returnData: '0x' }],
          }),
        }),
      );
      forwardSpy.mockResolvedValue({
        receipt: proposeTxReceipt,
        stats: undefined,
        multicallData: '0x',
        state: mock<L1TxState>(),
      });
    });

    it('drops a bundle that needs more than MAX_L1_TX_LIMIT gas before Amsterdam', async () => {
      l1TxUtils.getBlock.mockResolvedValue(makeL1Block(12n));

      const result = await publisher.sendRequests();

      expect(result).toBeUndefined();
      expect(forwardSpy).not.toHaveBeenCalled();
    });

    it('sends a bundle above MAX_L1_TX_LIMIT gas once the latest L1 block is post-Amsterdam', async () => {
      const amsterdamBlock = { ...makeL1Block(12n), blockAccessListHash: toHex(1, { size: 32 }) };
      l1TxUtils.getBlock.mockResolvedValue(amsterdamBlock);

      const result = await publisher.sendRequests();

      expect(result?.sentActions).toEqual(['execute-slash']);
      // ceil(30_000_000 * 64 / 63) = 30_476_191, bumped by 20%.
      expect(forwardSpy.mock.calls[0][2]?.gasLimit).toEqual(36_571_429n);
    });
  });

  describe('bundle affordability at send time', () => {
    const gwei = 1_000_000_000n;

    const addRequest = (action: Action) =>
      publisher.addRequest({
        action,
        request: { to: mockRollupAddress, data: toHex(Actions.indexOf(action) + 1, { size: 4 }) },
        lastValidL2Slot: SlotNumber(Number(publisher.getCurrentL2Slot()) + 2),
        checkSuccess: () => true,
      });

    /** Bundle simulation where every entry succeeds and gas used grows with the number of entries. */
    const simulateAllSucceed = (gasPerEntry: bigint) =>
      l1TxUtils.simulate.mockImplementation(request => {
        const { args } = decodeFunctionData({ abi: multicall3Abi, data: request.data! });
        const calls = args[0] as readonly unknown[];
        return Promise.resolve({
          gasUsed: gasPerEntry * BigInt(calls.length),
          result: encodeFunctionResult({
            abi: multicall3Abi,
            functionName: 'aggregate3',
            result: calls.map(() => ({ success: true, returnData: '0x' as Hex })),
          }),
        });
      });

    /** Cost of sending a bundle simulated at the given gas, at 1 gwei, mirroring the bundle gas limit derivation. */
    const costOf = (gasUsed: bigint) => {
      const withEip150 = (gasUsed * 64n + 62n) / 63n;
      return (withEip150 + (withEip150 * 20n) / 100n) * gwei;
    };

    beforeEach(() => {
      l1TxUtils.getFeesPerGas.mockResolvedValue({ maxFeePerGas: gwei, maxPriorityFeePerGas: 1n });
      forwardSpy.mockResolvedValue({
        receipt: proposeTxReceipt,
        stats: undefined,
        multicallData: '0x',
        state: mock<L1TxState>(),
      });
      simulateAllSucceed(1_000_000n);
    });

    it('drops optional votes when the publisher cannot afford the full bundle but can afford the proposal', async () => {
      addRequest('propose');
      addRequest('governance-signal');
      addRequest('vote-offenses');
      l1TxUtils.getSenderBalance.mockResolvedValue(costOf(1_000_000n));

      const result = await publisher.sendRequests();

      expect(result?.sentActions).toEqual(['propose']);
      expect(result?.failedActions).toEqual(expect.arrayContaining(['governance-signal', 'vote-offenses']));
      expect(forwardSpy).toHaveBeenCalledTimes(1);
      expect(forwardSpy.mock.calls[0][0]).toHaveLength(1);
    });

    it('sends the full bundle when the publisher can afford it', async () => {
      addRequest('propose');
      addRequest('governance-signal');
      l1TxUtils.getSenderBalance.mockResolvedValue(costOf(2_000_000n));

      const result = await publisher.sendRequests();

      expect(result?.sentActions).toEqual(['propose', 'governance-signal']);
    });

    it('never splits an invalidation from its proposal and sends nothing when unaffordable', async () => {
      addRequest('invalidate-by-invalid-attestation');
      addRequest('propose');
      addRequest('governance-signal');
      l1TxUtils.getSenderBalance.mockResolvedValue(costOf(2_000_000n) - 1n);

      const result = await publisher.sendRequests();

      expect(result).toBeUndefined();
      expect(forwardSpy).not.toHaveBeenCalled();
    });

    it('does not check affordability for a votes-only bundle', async () => {
      addRequest('governance-signal');
      addRequest('vote-offenses');
      l1TxUtils.getSenderBalance.mockResolvedValue(0n);

      const result = await publisher.sendRequests();

      expect(result?.sentActions).toEqual(['governance-signal', 'vote-offenses']);
    });

    it('does not send a proposal from a publisher backed off for insufficient funds', async () => {
      addRequest('propose');
      l1TxUtils.isBackedOffForInsufficientFunds.mockReturnValue(true);

      const result = await publisher.sendRequests();

      expect(result).toBeUndefined();
      expect(forwardSpy).not.toHaveBeenCalled();
    });
  });

  describe('bundleSimulate second-pass re-decode', () => {
    const addTwoRequests = () => {
      const currentL2Slot = publisher.getCurrentL2Slot();
      publisher.addRequest({
        action: 'invalidate-by-invalid-attestation',
        request: { to: mockRollupAddress, data: '0xdeadbeef' },
        lastValidL2Slot: SlotNumber(Number(currentL2Slot) + 2),
        checkSuccess: () => true,
      });
      publisher.addRequest({
        action: 'propose',
        request: {
          to: mockRollupAddress,
          data: encodeFunctionData({
            abi: EmpireBaseAbi,
            functionName: 'signal',
            args: [EthAddress.random().toString()],
          }),
        },
        lastValidL2Slot: SlotNumber(Number(currentL2Slot) + 2),
        checkSuccess: () => true,
      });
    };

    it('drops an entry that still reverts in the second-pass re-simulate', async () => {
      addTwoRequests();

      // First simulate: invalidate succeeds, propose fails.
      const firstResult = encodeFunctionResult({
        abi: multicall3Abi,
        functionName: 'aggregate3',
        result: [
          { success: true, returnData: '0x' },
          { success: false, returnData: '0x' },
        ],
      });
      // Second simulate (reduced bundle with only invalidate): that entry also fails.
      const secondResult = encodeFunctionResult({
        abi: multicall3Abi,
        functionName: 'aggregate3',
        result: [{ success: false, returnData: '0x' }],
      });

      l1TxUtils.simulate
        .mockResolvedValueOnce({ gasUsed: 500_000n, result: firstResult })
        .mockResolvedValueOnce({ gasUsed: 0n, result: secondResult });

      const result = await publisher.sendRequests();

      // Both passes dropped everything — should abort.
      expect(result).toBeUndefined();
      expect(forwardSpy).not.toHaveBeenCalled();
      expect(l1TxUtils.simulate).toHaveBeenCalledTimes(2);
    });

    it('sends only survivors after second-pass re-simulate filters additional failures', async () => {
      addTwoRequests();

      // First simulate: both succeed initially.
      // (Simulate a case where second-pass further trims — to test the path where
      // first pass survivors differ from second pass survivors.)
      const firstResult = encodeFunctionResult({
        abi: multicall3Abi,
        functionName: 'aggregate3',
        result: [
          { success: true, returnData: '0x' },
          { success: false, returnData: '0x' },
        ],
      });
      // Second simulate (reduced bundle with only invalidate): that one succeeds.
      const secondResult = encodeFunctionResult({
        abi: multicall3Abi,
        functionName: 'aggregate3',
        result: [{ success: true, returnData: '0x' }],
      });

      l1TxUtils.simulate
        .mockResolvedValueOnce({ gasUsed: 500_000n, result: firstResult })
        .mockResolvedValueOnce({ gasUsed: 300_000n, result: secondResult });

      forwardSpy.mockResolvedValue({
        receipt: proposeTxReceipt,
        stats: undefined,
        multicallData: '0x',
        state: mock<L1TxState>(),
      });

      const result = await publisher.sendRequests();

      expect(result).toBeDefined();
      // Only the invalidate survivor was sent.
      expect(result?.sentActions).toEqual(['invalidate-by-invalid-attestation']);
      expect(forwardSpy).toHaveBeenCalledTimes(1);
      expect(l1TxUtils.simulate).toHaveBeenCalledTimes(2);
    });

    it('preserves first-pass survivors when second-pass simulate returns fallback', async () => {
      addTwoRequests();

      // First simulate: propose fails, invalidate survives.
      const firstResult = encodeFunctionResult({
        abi: multicall3Abi,
        functionName: 'aggregate3',
        result: [
          { success: true, returnData: '0x' },
          { success: false, returnData: '0x' },
        ],
      });
      // Second simulate: fallback (eth_simulateV1 not supported on the reduced bundle).
      l1TxUtils.simulate
        .mockResolvedValueOnce({ gasUsed: 500_000n, result: firstResult })
        .mockResolvedValueOnce({ gasUsed: 1_000_000n, result: '0x' });

      forwardSpy.mockResolvedValue({
        receipt: proposeTxReceipt,
        stats: undefined,
        multicallData: '0x',
        state: mock<L1TxState>(),
      });

      const result = await publisher.sendRequests();

      // Second-pass fallback must NOT re-include the propose entry that first-pass dropped.
      expect(result).toBeDefined();
      expect(result?.sentActions).toEqual(['invalidate-by-invalid-attestation']);
      expect(result?.failedActions).toEqual(['propose']);
      expect(forwardSpy).toHaveBeenCalledTimes(1);
      expect(forwardSpy.mock.calls[0][2]?.gasLimit).toEqual(MAX_L1_TX_LIMIT);
      // The forwarded bundle should only contain the survivor.
      expect(forwardSpy.mock.calls[0][0]).toHaveLength(1);
      expect(l1TxUtils.simulate).toHaveBeenCalledTimes(2);
    });
  });

  it('does not send requests if interrupted', async () => {
    forwardSpy.mockImplementationOnce(
      () =>
        sleep(10, {
          receipt: proposeTxReceipt,
          stats: undefined,
          multicallData: '0x',
          state: {} as L1TxState,
        }) as Promise<{
          receipt: TransactionReceipt;
          stats: undefined;
          multicallData: Hex;
          state: L1TxState;
        }>,
    );
    await publisher.enqueueProposeCheckpoint(
      new Checkpoint(l2Block.archive, header, [l2Block], l2Block.checkpointNumber),
      CommitteeAttestationsAndSigners.empty(testSignatureContext),
      Signature.empty(),
      0n,
    );
    publisher.interrupt();
    const resultPromise = publisher.sendRequests();
    const result = await resultPromise;

    expect(result).toEqual(undefined);
    expect(forwardSpy).not.toHaveBeenCalled();
    expect(publisher['requests'].length).toEqual(0);
    expect(l1TxUtils.interrupt).toHaveBeenCalledTimes(1);
  });

  it('does not interrupt or restart a shared L1TxUtils while another role is active, but still cancels its own send', async () => {
    l1TxUtils.loadStateAndResumeMonitoring.mockResolvedValue();
    l1TxUtils.waitMonitoringStopped.mockResolvedValue();
    const sharedSender = new SharedL1Sender<L1TxUtils>(l1TxUtils);
    const sequencerManager = new PublisherManager([new Publisher(sharedSender)], {});
    const proverManager = new PublisherManager([new Publisher(sharedSender)], {});

    await sequencerManager.start();
    await proverManager.start();
    l1TxUtils.interrupt.mockClear();
    l1TxUtils.restart.mockClear();

    const sharedPublisher = new SequencerPublisher(
      {
        l1ChainId: 1,
        ethereumSlotDuration: 12,
        aztecSlotDuration: 36,
        sequencerPublisherPreviousL1BlockWaitTimeoutMs: 8_000,
        sequencerPublisherPreviousL1BlockWaitPollIntervalMs: 500,
      },
      {
        log,
        blobClient,
        rollupContract: rollup,
        l1TxUtils,
        canInterruptSender: utils => !sequencerManager.isSharedSender(utils),
        epochCache,
        slashingProposerContract,
        governanceProposerContract,
        dateProvider,
        metrics: l1Metrics,
        lastActions: {},
      },
    );

    await sharedPublisher.enqueueProposeCheckpoint(
      new Checkpoint(l2Block.archive, header, [l2Block], l2Block.checkpointNumber),
      CommitteeAttestationsAndSigners.empty(testSignatureContext),
      Signature.empty(),
      0n,
    );

    sharedPublisher.interrupt();
    expect(l1TxUtils.interrupt).not.toHaveBeenCalled();
    expect(await sharedPublisher.sendRequests()).toBeUndefined();
    expect(forwardSpy).not.toHaveBeenCalled();

    sharedPublisher.restart();
    expect(l1TxUtils.restart).not.toHaveBeenCalled();

    // Once the prover stops, the sender is single-role again and interrupt reaches l1TxUtils.
    await proverManager.stop();
    sharedPublisher.interrupt();
    expect(l1TxUtils.interrupt).toHaveBeenCalledTimes(1);

    await sequencerManager.stop();
    sharedPublisher.dispose();
  });

  it('does not sleep in sendRequestsAt if interrupted beforehand', async () => {
    // A target slot far enough in the future that sendRequestsAt would sleep for ~1 hour
    // (EmptyL1RollupConstants has slotDuration 1s and l1GenesisTime 0, so slot N starts at N seconds).
    const targetSlot = SlotNumber(Math.ceil(Date.now() / 1000) + 3600);
    publisher.interrupt();

    let timeout: NodeJS.Timeout | undefined;
    try {
      const result = await Promise.race([
        publisher.sendRequestsAt(targetSlot),
        new Promise<'timed-out'>(resolve => {
          timeout = setTimeout(() => resolve('timed-out'), 1000);
        }),
      ]);
      expect(result).toBeUndefined();
    } finally {
      if (timeout) {
        clearTimeout(timeout);
      }
    }
  });

  it('waits for the previous L1 block before sending scheduled requests', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] });
    try {
      // EmptyL1RollupConstants has l1GenesisTime=0 and slotDuration=1s. With the publisher's
      // ethereumSlotDuration=12s, slot 112 has submitAfter=100s.
      jest.setSystemTime(new Date(100_000));
      const targetSlot = SlotNumber(112);
      const sendSpy = jest.spyOn(publisher, 'sendRequests').mockResolvedValue(undefined);
      l1TxUtils.getBlock.mockResolvedValueOnce(makeL1Block(99n)).mockResolvedValueOnce(makeL1Block(100n));

      const resultPromise = publisher.sendRequestsAt(targetSlot);
      await jest.advanceTimersByTimeAsync(499);

      expect(sendSpy).not.toHaveBeenCalled();

      await jest.advanceTimersByTimeAsync(1);
      await jest.advanceTimersByTimeAsync(500);
      await expect(resultPromise).resolves.toBeUndefined();

      expect(sendSpy).toHaveBeenCalledWith(targetSlot);
      expect(l1TxUtils.getBlock).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it('sends scheduled requests if the previous L1 block wait times out', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] });
    try {
      jest.setSystemTime(new Date(100_000));
      const targetSlot = SlotNumber(112);
      const sendSpy = jest.spyOn(publisher, 'sendRequests').mockResolvedValue(undefined);
      l1TxUtils.getBlock.mockResolvedValue(makeL1Block(99n));

      const resultPromise = publisher.sendRequestsAt(targetSlot);
      await jest.advanceTimersByTimeAsync(8_000);
      await jest.advanceTimersByTimeAsync(500);

      await expect(resultPromise).resolves.toBeUndefined();
      expect(sendSpy).toHaveBeenCalledWith(targetSlot);
      expect(l1TxUtils.getBlock).toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('uses configured previous L1 block wait timing for scheduled requests', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] });
    try {
      jest.setSystemTime(new Date(100_000));
      const configuredPublisher = new SequencerPublisher(
        {
          ethereumSlotDuration: 12,
          aztecSlotDuration: 36,
          l1ChainId: 1,
          sequencerPublisherPreviousL1BlockWaitTimeoutMs: 1_000,
          sequencerPublisherPreviousL1BlockWaitPollIntervalMs: 250,
        },
        {
          blobClient,
          rollupContract: rollup,
          l1TxUtils,
          epochCache,
          slashingProposerContract,
          governanceProposerContract,
          dateProvider,
          metrics: l1Metrics,
          lastActions: {},
        },
      );
      const targetSlot = SlotNumber(112);
      const sendSpy = jest.spyOn(configuredPublisher, 'sendRequests').mockResolvedValue(undefined);
      l1TxUtils.getBlock.mockResolvedValue(makeL1Block(99n));

      const resultPromise = configuredPublisher.sendRequestsAt(targetSlot);
      await jest.advanceTimersByTimeAsync(999);

      expect(sendSpy).not.toHaveBeenCalled();

      await jest.advanceTimersByTimeAsync(1);
      await jest.advanceTimersByTimeAsync(250);
      await expect(resultPromise).resolves.toBeUndefined();

      expect(sendSpy).toHaveBeenCalledWith(targetSlot);
      expect(l1TxUtils.getBlock).toHaveBeenCalledTimes(4);
    } finally {
      jest.useRealTimers();
    }
  });

  it('does not send requests if no valid requests are found', async () => {
    publisher.addRequest({
      action: 'propose',
      request: {
        to: mockRollupAddress,
        data: encodeFunctionData({
          abi: EmpireBaseAbi,
          functionName: 'signal',
          args: [EthAddress.random().toString()],
        }),
      },
      lastValidL2Slot: SlotNumber(1),
      checkSuccess: () => true,
    });

    const resultPromise = publisher.sendRequests();
    const result = await resultPromise;

    expect(result).toEqual(undefined);
    expect(forwardSpy).not.toHaveBeenCalled();
    expect(publisher['requests'].length).toEqual(0);
  });

  it('does not include gas config from expired requests', async () => {
    const currentL2Slot = publisher.getCurrentL2Slot();

    // Add an expired request with a gas config
    publisher.addRequest({
      action: 'vote-offenses',
      request: {
        to: mockRollupAddress,
        data: encodeFunctionData({
          abi: EmpireBaseAbi,
          functionName: 'signal',
          args: [EthAddress.random().toString()],
        }),
      },
      lastValidL2Slot: SlotNumber(1), // expired
      gasConfig: { gasLimit: 500_000n },
      checkSuccess: () => true,
    });

    // Add a valid request with a gas config
    publisher.addRequest({
      action: 'propose',
      request: {
        to: mockRollupAddress,
        data: encodeFunctionData({
          abi: EmpireBaseAbi,
          functionName: 'signal',
          args: [EthAddress.random().toString()],
        }),
      },
      lastValidL2Slot: SlotNumber(Number(currentL2Slot) + 10), // valid
      gasConfig: { gasLimit: 100_000n },
      checkSuccess: () => true,
    });

    forwardSpy.mockResolvedValue({
      receipt: proposeTxReceipt,
      stats: undefined,
      multicallData: '0x',
      state: mock<L1TxState>(),
    });

    await publisher.sendRequests();

    expect(forwardSpy).toHaveBeenCalledTimes(1);
    // The expired request (500_000) is filtered before bundle simulate.
    // Bundle simulate returns '0x' (fallback), so gasLimit comes from MAX_L1_TX_LIMIT,
    // not from per-request gasConfig — the expired request's gasLimit has no effect.
    const txConfig = forwardSpy.mock.calls[0][2];
    expect(txConfig?.gasLimit).toEqual(MAX_L1_TX_LIMIT);
  });

  it('does not signal for payload when quorum is reached', async () => {
    const { govPayload } = mockGovernancePayload();

    governanceProposerContract.getRoundInfo.mockResolvedValue({
      lastSignalSlot: SlotNumber(1),
      payloadWithMostSignals: govPayload.toString(),
      quorumReached: true,
      executed: false,
    });

    expect(
      await publisher.enqueueGovernanceCastSignal(
        govPayload,
        SlotNumber(2),
        EthAddress.fromString(testHarnessAttesterAccount.address),
        msg => testHarnessAttesterAccount.signTypedData(msg),
      ),
    ).toEqual(false);
  });

  it('does not signal for payload with empty code', async () => {
    const { govPayload } = mockGovernancePayload();
    // isPayloadEmpty now lives on GovernanceProposerContract, not L1TxUtils.
    governanceProposerContract.isPayloadEmpty.mockResolvedValue(true);

    expect(
      await publisher.enqueueGovernanceCastSignal(
        govPayload,
        SlotNumber(2),
        EthAddress.fromString(testHarnessAttesterAccount.address),
        msg => testHarnessAttesterAccount.signTypedData(msg),
      ),
    ).toEqual(false);
  });

  it('stops signalling when payload has a live proposal', async () => {
    const { govPayload } = mockGovernancePayload();
    governanceProposerContract.getPayloadProposalStatus.mockResolvedValue('live');

    expect(
      await publisher.enqueueGovernanceCastSignal(
        govPayload,
        SlotNumber(2),
        EthAddress.fromString(testHarnessAttesterAccount.address),
        msg => testHarnessAttesterAccount.signTypedData(msg),
      ),
    ).toEqual(false);
  });

  it('continues signalling when payload has no proposal', async () => {
    const { govPayload } = mockGovernancePayload();
    governanceProposerContract.getPayloadProposalStatus.mockResolvedValue('none');

    expect(
      await publisher.enqueueGovernanceCastSignal(
        govPayload,
        SlotNumber(2),
        EthAddress.fromString(testHarnessAttesterAccount.address),
        msg => testHarnessAttesterAccount.signTypedData(msg),
      ),
    ).toEqual(true);
  });

  it('stops signalling when the payload was already executed by governance', async () => {
    // Regression for a mainnet incident: a node kept signalling a payload whose proposal had already
    // been executed, wasting gas on a signal the canonical rollup would reject every slot.
    const { govPayload } = mockGovernancePayload();
    governanceProposerContract.getPayloadProposalStatus.mockResolvedValue('executed');

    expect(
      await publisher.enqueueGovernanceCastSignal(
        govPayload,
        SlotNumber(2),
        EthAddress.fromString(testHarnessAttesterAccount.address),
        msg => testHarnessAttesterAccount.signTypedData(msg),
      ),
    ).toEqual(false);
  });

  it('signals an executed payload when the force flag is set', async () => {
    // For payloads deliberately designed to be re-executed, operators can opt back into signalling.
    const { govPayload } = mockGovernancePayload();
    governanceProposerContract.getPayloadProposalStatus.mockResolvedValue('executed');
    publisher['config'].governanceProposerForcePayloadVote = true;

    expect(
      await publisher.enqueueGovernanceCastSignal(
        govPayload,
        SlotNumber(2),
        EthAddress.fromString(testHarnessAttesterAccount.address),
        msg => testHarnessAttesterAccount.signTypedData(msg),
      ),
    ).toEqual(true);
  });

  it('still stops signalling a live payload even with the force flag set', async () => {
    // The force flag only overrides the executed verdict; a live proposal must still suppress the signal.
    const { govPayload } = mockGovernancePayload();
    governanceProposerContract.getPayloadProposalStatus.mockResolvedValue('live');
    publisher['config'].governanceProposerForcePayloadVote = true;

    expect(
      await publisher.enqueueGovernanceCastSignal(
        govPayload,
        SlotNumber(2),
        EthAddress.fromString(testHarnessAttesterAccount.address),
        msg => testHarnessAttesterAccount.signTypedData(msg),
      ),
    ).toEqual(false);
  });

  it('does not signal when the configured rollup is not canonical', async () => {
    const { govPayload } = mockGovernancePayload();
    governanceProposerContract.getRollupAddress.mockResolvedValue(EthAddress.random());

    expect(
      await publisher.enqueueGovernanceCastSignal(
        govPayload,
        SlotNumber(2),
        EthAddress.fromString(testHarnessAttesterAccount.address),
        msg => testHarnessAttesterAccount.signTypedData(msg),
      ),
    ).toEqual(false);
  });

  it('re-checks on every call without caching, so re-signaling resumes if a proposal becomes terminal', async () => {
    const { govPayload } = mockGovernancePayload();
    // Simulates a payload with a live proposal in slot 2 whose proposal becomes re-signalable (e.g.
    // Rejected/Dropped/Expired) by slot 3. The contracts allow re-signaling the same payload in a
    // later round once the previous proposal is dead, so the publisher must re-check each slot
    // rather than cache the first `live` result indefinitely.
    governanceProposerContract.getPayloadProposalStatus.mockResolvedValueOnce('live').mockResolvedValueOnce('none');

    expect(
      await publisher.enqueueGovernanceCastSignal(
        govPayload,
        SlotNumber(2),
        EthAddress.fromString(testHarnessAttesterAccount.address),
        msg => testHarnessAttesterAccount.signTypedData(msg),
      ),
    ).toEqual(false);

    expect(
      await publisher.enqueueGovernanceCastSignal(
        govPayload,
        SlotNumber(3),
        EthAddress.fromString(testHarnessAttesterAccount.address),
        msg => testHarnessAttesterAccount.signTypedData(msg),
      ),
    ).toEqual(true);

    expect(governanceProposerContract.getPayloadProposalStatus).toHaveBeenCalledTimes(2);
  });

  it('fails open on persistent RPC failure and signals anyway', async () => {
    // Failing closed (skipping the signal) on transient RPC errors would let a flaky L1 endpoint
    // silence governance participation entirely. Failing open at worst produces a duplicate signal
    // that the contract simply counts alongside others in the round.
    const { govPayload } = mockGovernancePayload();
    governanceProposerContract.getPayloadProposalStatus.mockRejectedValue(new Error('RPC error'));

    expect(
      await publisher.enqueueGovernanceCastSignal(
        govPayload,
        SlotNumber(2),
        EthAddress.fromString(testHarnessAttesterAccount.address),
        msg => testHarnessAttesterAccount.signTypedData(msg),
      ),
    ).toEqual(true);
  });

  it('re-checks each call (no caching of none results)', async () => {
    const { govPayload } = mockGovernancePayload();
    governanceProposerContract.getPayloadProposalStatus.mockResolvedValueOnce('none').mockResolvedValueOnce('live');

    // First call: no proposal, signalling proceeds
    expect(
      await publisher.enqueueGovernanceCastSignal(
        govPayload,
        SlotNumber(2),
        EthAddress.fromString(testHarnessAttesterAccount.address),
        msg => testHarnessAttesterAccount.signTypedData(msg),
      ),
    ).toEqual(true);

    // Second call: live proposal now exists, signalling stops
    expect(
      await publisher.enqueueGovernanceCastSignal(
        govPayload,
        SlotNumber(3),
        EthAddress.fromString(testHarnessAttesterAccount.address),
        msg => testHarnessAttesterAccount.signTypedData(msg),
      ),
    ).toEqual(false);

    expect(governanceProposerContract.getPayloadProposalStatus).toHaveBeenCalledTimes(2);
  });

  describe('failed-tx store: timeout fees-per-gas ladder (integration)', () => {
    let storeDir: string;
    let storedPublisher: SequencerPublisher;

    beforeEach(async () => {
      storeDir = await mkdtemp(join(tmpdir(), 'failed-tx-store-'));
      const config = {
        ...defaultL1TxUtilsConfig,
        l1RpcUrls: ['http://127.0.0.1:8545'],
        l1ChainId: 1,
        ethereumSlotDuration: 12,
        aztecSlotDuration: 36,
        l1TxFailedStore: `file://${storeDir}`,
        sequencerPublisherPreviousL1BlockWaitTimeoutMs: 8_000,
        sequencerPublisherPreviousL1BlockWaitPollIntervalMs: 500,
      };

      storedPublisher = new SequencerPublisher(config, {
        blobClient,
        rollupContract: rollup,
        l1TxUtils,
        epochCache,
        slashingProposerContract,
        governanceProposerContract,
        dateProvider: new TestDateProvider(),
        metrics: l1Metrics,
        lastActions: {},
      });
      storedPublisher.l1TxUtils = l1TxUtils;
    });

    afterEach(async () => {
      await rm(storeDir, { recursive: true, force: true });
    });

    it('writes the fees-per-gas ladder into the failed-tx record when a propose times out', async () => {
      const ladder = {
        feesPerGasHistory: [
          { maxFeePerGas: 100n, maxPriorityFeePerGas: 1n },
          { maxFeePerGas: 150n, maxPriorityFeePerGas: 3n },
        ],
        finalFeesPerGas: { maxFeePerGas: 150n, maxPriorityFeePerGas: 3n },
        attempts: 2,
        nonce: 5,
        gasLimit: 21_000n,
      };
      forwardSpy.mockRejectedValueOnce(new L1TxTimeoutError('timed out', ladder));

      await storedPublisher.enqueueProposeCheckpoint(
        new Checkpoint(l2Block.archive, header, [l2Block], l2Block.checkpointNumber),
        CommitteeAttestationsAndSigners.empty(testSignatureContext),
        Signature.empty(),
        0n,
      );

      const result = await storedPublisher.sendRequests();
      expect(result).toBeUndefined();

      const record = await waitForFailedTxRecord(join(storeDir, 'timeout'));

      expect(record.failureType).toBe('timeout');
      expect(record.gasInfo?.sentFeesPerGasLadder).toEqual([
        { maxFeePerGas: 100n, maxPriorityFeePerGas: 1n },
        { maxFeePerGas: 150n, maxPriorityFeePerGas: 3n },
      ]);
      expect(record.gasInfo?.attempts).toBe(2);
      expect(record.gasInfo?.gasLimit).toBe(21_000n);
      expect(record.gasInfo?.nonce).toBe(5);
    }, 20_000);

    describe('enqueuePruneIfPrunable', () => {
      const pruneData = encodeFunctionData({ abi: RollupAbi, functionName: 'prune', args: [] });

      it('enqueues a prune and bundles it to L1 when the rollup is prunable', async () => {
        rollup.canPruneAtTime.mockResolvedValue(true);

        expect(await publisher.enqueuePruneIfPrunable(SlotNumber(2))).toEqual(true);

        forwardSpy.mockResolvedValue({
          receipt: proposeTxReceipt,
          stats: undefined,
          multicallData: '0x',
          state: {} as L1TxState,
        });
        await publisher.sendRequests();

        expect(forwardSpy).toHaveBeenCalledTimes(1);
        expect(forwardSpy.mock.calls[0][0]).toEqual([{ to: mockRollupAddress, data: pruneData }]);
      });

      it('does not enqueue a prune when the rollup is not prunable', async () => {
        rollup.canPruneAtTime.mockResolvedValue(false);

        expect(await publisher.enqueuePruneIfPrunable(SlotNumber(2))).toEqual(false);

        await publisher.sendRequests();
        expect(forwardSpy).not.toHaveBeenCalled();
      });

      it('does not enqueue a duplicate prune for the same slot', async () => {
        rollup.canPruneAtTime.mockResolvedValue(true);

        expect(await publisher.enqueuePruneIfPrunable(SlotNumber(2))).toEqual(true);
        expect(await publisher.enqueuePruneIfPrunable(SlotNumber(2))).toEqual(false);
      });

      it('fails closed (skips prune) when canPruneAtTime rejects', async () => {
        rollup.canPruneAtTime.mockRejectedValue(new Error('rpc error'));

        expect(await publisher.enqueuePruneIfPrunable(SlotNumber(2))).toEqual(false);

        await publisher.sendRequests();
        expect(forwardSpy).not.toHaveBeenCalled();
      });
    });

    describe('buildInvalidateCheckpointRequest', () => {
      const checkpointNumber = CheckpointNumber(5);
      const committee = [EthAddress.random(), EthAddress.random()];
      const checkpoint = {
        archive: Fr.random(),
        lastArchive: Fr.random(),
        slotNumber: SlotNumber(1),
        checkpointNumber,
        timestamp: 0n,
      };

      const makeInvalidResult = (verbatimAttestations: ViemCommitteeAttestations): ValidateCheckpointResult => ({
        valid: false,
        reason: 'invalid-attestation',
        checkpoint,
        committee,
        epoch: EpochNumber(1),
        seed: 0n,
        attestors: [],
        invalidIndex: 1,
        attestations: [],
        verbatimAttestations,
      });

      beforeEach(() => {
        rollup.getCheckpointNumber.mockResolvedValue(checkpointNumber);
        rollup.buildInvalidateBadAttestationRequest.mockReturnValue({
          to: mockRollupAddress,
          data: '0x',
          abi: [],
        });
      });

      it('passes the raw packed attestations tuple verbatim to invalidateBadAttestation', async () => {
        const packed = { signatureIndices: '0x80', signaturesOrAddresses: bufferToHex(Buffer.alloc(65, 7)) } as const;
        await publisher.simulateInvalidateCheckpoint(makeInvalidResult(packed));
        expect(rollup.buildInvalidateBadAttestationRequest).toHaveBeenCalledWith(
          checkpointNumber,
          packed,
          committee,
          1,
        );
      });
    });
  });
});
