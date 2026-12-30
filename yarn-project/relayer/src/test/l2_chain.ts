import type { OutboxContract, RollupContract } from '@aztec-labs/ethereum/contracts';
import type { PlannedProof } from '@aztec-labs/ethereum/private-bundles';
import type { RollupCheatCodes } from '@aztec-labs/ethereum/test';
import {
  BlockNumber,
  CheckpointNumber,
  EpochNumber,
  IndexWithinCheckpoint,
  SlotNumber,
  TreeLeafIndex,
} from '@aztec-labs/foundation/branded-types';
import { sha256ToField } from '@aztec-labs/foundation/crypto/sha256';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { ExecutionPayload, RelayDeployment, RelayTerms } from '@aztec-labs/relay-lib';
import {
  type BlockData,
  BlockHash,
  type BlockQuery,
  Body,
  type ProposedCheckpointQuery,
} from '@aztec-labs/stdlib/block';
import { type CheckpointData, L1PublishedData, type ProposedCheckpointData } from '@aztec-labs/stdlib/checkpoint';
import { EmptyL1RollupConstants, type L1RollupConstants, getSlotRangeForEpoch } from '@aztec-labs/stdlib/epoch-helpers';
import {
  type L2ToL1MembershipWitness,
  computeCheckpointOutHash,
  computeEpochOutHash,
  computeL2ToL1MembershipWitnessFromMessagesInEpoch,
} from '@aztec-labs/stdlib/messaging';
import { CheckpointHeader } from '@aztec-labs/stdlib/rollup';
import { AppendOnlyTreeSnapshot } from '@aztec-labs/stdlib/trees';
import { BlockHeader, type IndexedTxEffect, TxEffect, TxHash } from '@aztec-labs/stdlib/tx';
import { encodeFunctionData, parseAbi, parseGwei } from 'viem';

import type { RelayL1Contracts } from '../l1-state.js';
import type { InclusionSource } from '../lookup-inputs.js';
import type { MessageSource } from '../message-witnesses.js';
import type { ProjectionSource } from '../projected-witnesses.js';
import type { CheckpointSource, ProvableCheckpoint } from '../provable-checkpoints.js';
import type { RelayCandidate } from '../request.js';
import { makeCapturedRequest } from './requests.js';

const L1_CONSTANTS: L1RollupConstants = { ...EmptyL1RollupConstants, epochDuration: 2 };

/**
 * An L2 chain whose only epoch has a transaction per block and a block per checkpoint. Finds the roots of the epoch in
 * the Outbox, as the node does.
 */
export class TestL2Chain implements MessageSource, InclusionSource, ProjectionSource, CheckpointSource {
  public provenBlock = 0;
  public finalBlock = 0;
  /** Last block whose checkpoint is on L1. Unset if all are. */
  public checkpointedBlock: number | undefined;
  /** Whether the node has the checkpoint after the last one on L1, once its proposal is ready. */
  public hasProposedCheckpoint = false;
  /** Number of witnesses that were built, each of which costs the node a lot of work. */
  public witnessCount = 0;
  /** Number of blocks that were read with their transactions, which also takes long. */
  public loadedBlockCount = 0;
  private readonly txs: IndexedTxEffect[] = [];

  constructor(
    private readonly outbox: Pick<OutboxContract, 'getRoots'>,
    private readonly epoch = EpochNumber(3),
  ) {}

  /** Adds a block with a transaction that sends some messages. */
  public addTx(l2ToL1Msgs: Fr[], txHash = TxHash.random(), l2BlockHash = BlockHash.random()): IndexedTxEffect {
    const tx = {
      data: TxEffect.from({ ...TxEffect.empty(), txHash, l2ToL1Msgs }),
      l2BlockNumber: BlockNumber(this.txs.length + 1),
      l2BlockHash,
      txIndexInBlock: 0,
      slotNumber: SlotNumber(this.txs.length + 1),
    };
    this.txs.push(tx);
    return tx;
  }

  /** Adds a block with a transaction that makes a request and then sends other messages. */
  public addRequest(
    deployment: RelayDeployment,
    payload: ExecutionPayload,
    terms: Partial<RelayTerms>,
    messages: Fr[] = [],
  ): RelayCandidate {
    const captured = makeCapturedRequest(deployment, { payload, terms });
    const tx = this.addTx([captured.messageHash, ...messages], captured.txHash);
    const { txIndexInBlock, messageIndexInTx, ...request } = captured;
    const inclusion = {
      blockNumber: tx.l2BlockNumber,
      blockHash: tx.l2BlockHash.toString(),
      blockTimestamp: 1000n,
      checkpointNumber: CheckpointNumber.fromBlockNumber(tx.l2BlockNumber),
      indexWithinCheckpoint: IndexWithinCheckpoint(0),
      txIndexInBlock,
      messageIndexInTx,
    };
    return {
      request: {
        ...request,
        inclusion,
        payload: { status: 'available', size: 100 },
        attempted: true,
        isTipSelected: false,
        expired: false,
      },
      payload,
    };
  }

  /** Moves a transaction to another block, as a reorg of L2 does. */
  public reincludeTx(txHash: TxHash): void {
    this.txs.find(tx => tx.data.txHash.equals(txHash))!.l2BlockHash = BlockHash.random();
  }

  /** Removes the blocks after one. */
  public prune(blockNumber: number): void {
    this.txs.splice(blockNumber);
  }

  /** Returns the root that a proof of all the blocks has. */
  public getRoot(): Fr {
    return computeEpochOutHash(this.getMessages());
  }

  /**
   * Returns a transaction that writes the root of all the blocks to the Outbox, as one with a proof does. It is of the
   * rollup itself, so L1 only takes it in simulations.
   */
  public makeProofTransaction({ rollup, outbox }: RelayL1Contracts, root = this.getRoot()): PlannedProof {
    return {
      epoch: this.epoch,
      fromCheckpoint: CheckpointNumber(1),
      toCheckpoint: CheckpointNumber(this.length),
      endArchiveRoot: this.getArchiveRoot(this.length),
      sender: rollup,
      to: outbox.toString(),
      data: encodeFunctionData({
        abi: parseAbi(['function insert(uint256 epoch, uint256 numCheckpointsInEpoch, bytes32 root)']),
        args: [BigInt(this.epoch), BigInt(this.length), root.toString()],
      }),
      gasLimit: 1_000_000n,
      maxFeePerGas: parseGwei('100'),
      maxPriorityFeePerGas: parseGwei('2'),
    };
  }

  /** Writes the root of all the blocks to the Outbox. The block of L1 that has it is the next one. */
  public async prove(rollupCheatCodes: RollupCheatCodes, root = this.getRoot()): Promise<void> {
    await rollupCheatCodes.insertOutbox(this.epoch, this.txs.length, root.toBigInt());
    this.provenBlock = this.txs.length;
  }

  /** Puts the checkpoints of all the blocks on L1, without a proof. */
  public async checkpoint(
    rollupCheatCodes: RollupCheatCodes,
    rollup: Pick<RollupContract, 'getEthPerFeeAsset'>,
  ): Promise<void> {
    const [firstSlot] = await getEpochSlots(this.epoch, rollupCheatCodes);
    for (let i = this.provenBlock; i < this.txs.length; i++) {
      await setPending(CheckpointNumber(i + 1), SlotNumber.add(firstSlot, i), rollupCheatCodes, rollup);
    }
  }

  /**
   * Proves all the blocks as the rollup does, with a prover. The epoch can still get more blocks and another proof.
   * @param rollup - Where to read the price of the fee asset, which each checkpoint has.
   */
  public async proveAs(
    prover: EthAddress,
    rollupCheatCodes: RollupCheatCodes,
    rollup: Pick<RollupContract, 'getEthPerFeeAsset'>,
  ): Promise<void> {
    await this.checkpoint(rollupCheatCodes, rollup);
    await this.prove(rollupCheatCodes);
    await rollupCheatCodes.setFirstProvenBy(CheckpointNumber(this.txs.length), prover);
    await rollupCheatCodes.markAsProven(CheckpointNumber(this.txs.length));
  }

  /** Proves a later epoch without blocks, after which nobody can tell the vault that the ones here are proven. */
  public async proveLaterEpoch(
    rollupCheatCodes: RollupCheatCodes,
    rollup: Pick<RollupContract, 'getEthPerFeeAsset'>,
  ): Promise<void> {
    const [firstSlot] = await getEpochSlots(EpochNumber(Number(this.epoch) + 1), rollupCheatCodes);
    const checkpoint = CheckpointNumber(this.txs.length + 1);
    await setPending(checkpoint, firstSlot, rollupCheatCodes, rollup);
    await rollupCheatCodes.setFirstProvenBy(checkpoint, EthAddress.random());
    await rollupCheatCodes.markAsProven(checkpoint);
  }

  public getTxEffect(txHash: TxHash): Promise<IndexedTxEffect | undefined> {
    return Promise.resolve(this.txs.find(tx => tx.data.txHash.equals(txHash)));
  }

  /** Returns the transaction of a block. */
  public getTx(blockNumber: BlockNumber): IndexedTxEffect {
    return this.txs[blockNumber - 1];
  }

  /** Number of the last block. */
  public get length(): number {
    return this.txs.length;
  }

  public getBlockData(query: BlockQuery): Promise<BlockData | undefined> {
    const tx = this.txs.find(({ l2BlockNumber, l2BlockHash }) =>
      'hash' in query ? l2BlockHash.equals(query.hash) : 'number' in query && l2BlockNumber === query.number,
    );
    return Promise.resolve(
      tx && {
        header: BlockHeader.empty(),
        archive: AppendOnlyTreeSnapshot.empty(),
        blockHash: tx.l2BlockHash,
        checkpointNumber: CheckpointNumber.fromBlockNumber(tx.l2BlockNumber),
        indexWithinCheckpoint: IndexWithinCheckpoint(0),
      },
    );
  }

  /** Returns the root of the archive after a block, which depends on all the blocks until then. */
  public getArchiveRoot(blockNumber: number): Fr {
    return sha256ToField(this.txs.slice(0, blockNumber).map(({ l2BlockHash }) => l2BlockHash.toBuffer()));
  }

  /** Returns the root that a proof of the first blocks has. */
  public getRootAt(blockNumber: number): Fr {
    return computeEpochOutHash(this.getMessages().slice(0, blockNumber));
  }

  public getCheckpointsData({ epoch }: { epoch: EpochNumber }): Promise<ProvableCheckpoint[]> {
    const txs = epoch === this.epoch ? this.txs.slice(0, this.checkpointedBlock) : [];
    return Promise.resolve(txs.map(tx => this.toCheckpoint(tx)));
  }

  public getCheckpointNumber(): Promise<CheckpointNumber> {
    return Promise.resolve(CheckpointNumber(this.checkpointedBlock ?? this.txs.length));
  }

  public async getProposedCheckpointData(query?: ProposedCheckpointQuery): Promise<ProposedCheckpointData | undefined> {
    const next = CheckpointNumber((await this.getCheckpointNumber()) + 1);
    const tx = this.txs.at(next - 1);
    if (!this.hasProposedCheckpoint || !tx || !query || !('number' in query) || query.number !== next) {
      return undefined;
    }
    const checkpoint = this.toCheckpoint(tx);
    return {
      ...checkpoint,
      header: CheckpointHeader.empty(checkpoint.header),
      totalManaUsed: 0n,
      feeAssetPriceModifier: 0n,
      inboxMsgTotal: 0n,
    };
  }

  private toCheckpoint({ data, l2BlockNumber }: IndexedTxEffect): ProvableCheckpoint {
    const { epochDuration } = L1_CONSTANTS;
    return {
      checkpointNumber: CheckpointNumber.fromBlockNumber(l2BlockNumber),
      header: {
        epochOutHash: this.getRootAt(l2BlockNumber),
        lastArchiveRoot: this.getArchiveRoot(l2BlockNumber - 1),
        slotNumber: SlotNumber(this.epoch * epochDuration),
      },
      archive: new AppendOnlyTreeSnapshot(this.getArchiveRoot(l2BlockNumber), TreeLeafIndex(l2BlockNumber)),
      checkpointOutHash: computeCheckpointOutHash([[data.l2ToL1Msgs]]),
      startBlock: l2BlockNumber,
      blockCount: 1,
    };
  }

  /** Each checkpoint is in the L1 block with ten times its number. */
  public async getCheckpointData({ number }: { number: CheckpointNumber }): Promise<CheckpointData | undefined> {
    const checkpoint = (await this.getCheckpointsData({ epoch: this.epoch })).find(c => c.checkpointNumber === number);
    return (
      checkpoint && {
        ...checkpoint,
        header: CheckpointHeader.empty(checkpoint.header),
        feeAssetPriceModifier: 0n,
        attestations: [],
        verbatimAttestations: { signatureIndices: '0x', signaturesOrAddresses: '0x' },
        l1: new L1PublishedData(BigInt(number) * 10n, 0n, BlockHash.ZERO.toString()),
      }
    );
  }

  public getBlocks({ from, limit }: { from: BlockNumber; limit: number }) {
    const txs = this.txs.slice(from - 1, from - 1 + limit);
    this.loadedBlockCount += txs.length;
    return Promise.resolve(
      txs.map(({ data, l2BlockNumber }) => ({
        body: new Body([data]),
        archive: new AppendOnlyTreeSnapshot(this.getArchiveRoot(l2BlockNumber), TreeLeafIndex(l2BlockNumber)),
      })),
    );
  }

  public getL1Constants(): Promise<L1RollupConstants> {
    return Promise.resolve(L1_CONSTANTS);
  }

  public getBlockHash(blockNumber: number): string | undefined {
    return this.txs.at(blockNumber - 1)?.l2BlockHash.toString();
  }

  public getBlockNumber(query?: Parameters<MessageSource['getBlockNumber']>[0]): Promise<BlockNumber> {
    const isProven = query !== undefined && 'tag' in query && query.tag === 'proven';
    return Promise.resolve(BlockNumber(isProven ? this.provenBlock : this.finalBlock));
  }

  public async getL2ToL1MembershipWitness(
    txHash: TxHash,
    message: Fr,
    messageIndexInTx?: number,
  ): Promise<L2ToL1MembershipWitness | undefined> {
    this.witnessCount++;
    const checkpointIndex = this.txs.findIndex(tx => tx.data.txHash.equals(txHash));
    const roots = await this.outbox.getRoots(this.epoch);
    const rootIndex = roots.findIndex((root, i) => i >= checkpointIndex && !root.isZero());
    if (rootIndex === -1) {
      return undefined;
    }
    const witness = computeL2ToL1MembershipWitnessFromMessagesInEpoch(
      this.getMessages().slice(0, rootIndex + 1),
      message,
      checkpointIndex,
      0,
      0,
      messageIndexInTx,
    );
    if (!witness.root.equals(roots[rootIndex])) {
      throw new Error('Local epoch out-hash does not match Outbox');
    }
    return { epochNumber: this.epoch, numCheckpointsInEpoch: rootIndex + 1, ...witness };
  }

  private getMessages(): Fr[][][][] {
    return this.txs.map(tx => [[tx.data.l2ToL1Msgs]]);
  }
}

async function getEpochSlots(
  epoch: EpochNumber,
  rollupCheatCodes: RollupCheatCodes,
): Promise<[SlotNumber, SlotNumber]> {
  const { epochDuration } = await rollupCheatCodes.getConfig();
  return getSlotRangeForEpoch(epoch, { epochDuration: Number(epochDuration) });
}

async function setPending(
  checkpoint: CheckpointNumber,
  slot: SlotNumber,
  rollupCheatCodes: RollupCheatCodes,
  rollup: Pick<RollupContract, 'getEthPerFeeAsset'>,
): Promise<void> {
  const ethPerFeeAsset = await rollup.getEthPerFeeAsset();
  const feeHeader = { excessMana: 0n, manaUsed: 0n, ethPerFeeAsset, protocolFee: 0n, proverCost: 0n };
  await rollupCheatCodes.setPendingCheckpoint(checkpoint, slot, feeHeader);
}
