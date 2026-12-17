import type { BlockNumber } from '@aztec-labs/foundation/branded-types';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import { type Logger, createLogger } from '@aztec-labs/foundation/log';
import type { AztecAsyncKVStore } from '@aztec-labs/kv-store';
import type { BlockData, BlockHash } from '@aztec-labs/stdlib/block';
import {
  type TxEffectMembershipWitness,
  type TxHash,
  computeTxEffectMembershipWitnessFromLeaves,
} from '@aztec-labs/stdlib/tx';

import type { TxLocation } from '../store/block_store.js';

/**
 * Store-side view of the data the resolver needs to assemble a witness. The archiver block store holds each of these
 * natively, so no L2 RPC plumbing is required.
 */
export interface TxEffectsTreeStoreView {
  /** Reads the block currently stored at the requested height. */
  getBlockData(query: { number: BlockNumber }): Promise<BlockData | undefined>;
  /** Reads the owning block and transaction index from the same stored entry. */
  getTxLocation(txHash: TxHash): Promise<TxLocation | undefined>;
  /** Reads the leaves belonging to the given block hash. */
  getTxEffectLeaves(blockHash: BlockHash): Promise<Fr[] | undefined>;
  /** Reads the categories hash for the transaction in its owning block. */
  getTxEffectCategoriesHash(blockHash: BlockHash, txIndexInBlock: number): Promise<Fr | undefined>;
}

/**
 * Builds membership witnesses against a block's tx effects tree root.
 *
 * No tree is cached: only the leaves and categories hashes, computed once when the store ingests a block. Per
 * request, the internal nodes are rebuilt from those leaves (one cheap two-field hash per tx) and the rebuilt root is
 * checked against the root the block header commits to.
 */
export class TxEffectsTreeResolver {
  constructor(
    private readonly blocks: TxEffectsTreeStoreView,
    private readonly store: AztecAsyncKVStore,
    private readonly log: Logger = createLogger('archiver:tx_effects_tree'),
  ) {}

  /**
   * Builds the membership witness proving that `txHash` was included in its block and produced exactly the effects the
   * archiver stores for it. Returns `undefined` if the tx is not in a block the archiver knows about.
   *
   * Throws if the stored data of the tx's block is missing, belongs to another block, or does not hash up to the root in
   * the block header. All of it is read from one snapshot, so any of these means the store is inconsistent.
   */
  public async getTxEffectMembershipWitness(txHash: TxHash): Promise<TxEffectMembershipWitness | undefined> {
    const stored = await this.#readTxBlockData(txHash);
    if (!stored) {
      this.log.trace(`No tx effect for tx, no witness available`, { txHash });
      return undefined;
    }

    const { location, blockData, leaves, categoriesHash } = stored;
    const { blockNumber, blockHash, txIndexInBlock } = location;
    const inconsistency = `Inconsistent archiver store: tx ${txHash} is indexed in block ${blockNumber} (${blockHash})`;
    if (!blockData) {
      throw new Error(`${inconsistency} but the block data is missing`);
    }
    if (!blockData.blockHash.equals(blockHash)) {
      throw new Error(`${inconsistency} but the block stored at that number has hash ${blockData.blockHash}`);
    }
    if (!leaves) {
      throw new Error(`${inconsistency} but the tx effects tree leaves of the block are missing`);
    }
    if (!categoriesHash) {
      throw new Error(`${inconsistency} but the categories hash of the tx at index ${txIndexInBlock} is missing`);
    }

    const { root, leafIndex, siblingPath } = await computeTxEffectMembershipWitnessFromLeaves(leaves, txIndexInBlock);
    if (!root.equals(blockData.header.txEffectsTreeRoot)) {
      throw new Error(
        `Tx effects tree root rebuilt from the stored leaves of block ${blockNumber} does not match its header: ` +
          `rebuilt=${root} header=${blockData.header.txEffectsTreeRoot}`,
      );
    }

    return { blockNumber, root, categoriesHash, leafIndex, siblingPath };
  }

  /**
   * Reads everything a witness for `txHash` is built from in one store snapshot, so a block replaced mid-read cannot mix
   * two chain states. Only reads belong here: the snapshot holds one of the store's reader slots until it is released.
   */
  #readTxBlockData(txHash: TxHash) {
    return this.store.readOnlyTransaction(async () => {
      const location = await this.blocks.getTxLocation(txHash);
      if (!location) {
        return undefined;
      }
      const { blockNumber, blockHash, txIndexInBlock } = location;
      const [blockData, leaves, categoriesHash] = await Promise.all([
        this.blocks.getBlockData({ number: blockNumber }),
        this.blocks.getTxEffectLeaves(blockHash),
        this.blocks.getTxEffectCategoriesHash(blockHash, txIndexInBlock),
      ]);
      return { location, blockData, leaves, categoriesHash };
    });
  }
}
