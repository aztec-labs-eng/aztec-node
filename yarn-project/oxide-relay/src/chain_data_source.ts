// Modified from yarn-project/oxide-client/src/chain_data_source.ts of Oxide. See NOTICE.md.
import type { ARCHIVE_HEIGHT, L1_TO_L2_MSG_TREE_HEIGHT } from '@aztec-labs/constants';
import type { BlockNumber } from '@aztec-labs/foundation/branded-types';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { MembershipWitness } from '@aztec-labs/foundation/trees';
import type { BlockHash } from '@aztec-labs/stdlib/block';
import type { BlockHeader, IndexedTxEffect, TxEffectMembershipWitness, TxHash } from '@aztec-labs/stdlib/tx';

/** What this package reads from L2. It trusts the source, which is meant to be a node of the same operator. */
export interface ChainDataSource {
  getTxEffect(txHash: TxHash): Promise<IndexedTxEffect | undefined>;
  getTxEffectMembershipWitness(txHash: TxHash): Promise<TxEffectMembershipWitness | undefined>;
  getBlockHeader(blockNumber: BlockNumber): Promise<BlockHeader | undefined>;
  /** Returns the witness of a block in the archive with a given root. */
  getBlockHashMembershipWitness(
    archiveRoot: Fr,
    blockHash: BlockHash,
  ): Promise<MembershipWitness<typeof ARCHIVE_HEIGHT> | undefined>;
  /**
   * Returns the witness of a message from L1 in the tree after a block, or in a recent one if no block is given.
   * @throws if the source no longer has the tree of that block.
   */
  getL1ToL2MessageMembershipWitness(
    messageHash: Fr,
    blockHash?: BlockHash,
  ): Promise<MembershipWitness<typeof L1_TO_L2_MSG_TREE_HEIGHT> | undefined>;
  /** Returns the hash of the message from L1 at an index of their tree. */
  getL1ToL2MessageHash(leafIndex: bigint): Promise<Fr | undefined>;
}
