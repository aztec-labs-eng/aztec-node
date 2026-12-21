import { Fr } from '@aztec-labs/aztec.js/fields';
import { createLogger } from '@aztec-labs/aztec.js/log';
import { L1_TO_L2_MSG_TREE_HEIGHT } from '@aztec-labs/constants';
import { BlockNumber, CheckpointNumber, IndexWithinCheckpoint } from '@aztec-labs/foundation/branded-types';
import { times } from '@aztec-labs/foundation/collection';
import { Timer } from '@aztec-labs/foundation/timer';
import { SiblingPath } from '@aztec-labs/foundation/trees';
import { BlockHash, type BlockParameter } from '@aztec-labs/stdlib/block';
import { makeAppendOnlyTreeSnapshot, makeBlockHeader } from '@aztec-labs/stdlib/testing';

import { type InsertingBlockNodeView, findInsertingBlock } from './find_inserting_block.js';

describe('findInsertingBlock', () => {
  const log = createLogger('test:find-inserting-block');
  const msgHash = new Fr(42);
  /** The message occupies leaf index 2, inserted by block 3 of a five-block chain. */
  const leafIndex = 2n;
  const insertingBlockNumber = 3;
  const tip = 5;
  const blockHashes = times(tip + 1, () => BlockHash.random());

  /** Leaf counts per block number: the message's index is first covered at {@link insertingBlockNumber}. */
  const leafCountAt = (blockNumber: number) => (blockNumber < insertingBlockNumber ? 2 : 3);

  /**
   * A node serving the fixture chain above, failing the first `failures` historical reads (block data and
   * membership witnesses) before answering normally, as a chain moving under a search does.
   */
  const nodeFailingHistoricalReads = (failures: number): InsertingBlockNodeView & { historicalReads: number } => {
    let remainingFailures = failures;
    const consumeFailure = () => {
      if (remainingFailures > 0) {
        remainingFailures--;
        throw new Error('World state does not have block 3');
      }
    };
    const asBlockNumber = (block: BlockParameter) => {
      if (typeof block !== 'number') {
        throw new Error('The search is expected to ask for blocks by number');
      }
      return block;
    };
    const view: InsertingBlockNodeView & { historicalReads: number } = {
      historicalReads: 0,
      getL1ToL2MessageIndex: () => Promise.resolve(leafIndex),
      getBlockNumber: () => Promise.resolve(BlockNumber(tip)),
      getBlockData: block => {
        view.historicalReads++;
        const blockNumber = asBlockNumber(block);
        consumeFailure();
        const header = makeBlockHeader(blockNumber, { blockNumber });
        header.state.l1ToL2MessageTree = makeAppendOnlyTreeSnapshot(leafCountAt(blockNumber));
        return Promise.resolve({
          blockHash: blockHashes[blockNumber],
          checkpointNumber: CheckpointNumber(1),
          indexWithinCheckpoint: IndexWithinCheckpoint(Number(blockNumber) - 1),
          archive: makeAppendOnlyTreeSnapshot(blockNumber),
          header,
        });
      },
      getL1ToL2MessageMembershipWitness: block => {
        view.historicalReads++;
        const blockNumber = asBlockNumber(block);
        consumeFailure();
        return Promise.resolve(
          blockNumber >= insertingBlockNumber ? [leafIndex, SiblingPath.random(L1_TO_L2_MSG_TREE_HEIGHT)] : undefined,
        );
      },
    };
    return view;
  };

  it('locates the block whose leaf count first covers the message index', async () => {
    const node = nodeFailingHistoricalReads(0);

    await expect(findInsertingBlock(node, msgHash, log)).resolves.toMatchObject({
      blockNumber: insertingBlockNumber,
      blockHash: blockHashes[insertingBlockNumber],
    });
  });

  it('retries the whole attempt when a historical read throws, and still locates the block', async () => {
    const node = nodeFailingHistoricalReads(1);

    await expect(findInsertingBlock(node, msgHash, log)).resolves.toMatchObject({
      blockNumber: insertingBlockNumber,
    });
  });

  it('gives up after the attempt budget and reports the last failure as the cause', async () => {
    const node = nodeFailingHistoricalReads(Number.MAX_SAFE_INTEGER);

    await expect(findInsertingBlock(node, msgHash, log, { attempts: 2, timeoutSeconds: 1 })).rejects.toMatchObject({
      message: expect.stringMatching(/Could not confirm which block inserted/),
      cause: expect.objectContaining({ message: expect.stringMatching(/World state does not have block/) }),
    });
  });

  it('bounds the whole search by one deadline rather than restarting the wait on every attempt', async () => {
    const node = { ...nodeFailingHistoricalReads(0), getL1ToL2MessageIndex: () => Promise.resolve(undefined) };
    const timer = new Timer();

    await expect(findInsertingBlock(node, msgHash, log, { attempts: 3, timeoutSeconds: 1 })).rejects.toThrow(
      /Could not confirm which block inserted/,
    );
    expect(timer.ms()).toBeLessThan(2500);
  });
});
