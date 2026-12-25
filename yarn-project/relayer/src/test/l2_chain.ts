import type { OutboxContract } from '@aztec-labs/ethereum/contracts';
import type { RollupCheatCodes } from '@aztec-labs/ethereum/test';
import {
  BlockNumber,
  CheckpointNumber,
  EpochNumber,
  IndexWithinCheckpoint,
  SlotNumber,
} from '@aztec-labs/foundation/branded-types';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { ExecutionPayload, RelayDeployment, RelayTerms } from '@aztec-labs/relay-lib';
import { type BlockData, BlockHash, type BlockQuery } from '@aztec-labs/stdlib/block';
import {
  type L2ToL1MembershipWitness,
  computeEpochOutHash,
  computeL2ToL1MembershipWitnessFromMessagesInEpoch,
} from '@aztec-labs/stdlib/messaging';
import { AppendOnlyTreeSnapshot } from '@aztec-labs/stdlib/trees';
import { BlockHeader, type IndexedTxEffect, TxEffect, TxHash } from '@aztec-labs/stdlib/tx';

import type { MessageSource } from '../message-witnesses.js';
import type { RelayCandidate } from '../request.js';
import { makeCapturedRequest } from './requests.js';

const EPOCH = EpochNumber(3);

/**
 * An L2 chain whose only epoch has a transaction per block and a block per checkpoint. Finds the roots of the epoch in
 * the Outbox, as the node does.
 */
export class TestL2Chain implements MessageSource {
  public provenBlock = 0;
  public finalBlock = 0;
  /** Number of witnesses that were built, each of which costs the node a lot of work. */
  public witnessCount = 0;
  private readonly txs: IndexedTxEffect[] = [];

  constructor(private readonly outbox: Pick<OutboxContract, 'getRoots'>) {}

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
      request: { ...request, inclusion, payload: { status: 'available', size: 100 }, retained: true, expired: false },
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

  /** Writes the root of all the blocks to the Outbox. The block of L1 that has it is the next one. */
  public async prove(rollupCheatCodes: RollupCheatCodes, root = this.getRoot()): Promise<void> {
    await rollupCheatCodes.insertOutbox(EPOCH, this.txs.length, root.toBigInt());
    this.provenBlock = this.txs.length;
  }

  public getTxEffect(txHash: TxHash): Promise<IndexedTxEffect | undefined> {
    return Promise.resolve(this.txs.find(tx => tx.data.txHash.equals(txHash)));
  }

  /** Number of the last block. */
  public get length(): number {
    return this.txs.length;
  }

  public getBlockData(query: BlockQuery): Promise<BlockData | undefined> {
    const tx = 'number' in query ? this.txs.at(query.number - 1) : undefined;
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
    const roots = await this.outbox.getRoots(EPOCH);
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
    return { epochNumber: EPOCH, numCheckpointsInEpoch: rootIndex + 1, ...witness };
  }

  private getMessages(): Fr[][][][] {
    return this.txs.map(tx => [[tx.data.l2ToL1Msgs]]);
  }
}
