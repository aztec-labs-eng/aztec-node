import type { EpochCache } from '@aztec-labs/epoch-cache';
import { BlockNumber, CheckpointNumber, IndexWithinCheckpoint, SlotNumber } from '@aztec-labs/foundation/branded-types';
import { times } from '@aztec-labs/foundation/collection';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { Body, CommitteeAttestationsAndSigners, L2Block, type L2BlockSource } from '@aztec-labs/stdlib/block';
import {
  Checkpoint,
  CheckpointReexecutionTracker,
  L1PublishedData,
  PublishedCheckpoint,
} from '@aztec-labs/stdlib/checkpoint';
import type { L1RollupConstants } from '@aztec-labs/stdlib/epoch-helpers';
import type { ITxProvider, P2PApi } from '@aztec-labs/stdlib/interfaces/server';
import type { CoordinationSignatureContext } from '@aztec-labs/stdlib/p2p';
import { CheckpointHeader } from '@aztec-labs/stdlib/rollup';
import { OffenseType } from '@aztec-labs/stdlib/slashing';
import { AppendOnlyTreeSnapshot } from '@aztec-labs/stdlib/trees';
import { BlockHeader, GlobalVariables, TxEffect, TxHash } from '@aztec-labs/stdlib/tx';
import { type MockProxy, mock } from 'jest-mock-extended';

import { WANT_TO_SLASH_EVENT, type WantToSlashArgs } from '../watcher.js';
import { DataWithholdingWatcher } from './data_withholding_watcher.js';

class TestDataWithholdingWatcher extends DataWithholdingWatcher {
  public attestersBySlot = new Map<number, EthAddress[]>();

  protected override extractAttesters(published: PublishedCheckpoint): Promise<EthAddress[]> {
    return Promise.resolve(this.attestersBySlot.get(published.checkpoint.header.slotNumber) ?? []);
  }
}

describe('DataWithholdingWatcher', () => {
  const TOLERANCE = 3;
  const PENALTY = 1_000_000_000_000_000_000n;
  const signatureContext: CoordinationSignatureContext = {
    chainId: 31337,
    rollupAddress: EthAddress.fromNumber(1),
  };

  let epochCache: MockProxy<EpochCache>;
  let l2BlockSource: MockProxy<Pick<L2BlockSource, 'getCheckpoint' | 'getSyncedL2SlotNumber'>>;
  let txProvider: MockProxy<Pick<ITxProvider, 'hasTxs'>>;
  let p2p: MockProxy<Pick<P2PApi, 'getCheckpointAttestationsForSlot' | 'getP2PConnectivity'>>;
  let reexecutionTracker: CheckpointReexecutionTracker;
  let watcher: TestDataWithholdingWatcher;
  let l1Constants: L1RollupConstants;

  beforeEach(() => {
    epochCache = mock<EpochCache>();
    epochCache.getSlotNow.mockReturnValue(SlotNumber(0));
    l2BlockSource = mock<Pick<L2BlockSource, 'getCheckpoint' | 'getSyncedL2SlotNumber'>>();
    txProvider = mock<Pick<ITxProvider, 'hasTxs'>>();
    p2p = mock<Pick<P2PApi, 'getCheckpointAttestationsForSlot' | 'getP2PConnectivity'>>();
    p2p.getCheckpointAttestationsForSlot.mockResolvedValue([]);
    p2p.getP2PConnectivity.mockResolvedValue({ enabled: true, connectedPeers: 5 });
    reexecutionTracker = new CheckpointReexecutionTracker();

    l1Constants = {
      l1StartBlock: 1n,
      l1GenesisTime: 1_700_000_000n,
      slotDuration: 24,
      epochDuration: 8,
      ethereumSlotDuration: 12,
      proofSubmissionEpochs: 1,
      targetCommitteeSize: 48,
    };
    epochCache.getL1Constants.mockReturnValue(l1Constants);

    watcher = new TestDataWithholdingWatcher(
      epochCache as EpochCache,
      l2BlockSource,
      txProvider,
      p2p,
      reexecutionTracker,
      signatureContext,
      {
        slashDataWithholdingPenalty: PENALTY,
        slashDataWithholdingToleranceSlots: TOLERANCE,
      },
    );
  });

  afterEach(async () => {
    await watcher.stop();
  });

  /** Builds a published checkpoint numbered after its slot, whose blocks carry `txCount` otherwise empty txs each. */
  const makePublished = (slot: number, txCount: number, blockCount = 1): PublishedCheckpoint => {
    const checkpointNumber = CheckpointNumber(slot);
    const slotNumber = SlotNumber(slot);
    const blocks = times(
      blockCount,
      i =>
        new L2Block(
          AppendOnlyTreeSnapshot.random(),
          BlockHeader.empty({
            globalVariables: GlobalVariables.empty({ blockNumber: BlockNumber(i + 1), slotNumber }),
          }),
          new Body(times(txCount, () => TxEffect.from({ ...TxEffect.empty(), txHash: TxHash.random() }))),
          checkpointNumber,
          IndexWithinCheckpoint(i),
        ),
    );
    return new PublishedCheckpoint(
      new Checkpoint(AppendOnlyTreeSnapshot.random(), CheckpointHeader.empty({ slotNumber }), blocks, checkpointNumber),
      L1PublishedData.random(),
      [],
      CommitteeAttestationsAndSigners.packAttestations([]),
    );
  };

  /** Configures the synced-slot fallback used by start() and seeds initial slot. */
  const startAtSlot = async (initialSlot: number) => {
    l2BlockSource.getSyncedL2SlotNumber.mockResolvedValue(SlotNumber(initialSlot));
    await watcher.start();
  };

  /** Sets the watcher's "current slot" as seen by `work()` (via the archiver's synced slot). */
  const setSyncedSlot = (slot: number) => l2BlockSource.getSyncedL2SlotNumber.mockResolvedValue(SlotNumber(slot));

  /** Captures emitted slash args. */
  const captureEmits = (): WantToSlashArgs[][] => {
    const captured: WantToSlashArgs[][] = [];
    watcher.on(WANT_TO_SLASH_EVENT, args => captured.push(args));
    return captured;
  };

  /** Mocks `hasTxs` so the given hashes report as missing and all others as present. */
  const mockMissing = (missingHashes: TxHash[]) => {
    const missingSet = new Set(missingHashes.map(h => h.toString()));
    txProvider.hasTxs.mockImplementation((hashes: TxHash[]) =>
      Promise.resolve(hashes.map(h => !missingSet.has(h.toString()))),
    );
  };

  /** Records that this node collected every tx of a proposal with the same txs as the given block. */
  const recordCollected = (published: PublishedCheckpoint, blockIndex: number) => {
    const block = published.checkpoint.blocks[blockIndex];
    reexecutionTracker.recordTxsCollected(
      block.header.getSlot(),
      block.body.txEffects.map(e => e.txHash),
    );
  };

  it('does nothing on a tick before tolerance has elapsed', async () => {
    await startAtSlot(0);
    setSyncedSlot(TOLERANCE - 1);
    const captured = captureEmits();

    await watcher.work();

    expect(l2BlockSource.getCheckpoint).not.toHaveBeenCalled();
    expect(captured).toHaveLength(0);
  });

  it('does not look back before its initial slot', async () => {
    await startAtSlot(100);
    setSyncedSlot(100 + TOLERANCE);
    const captured = captureEmits();

    await watcher.work();

    expect(l2BlockSource.getCheckpoint).not.toHaveBeenCalled();
    expect(captured).toHaveLength(0);
  });

  it('skips slots with no published checkpoint', async () => {
    await startAtSlot(10);
    setSyncedSlot(17);
    l2BlockSource.getCheckpoint.mockResolvedValue(undefined);
    const captured = captureEmits();

    await watcher.work();

    expect(l2BlockSource.getCheckpoint).toHaveBeenCalledWith({ slot: SlotNumber(11) });
    expect(l2BlockSource.getCheckpoint).toHaveBeenCalledWith({ slot: SlotNumber(12) });
    expect(l2BlockSource.getCheckpoint).toHaveBeenCalledWith({ slot: SlotNumber(13) });
    expect(captured).toHaveLength(0);
  });

  it('does not slash when the txs of every published block were collected, even if now missing from the pool', async () => {
    await startAtSlot(10);
    setSyncedSlot(11 + TOLERANCE + 1);

    const slot = 11;
    const published = makePublished(slot, 2, 2);
    l2BlockSource.getCheckpoint.mockResolvedValue(published);
    recordCollected(published, 0);
    recordCollected(published, 1);
    mockMissing(published.checkpoint.blocks.flatMap(b => b.body.txEffects.map(e => e.txHash)));
    watcher.attestersBySlot.set(slot, [EthAddress.random(), EthAddress.random()]);
    const captured = captureEmits();

    await watcher.work();

    expect(captured).toHaveLength(0);
  });

  it("does not skip the probe when the collected txs differ from the published block's", async () => {
    await startAtSlot(10);
    setSyncedSlot(11 + TOLERANCE + 1);

    const slot = 11;
    reexecutionTracker.recordTxsCollected(SlotNumber(slot), [TxHash.random(), TxHash.random()]);
    const published = makePublished(slot, 2);
    l2BlockSource.getCheckpoint.mockResolvedValue(published);
    mockMissing(published.checkpoint.blocks[0].body.txEffects.map(e => e.txHash));
    const attesters = [EthAddress.random(), EthAddress.random()];
    watcher.attestersBySlot.set(slot, attesters);
    const captured = captureEmits();

    await watcher.work();

    expect(captured.flat().map(a => [a.validator, a.offenseType])).toEqual(
      attesters.map(a => [a, OffenseType.DATA_WITHHOLDING]),
    );
  });

  it('does not slash when a block was not collected in time but its txs arrived within the tolerance window', async () => {
    // Missing the re-execution deadline records nothing, but the DW tolerance window gives more time for txs to
    // propagate. The watcher must consult the mempool to decide.
    await startAtSlot(10);
    setSyncedSlot(11 + TOLERANCE + 1);

    const slot = 11;
    const published = makePublished(slot, 2, 2);
    l2BlockSource.getCheckpoint.mockResolvedValue(published);
    recordCollected(published, 0);

    // Mempool now reports both txs as available — late arrival saves the proposer.
    mockMissing([]);
    watcher.attestersBySlot.set(slot, [EthAddress.random()]);
    const captured = captureEmits();

    await watcher.work();

    expect(txProvider.hasTxs).toHaveBeenCalled();
    expect(captured).toHaveLength(0);
  });

  it('slashes when only some blocks were collected and the others have txs missing', async () => {
    await startAtSlot(10);
    setSyncedSlot(11 + TOLERANCE + 1);

    const slot = 11;
    const published = makePublished(slot, 1, 2);
    l2BlockSource.getCheckpoint.mockResolvedValue(published);
    recordCollected(published, 0);

    const missing = published.checkpoint.blocks[1].body.txEffects[0].txHash;
    mockMissing([missing]);
    const attester = EthAddress.random();
    watcher.attestersBySlot.set(slot, [attester]);
    const captured = captureEmits();

    await watcher.work();

    expect(txProvider.hasTxs).toHaveBeenCalled();
    expect(captured).toHaveLength(1);
    expect(captured[0][0].offenseType).toBe(OffenseType.DATA_WITHHOLDING);
  });

  it('does not slash on partial records when mempool probe finds all txs available', async () => {
    await startAtSlot(10);
    setSyncedSlot(11 + TOLERANCE + 1);

    const slot = 11;
    const published = makePublished(slot, 2);
    l2BlockSource.getCheckpoint.mockResolvedValue(published);
    mockMissing([]);
    watcher.attestersBySlot.set(slot, [EthAddress.random()]);
    const captured = captureEmits();

    await watcher.work();

    expect(txProvider.hasTxs).toHaveBeenCalled();
    expect(captured).toHaveLength(0);
  });

  it('emits a slash for the per-checkpoint attesters when mempool probe reports missing', async () => {
    await startAtSlot(10);
    setSyncedSlot(11 + TOLERANCE + 1);

    const slot = 11;
    const published = makePublished(slot, 3);
    const missingHash = published.checkpoint.blocks[0].body.txEffects[0].txHash;
    l2BlockSource.getCheckpoint.mockResolvedValue(published);
    mockMissing([missingHash]);

    const attesterA = EthAddress.random();
    const attesterB = EthAddress.random();
    watcher.attestersBySlot.set(slot, [attesterA, attesterB]);

    const captured = captureEmits();

    await watcher.work();

    expect(captured).toHaveLength(1);
    expect(captured[0]).toEqual([
      {
        validator: attesterA,
        amount: PENALTY,
        offenseType: OffenseType.DATA_WITHHOLDING,
        epochOrSlot: BigInt(slot),
      },
      {
        validator: attesterB,
        amount: PENALTY,
        offenseType: OffenseType.DATA_WITHHOLDING,
        epochOrSlot: BigInt(slot),
      },
    ]);
  });

  it('does not re-emit for the same slot on subsequent ticks', async () => {
    await startAtSlot(10);
    setSyncedSlot(11 + TOLERANCE + 1);

    const slot = 11;
    const published = makePublished(slot, 1);
    const missing = published.checkpoint.blocks[0].body.txEffects[0].txHash;
    l2BlockSource.getCheckpoint.mockResolvedValue(published);
    mockMissing([missing]);
    watcher.attestersBySlot.set(slot, [EthAddress.random()]);
    const captured = captureEmits();

    await watcher.work();
    expect(captured).toHaveLength(1);

    await watcher.work();
    expect(captured).toHaveLength(1);
    expect(l2BlockSource.getCheckpoint).toHaveBeenCalledTimes(1);
  });

  it('emits zero-amount offenses when the penalty is zero', async () => {
    watcher.updateConfig({ slashDataWithholdingPenalty: 0n });
    await startAtSlot(10);
    setSyncedSlot(11 + TOLERANCE + 1);

    const slot = 11;
    const published = makePublished(slot, 1);
    const missing = published.checkpoint.blocks[0].body.txEffects[0].txHash;
    const attester = EthAddress.random();
    l2BlockSource.getCheckpoint.mockResolvedValue(published);
    mockMissing([missing]);
    watcher.attestersBySlot.set(slot, [attester]);

    const captured = captureEmits();
    await watcher.work();

    expect(captured).toEqual([
      [
        {
          validator: attester,
          amount: 0n,
          offenseType: OffenseType.DATA_WITHHOLDING,
          epochOrSlot: BigInt(slot),
        },
      ],
    ]);
  });

  it('does not slash a checkpoint with no recoverable attesters even if txs are missing', async () => {
    await startAtSlot(10);
    setSyncedSlot(11 + TOLERANCE + 1);

    const slot = 11;
    const published = makePublished(slot, 1);
    const missing = published.checkpoint.blocks[0].body.txEffects[0].txHash;
    l2BlockSource.getCheckpoint.mockResolvedValue(published);
    mockMissing([missing]);
    watcher.attestersBySlot.set(slot, []);
    const captured = captureEmits();

    await watcher.work();

    expect(captured).toHaveLength(0);
  });

  it('does not probe or slash while p2p is enabled with no connected peers', async () => {
    await startAtSlot(10);
    setSyncedSlot(11 + TOLERANCE + 1);
    p2p.getP2PConnectivity.mockResolvedValue({ enabled: true, connectedPeers: 0 });

    const slot = 11;
    const published = makePublished(slot, 1);
    const missing = published.checkpoint.blocks[0].body.txEffects[0].txHash;
    l2BlockSource.getCheckpoint.mockResolvedValue(published);
    mockMissing([missing]);
    watcher.attestersBySlot.set(slot, [EthAddress.random()]);
    const captured = captureEmits();

    await watcher.work();

    expect(l2BlockSource.getCheckpoint).not.toHaveBeenCalled();
    expect(txProvider.hasTxs).not.toHaveBeenCalled();
    expect(captured).toHaveLength(0);

    // The skipped slots are marked as checked through the synced slot during the outage.
    await watcher.work();
    expect(l2BlockSource.getCheckpoint).not.toHaveBeenCalled();
    expect(captured).toHaveLength(0);
  });

  it('does not revisit slots skipped while peerless, but resumes after recovery', async () => {
    await startAtSlot(10);
    setSyncedSlot(11 + TOLERANCE + 1);
    p2p.getP2PConnectivity.mockResolvedValue({ enabled: true, connectedPeers: 0 });

    const skippedCheckpoint = makePublished(11, 1);
    const laterCheckpoint = makePublished(16, 1);
    l2BlockSource.getCheckpoint.mockImplementation(query =>
      Promise.resolve('slot' in query ? { 11: skippedCheckpoint, 16: laterCheckpoint }[Number(query.slot)] : undefined),
    );
    mockMissing([
      skippedCheckpoint.checkpoint.blocks[0].body.txEffects[0].txHash,
      laterCheckpoint.checkpoint.blocks[0].body.txEffects[0].txHash,
    ]);
    watcher.attestersBySlot.set(11, [EthAddress.random()]);
    watcher.attestersBySlot.set(16, [EthAddress.random()]);
    const captured = captureEmits();

    await watcher.work();
    expect(captured).toHaveLength(0);

    p2p.getP2PConnectivity.mockResolvedValue({ enabled: true, connectedPeers: 4 });
    setSyncedSlot(16);
    await watcher.work();

    expect(l2BlockSource.getCheckpoint).not.toHaveBeenCalled();
    expect(captured).toHaveLength(0);

    setSyncedSlot(16 + TOLERANCE + 1);
    await watcher.work();

    expect(l2BlockSource.getCheckpoint).toHaveBeenCalledTimes(1);
    expect(l2BlockSource.getCheckpoint).toHaveBeenCalledWith({ slot: SlotNumber(16) });
    expect(captured).toHaveLength(1);
    expect(captured[0][0].epochOrSlot).toEqual(BigInt(16));
  });

  it('does not slash checkpoints published while peerless after peers return', async () => {
    await startAtSlot(19);

    const publishedBySlot = new Map<number, PublishedCheckpoint>();
    const missingHashes: TxHash[] = [];
    for (let slot = 20; slot <= 25; slot++) {
      const published = makePublished(slot, 1);
      publishedBySlot.set(slot, published);
      missingHashes.push(published.checkpoint.blocks[0].body.txEffects[0].txHash);
      watcher.attestersBySlot.set(slot, [EthAddress.random()]);
    }
    l2BlockSource.getCheckpoint.mockImplementation(query =>
      Promise.resolve('slot' in query ? publishedBySlot.get(Number(query.slot)) : undefined),
    );
    mockMissing(missingHashes);

    const captured = captureEmits();
    for (let wallSlot = 20; wallSlot <= 24; wallSlot++) {
      setSyncedSlot(wallSlot);
      p2p.getP2PConnectivity.mockResolvedValue({ enabled: true, connectedPeers: 0 });
      await watcher.work();
    }

    setSyncedSlot(22);
    await watcher.work();

    for (let wallSlot = 25; wallSlot <= 33; wallSlot++) {
      setSyncedSlot(wallSlot);
      p2p.getP2PConnectivity.mockResolvedValue({ enabled: true, connectedPeers: 5 });
      await watcher.work();
    }

    expect(captured.flatMap(args => args.map(arg => arg.epochOrSlot))).toEqual([BigInt(25)]);
  });

  it('covers the peer outage when the archiver stalls and resumes checks after recovery', async () => {
    await startAtSlot(19);
    const publishedBySlot = new Map<number, PublishedCheckpoint>();
    const missingHashes: TxHash[] = [];
    for (let slot = 21; slot <= 26; slot++) {
      const published = makePublished(slot, 1);
      publishedBySlot.set(slot, published);
      missingHashes.push(published.checkpoint.blocks[0].body.txEffects[0].txHash);
      watcher.attestersBySlot.set(slot, [EthAddress.random()]);
    }
    l2BlockSource.getCheckpoint.mockImplementation(query =>
      Promise.resolve('slot' in query ? publishedBySlot.get(Number(query.slot)) : undefined),
    );
    mockMissing(missingHashes);
    const captured = captureEmits();

    setSyncedSlot(20);
    epochCache.getSlotNow.mockReturnValue(SlotNumber(25));
    p2p.getP2PConnectivity.mockResolvedValue({ enabled: true, connectedPeers: 0 });
    await watcher.work();

    p2p.getP2PConnectivity.mockResolvedValue({ enabled: true, connectedPeers: 5 });
    epochCache.getSlotNow.mockReturnValue(SlotNumber(30));
    setSyncedSlot(29);
    await watcher.work();
    expect(captured).toEqual([]);

    setSyncedSlot(30);
    await watcher.work();
    expect(captured.flatMap(args => args.map(arg => arg.epochOrSlot))).toEqual([26n]);
  });

  it('does not probe or slash when p2p is disabled by configuration', async () => {
    p2p.getP2PConnectivity.mockResolvedValue({ enabled: false, connectedPeers: 0 });
    await startAtSlot(10);
    setSyncedSlot(11 + TOLERANCE + 1);

    const slot = 11;
    const published = makePublished(slot, 1);
    const missing = published.checkpoint.blocks[0].body.txEffects[0].txHash;
    l2BlockSource.getCheckpoint.mockResolvedValue(published);
    mockMissing([missing]);
    watcher.attestersBySlot.set(slot, [EthAddress.random()]);
    const captured = captureEmits();

    await watcher.work();

    expect(l2BlockSource.getCheckpoint).not.toHaveBeenCalled();
    expect(txProvider.hasTxs).not.toHaveBeenCalled();
    expect(captured).toHaveLength(0);
  });

  it('sets epochOrSlot to the checkpoint slot, not its epoch (slot-keyed offense)', async () => {
    await startAtSlot(0);
    setSyncedSlot(1 + TOLERANCE + 1);

    const slot = 1;
    const published = makePublished(slot, 1);
    const missing = published.checkpoint.blocks[0].body.txEffects[0].txHash satisfies TxHash;
    l2BlockSource.getCheckpoint.mockResolvedValue(published);
    mockMissing([missing]);
    watcher.attestersBySlot.set(slot, [EthAddress.random()]);
    const captured = captureEmits();

    await watcher.work();

    expect(captured).toHaveLength(1);
    expect(captured[0][0].epochOrSlot).toEqual(BigInt(slot));
  });
});
