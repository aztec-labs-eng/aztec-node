import type { ARCHIVE_HEIGHT, L1_TO_L2_MSG_TREE_HEIGHT } from '@aztec-labs/constants';
import type { BlockNumber } from '@aztec-labs/foundation/branded-types';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import { MembershipWitness, type SiblingPath } from '@aztec-labs/foundation/trees';
import type { ChainDataSource } from '@aztec-labs/oxide-relay';
import type { BlockHash, BlockParameter, L2BlockSource } from '@aztec-labs/stdlib/block';
import type { L1ToL2MessageSource } from '@aztec-labs/stdlib/messaging';
import type { TxHash } from '@aztec-labs/stdlib/tx';

/** The trees of the node, at the blocks whose state it still has. They throw for the others. */
export type RelayerWorldState = {
  getBlockHashMembershipWitnessAtArchive(
    reference: { archive: Fr },
    blockHash: BlockHash,
  ): Promise<MembershipWitness<typeof ARCHIVE_HEIGHT> | undefined>;
  getL1ToL2MessageMembershipWitness(
    referenceBlock: BlockParameter,
    message: Fr,
  ): Promise<[bigint, SiblingPath<typeof L1_TO_L2_MSG_TREE_HEIGHT>] | undefined>;
};

/** The parts of the node that have what the enclaves of Oxide ask for. */
export type OxideChainDeps = {
  blockSource: Pick<L2BlockSource, 'getTxEffect' | 'getTxEffectMembershipWitness' | 'getBlockData'>;
  worldState: RelayerWorldState;
  messageSource: Pick<L1ToL2MessageSource, 'getL1ToL2MessagesBetweenLeafCounts'>;
};

/** The L2 chain of the node, as the client of Oxide reads it. */
export class OxideChain implements ChainDataSource {
  constructor(private readonly deps: OxideChainDeps) {}

  public getTxEffect(txHash: TxHash) {
    return this.deps.blockSource.getTxEffect(txHash);
  }

  public getTxEffectMembershipWitness(txHash: TxHash) {
    return this.deps.blockSource.getTxEffectMembershipWitness(txHash);
  }

  public async getBlockHeader(blockNumber: BlockNumber) {
    return (await this.deps.blockSource.getBlockData({ number: blockNumber }))?.header;
  }

  public getBlockHashMembershipWitness(archiveRoot: Fr, blockHash: BlockHash) {
    return this.deps.worldState.getBlockHashMembershipWitnessAtArchive({ archive: archiveRoot }, blockHash);
  }

  public async getL1ToL2MessageMembershipWitness(messageHash: Fr, blockHash?: BlockHash) {
    // The transactions to prove are in blocks that are on L1, so a tree of the last one has their messages.
    const block = blockHash ? { hash: blockHash } : 'checkpointed';
    const [index, path] = (await this.deps.worldState.getL1ToL2MessageMembershipWitness(block, messageHash)) ?? [];
    return index !== undefined && path ? MembershipWitness.fromSiblingPath(index, path) : undefined;
  }

  public async getL1ToL2MessageHash(leafIndex: bigint) {
    return (await this.deps.messageSource.getL1ToL2MessagesBetweenLeafCounts(leafIndex, leafIndex + 1n)).at(0);
  }
}
