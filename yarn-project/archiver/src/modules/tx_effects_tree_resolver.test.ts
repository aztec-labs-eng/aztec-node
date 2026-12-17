import { DomainSeparator } from '@aztec-labs/constants';
import {
  BlockNumber,
  CheckpointNumber,
  IndexWithinCheckpoint,
  TreeLeafIndex,
} from '@aztec-labs/foundation/branded-types';
import { poseidon2HashWithSeparator } from '@aztec-labs/foundation/crypto/poseidon';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { promiseWithResolvers } from '@aztec-labs/foundation/promise';
import { withTimeout } from '@aztec-labs/foundation/timer';
import type { AztecAsyncKVStore } from '@aztec-labs/kv-store';
import { openTmpStore } from '@aztec-labs/kv-store/lmdb-v2';
import { type BlockData, BlockHash, Body, L2Block } from '@aztec-labs/stdlib/block';
import { AppendOnlyTreeSnapshot } from '@aztec-labs/stdlib/trees';
import { BlockHeader, TxHash, computeTxEffectLeaves, verifyTxEffectMembershipWitness } from '@aztec-labs/stdlib/tx';
import { type MockProxy, mock } from 'jest-mock-extended';

import type { BlockStore } from '../store/block_store.js';
import { createArchiverDataStores } from '../store/data_stores.js';
import { TxEffectsTreeResolver, type TxEffectsTreeStoreView } from './tx_effects_tree_resolver.js';

/** Block number every fixture block is served at. */
const BLOCK_NUMBER = BlockNumber(7);

/** Bounds the waits that only settle if writes do not queue behind reads. */
const CONCURRENCY_TIMEOUT_MS = 10_000;

describe('TxEffectsTreeResolver', () => {
  let blocks: MockProxy<TxEffectsTreeStoreView>;
  let resolver: TxEffectsTreeResolver;

  beforeEach(() => {
    blocks = mock<TxEffectsTreeStoreView>();
    // The view is mocked, so there is no snapshot to isolate: the resolver only needs its callback run.
    const store = mock<AztecAsyncKVStore>();
    store.readOnlyTransaction.mockImplementation(callback => callback());
    resolver = new TxEffectsTreeResolver(blocks, store);
  });

  it('returns undefined for a tx the archiver does not know', async () => {
    blocks.getTxLocation.mockResolvedValue(undefined);
    expect(await resolver.getTxEffectMembershipWitness(TxHash.random())).toBeUndefined();
  });

  describe('consistent reads', () => {
    const root = new Fr(123);
    let txHash: TxHash;
    let blockData: BlockData;

    beforeEach(() => {
      txHash = TxHash.random();
      blockData = makeBlockData(root);
      blocks.getTxLocation.mockResolvedValue({
        blockNumber: BLOCK_NUMBER,
        blockHash: blockData.blockHash,
        txIndexInBlock: 0,
      });
      blocks.getBlockData.mockResolvedValue(blockData);
      blocks.getTxEffectCategoriesHash.mockImplementation((hash, index) =>
        Promise.resolve(hash.equals(blockData.blockHash) && index === 0 ? new Fr(456) : undefined),
      );
      blocks.getTxEffectLeaves.mockImplementation(hash =>
        Promise.resolve(hash.equals(blockData.blockHash) ? [root] : undefined),
      );
    });

    it('returns the stored categories hash for the indexed transaction', async () => {
      blocks.getTxEffectCategoriesHash.mockResolvedValue(new Fr(456));
      const witness = await resolver.getTxEffectMembershipWitness(txHash);
      expect(witness?.categoriesHash).toEqual(new Fr(456));
    });

    it.each([
      ['missing block data', 'block data is missing', () => blocks.getBlockData.mockResolvedValue(undefined)],
      [
        'another block at the indexed height',
        'block stored at that number has hash',
        () => blocks.getBlockData.mockResolvedValue(makeBlockData(root)),
      ],
      [
        'missing leaves',
        'tx effects tree leaves of the block are missing',
        () => blocks.getTxEffectLeaves.mockResolvedValue(undefined),
      ],
      [
        'a missing categories hash',
        'categories hash of the tx at index 0 is missing',
        () => blocks.getTxEffectCategoriesHash.mockResolvedValue(undefined),
      ],
    ])('throws naming the tx and its block on %s', async (_condition, problem, breakStore) => {
      breakStore();

      const lookup = resolver.getTxEffectMembershipWitness(txHash);

      await expect(lookup).rejects.toThrow(
        `tx ${txHash} is indexed in block ${BLOCK_NUMBER} (${blockData.blockHash}) but the ${problem}`,
      );
    });

    it('throws when stored leaves do not match the header root', async () => {
      blocks.getTxEffectLeaves.mockResolvedValue([new Fr(456)]);

      await expect(resolver.getTxEffectMembershipWitness(txHash)).rejects.toThrow('does not match its header');
    });

    it('throws when the transaction index is outside the stored leaves', async () => {
      blocks.getTxEffectCategoriesHash.mockResolvedValue(new Fr(456));
      blocks.getTxLocation.mockResolvedValue({
        blockNumber: BLOCK_NUMBER,
        blockHash: blockData.blockHash,
        txIndexInBlock: 1,
      });

      await expect(resolver.getTxEffectMembershipWitness(txHash)).rejects.toThrow('out of bounds');
    });

    it('propagates database errors', async () => {
      const error = new Error('Store is closed');
      blocks.getBlockData.mockRejectedValue(error);

      await expect(resolver.getTxEffectMembershipWitness(txHash)).rejects.toBe(error);
    });
  });

  it('builds a verifiable witness for every tx of a multi-tx block', async () => {
    const body = await makeBody(3);
    const root = await wireStore(blocks, body);

    for (const txEffect of body.txEffects) {
      const witness = await resolver.getTxEffectMembershipWitness(txEffect.txHash);
      expect(witness).toBeDefined();
      expect(witness!.blockNumber).toBe(BLOCK_NUMBER);
      expect(witness!.root).toEqual(root);
      expect(witness!.categoriesHash).toEqual(await txEffect.computeTxEffectCategoriesHash());
      expect(await verifyTxEffectMembershipWitness(await txEffect.computeTxEffectsTreeLeaf(), witness!, root)).toBe(
        true,
      );
    }
  });

  // The tree is greedily filled, so a 3-leaf tree pairs the first two leaves and shifts the last one up a level.
  it('yields per-leaf path depths matching the unbalanced tree shape', async () => {
    const body = await makeBody(3);
    await wireStore(blocks, body);

    const witnesses = await Promise.all(
      body.txEffects.map(txEffect => resolver.getTxEffectMembershipWitness(txEffect.txHash)),
    );

    expect(witnesses.map(w => w!.siblingPath.pathSize)).toEqual([2, 2, 1]);
    expect(witnesses.map(w => w!.leafIndex)).toEqual([0n, 1n, 1n]);
  });

  it('builds an empty witness for a single-tx block', async () => {
    const body = await makeBody(1);
    const root = await wireStore(blocks, body);

    const witness = await resolver.getTxEffectMembershipWitness(body.txEffects[0].txHash);
    expect(witness!.siblingPath.pathSize).toBe(0);
    expect(witness!.leafIndex).toBe(0n);
    expect(witness!.root).toEqual(root);
    expect(root).toEqual(await body.txEffects[0].computeTxEffectsTreeLeaf());
  });

  // Serves a second leaf that does not match the second tx's effects, so a resolver that recomputed the leaves from the
  // block body instead of reading the stored ones would build a different tree and fail the header root check.
  it('builds the witness from the stored leaves rather than recomputing them from the block', async () => {
    const body = await makeBody(2);
    const storedLeaves = [await body.txEffects[0].computeTxEffectsTreeLeaf(), Fr.random()];
    const root = await wireStore(blocks, body, await hashPair(storedLeaves[0], storedLeaves[1]));
    blocks.getTxEffectLeaves.mockResolvedValue(storedLeaves);

    const witness = await resolver.getTxEffectMembershipWitness(body.txEffects[0].txHash);

    expect(witness!.root).toEqual(root);
    expect(witness!.siblingPath.toFields()).toEqual([storedLeaves[1]]);
  });
});

describe('TxEffectsTreeResolver over a real store', () => {
  let db: AztecAsyncKVStore;
  let store: BlockStore;
  let resolver: TxEffectsTreeResolver;

  /** Runs after the resolver has read the tx location, and before it reads the block the location points at. */
  let afterLocationRead: () => Promise<void>;

  beforeEach(async () => {
    db = await openTmpStore('tx_effects_tree_resolver_test');
    store = createArchiverDataStores(db, BlockHash.random()).blocks;
    afterLocationRead = () => Promise.resolve();
    const view: TxEffectsTreeStoreView = {
      getTxLocation: async txHash => {
        const location = await store.getTxLocation(txHash);
        await afterLocationRead();
        return location;
      },
      getBlockData: query => store.getBlockData(query),
      getTxEffectLeaves: blockHash => store.getTxEffectLeaves(blockHash),
      getTxEffectCategoriesHash: (blockHash, index) => store.getTxEffectCategoriesHash(blockHash, index),
    };
    resolver = new TxEffectsTreeResolver(view, db);
  });

  afterEach(async () => {
    await db.close();
  });

  it('answers from the chain it started on when a reorg commits mid-request', async () => {
    const block = await makeBlock(BlockNumber(1), 2);
    const replacement = await makeBlock(BlockNumber(1), 2);
    await store.addProposedBlock(block);
    const requestPaused = promiseWithResolvers<void>();
    const resumeRequest = promiseWithResolvers<void>();
    afterLocationRead = () => {
      requestPaused.resolve();
      return resumeRequest.promise;
    };

    const txEffect = block.body.txEffects[1];
    const request = resolver.getTxEffectMembershipWitness(txEffect.txHash);
    await requestPaused.promise;
    const reorg = db.transactionAsync(async () => {
      await store.removeBlocksAfter(BlockNumber(0));
      await store.addProposedBlock(replacement);
    });
    try {
      await withTimeout(reorg, CONCURRENCY_TIMEOUT_MS, 'Write waited for the witness request');
    } finally {
      resumeRequest.resolve();
      await Promise.allSettled([reorg, request]);
    }

    const witness = await request;
    expect(witness).toMatchObject({
      blockNumber: block.number,
      root: block.header.txEffectsTreeRoot,
      categoriesHash: await txEffect.computeTxEffectCategoriesHash(),
    });
    const leaf = await txEffect.computeTxEffectsTreeLeaf();
    expect(await verifyTxEffectMembershipWitness(leaf, witness!, block.header.txEffectsTreeRoot)).toBe(true);
    expect(await resolver.getTxEffectMembershipWitness(txEffect.txHash)).toBeUndefined();
  });
});

async function makeBlock(blockNumber: BlockNumber, txsPerBlock: number): Promise<L2Block> {
  const body = await makeBody(txsPerBlock);
  return new L2Block(
    new AppendOnlyTreeSnapshot(Fr.random(), TreeLeafIndex(blockNumber + 1)),
    BlockHeader.random({ blockNumber, txEffectsTreeRoot: await body.computeTxEffectsTreeRoot() }),
    body,
    CheckpointNumber(1),
    IndexWithinCheckpoint(0),
  );
}

function makeBody(txsPerBlock: number): Promise<Body> {
  return Body.random({ txsPerBlock, maxEffects: 1, numPublicCallsPerTx: 1 });
}

/**
 * Wires the store view to serve a single block holding `body`: the block's header, its stored tx effects tree leaves,
 * and each of its txs indexed by position. Returns the root the block header commits to, which is the body's own root
 * unless `headerRoot` overrides it.
 */
async function wireStore(blocks: MockProxy<TxEffectsTreeStoreView>, body: Body, headerRoot?: Fr): Promise<Fr> {
  const txEffectsTreeRoot = headerRoot ?? (await body.computeTxEffectsTreeRoot());
  const blockData = makeBlockData(txEffectsTreeRoot);
  blocks.getBlockData.mockResolvedValue(blockData);
  blocks.getTxEffectLeaves.mockResolvedValue(await computeTxEffectLeaves(body.txEffects));
  blocks.getTxEffectCategoriesHash.mockImplementation(
    (_hash, index) => body.txEffects[index]?.computeTxEffectCategoriesHash() ?? Promise.resolve(undefined),
  );
  blocks.getTxLocation.mockImplementation((txHash: TxHash) => {
    const txIndexInBlock = body.txEffects.findIndex(txEffect => txEffect.txHash.equals(txHash));
    if (txIndexInBlock === -1) {
      return Promise.resolve(undefined);
    }
    return Promise.resolve({ blockNumber: BLOCK_NUMBER, blockHash: blockData.blockHash, txIndexInBlock });
  });
  return txEffectsTreeRoot;
}

/** Hashes a pair of nodes the way the tx effects tree does. */
function hashPair(left: Fr, right: Fr): Promise<Fr> {
  return poseidon2HashWithSeparator([left, right], DomainSeparator.TX_EFFECTS_TREE);
}

function makeBlockData(txEffectsTreeRoot: Fr, blockHash = BlockHash.random()): BlockData {
  return {
    header: BlockHeader.empty({ txEffectsTreeRoot }),
    archive: AppendOnlyTreeSnapshot.empty(),
    blockHash,
    checkpointNumber: CheckpointNumber(1),
    indexWithinCheckpoint: IndexWithinCheckpoint(0),
  };
}
