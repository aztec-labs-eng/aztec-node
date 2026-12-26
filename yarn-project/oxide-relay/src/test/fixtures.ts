import { ARCHIVE_HEIGHT, L1_TO_L2_MSG_TREE_HEIGHT } from '@aztec-labs/constants';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { BufferReader } from '@aztec-labs/foundation/serialize';
import { hexToBuffer } from '@aztec-labs/foundation/string';
import { readTestData } from '@aztec-labs/foundation/testing/files';
import { MembershipWitness, SiblingPath } from '@aztec-labs/foundation/trees';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { BlockHash, L2Block } from '@aztec-labs/stdlib/block';
import { type IndexedTxEffect, TxHash, computeTxEffectMembershipWitness } from '@aztec-labs/stdlib/tx';

import type { ChainDataSource } from '../chain_data_source.js';
import type { PortalDomain, WithdrawalFinalizationData, WithdrawalInTx } from '../types.js';

/** What the fixtures say about the only enclave of their fleet. */
export type EnclaveFixture = {
  readonly signingKey: string;
  readonly encryptionKey: { kty: string; crv: string; d: string; x: string; y: string };
  readonly address: string;
  readonly registrationLeafIndex: string;
  readonly attestationRequest: string;
  readonly attestationResponse: string;
};

type LeafWitness = { index: number; hash: string; path: string[] };

/** A withdrawal, with what the code of Oxide exchanges with its enclave to finalize it. */
export type WithdrawalFixture = {
  readonly name: string;
  readonly txHash: string;
  readonly messageHash: string;
  readonly finalizationData: string;
  /** The block of the transaction. */
  readonly block: string;
  readonly txIndexInBlock: number;
  readonly archive: { root: string; checkpointNumber: number };
  /** Witnesses in the archive, by block hash. */
  readonly archiveWitnesses: Record<string, string>;
  /** Witnesses of the message that announced the enclave: in the block of the transaction, and in a later tree. */
  readonly registration: { messageHash: string; path: string[]; later: { path: string[]; lastLeaf: LeafWitness } };
  readonly expected: {
    /** The request before it is sealed, as JSON. */
    request: string;
    sealedRequest: string;
    sealedResponse: string;
    /** The response after it is opened, as JSON. */
    response: string;
  };
};

export type OxideFixtures = {
  readonly deployment: {
    l1ChainId: string;
    rollupVersion: string;
    portal: string;
    l2Token: string;
    teeRegistry: string;
  };
  readonly enclave: EnclaveFixture;
  readonly withdrawals: WithdrawalFixture[];
};

/** Reads what the code of Oxide made for some withdrawals. */
export function readOxideFixtures(): OxideFixtures {
  return JSON.parse(readTestData('yarn-project/oxide-relay/fixtures/withdrawals.json').toString());
}

export function getFixtureDomain({ deployment }: OxideFixtures): PortalDomain {
  return {
    l1ChainId: BigInt(deployment.l1ChainId),
    rollupVersion: BigInt(deployment.rollupVersion),
    l1Portal: EthAddress.fromString(deployment.portal),
    l2Token: AztecAddress.fromStringUnsafe(deployment.l2Token),
    teeRegistry: EthAddress.fromString(deployment.teeRegistry),
  };
}

export function getFixtureWithdrawal({ txHash, finalizationData }: WithdrawalFixture): WithdrawalInTx {
  return {
    txHash: TxHash.fromString(txHash),
    finalizationData: decodeFinalizationData(hexToBuffer(finalizationData)),
  };
}

/** The chain of a fixture. It throws for the trees of old blocks if it has pruned them, as a node does. */
export class FixtureChain implements ChainDataSource {
  private readonly block: L2Block;

  constructor(
    private readonly fixture: WithdrawalFixture,
    private readonly hasPruned = false,
  ) {
    this.block = L2Block.fromBuffer(hexToBuffer(fixture.block));
  }

  public async getTxEffect(txHash: TxHash): Promise<IndexedTxEffect | undefined> {
    const { txIndexInBlock } = this.fixture;
    const data = this.block.body.txEffects[txIndexInBlock];
    return data.txHash.equals(txHash)
      ? {
          data,
          txIndexInBlock,
          l2BlockNumber: this.block.number,
          l2BlockHash: await this.block.hash(),
          slotNumber: this.block.header.getSlot(),
        }
      : undefined;
  }

  public async getTxEffectMembershipWitness() {
    const witness = await computeTxEffectMembershipWitness(this.block.body.txEffects, this.fixture.txIndexInBlock);
    return { ...witness, blockNumber: this.block.number };
  }

  public getBlockHeader() {
    return Promise.resolve(this.block.header);
  }

  public getBlockHashMembershipWitness(archiveRoot: Fr, blockHash: BlockHash) {
    const witness = this.fixture.archiveWitnesses[blockHash.toString()];
    return Promise.resolve(
      witness && archiveRoot.toString() === this.fixture.archive.root
        ? MembershipWitness.fromBuffer(hexToBuffer(witness), ARCHIVE_HEIGHT)
        : undefined,
    );
  }

  public getL1ToL2MessageMembershipWitness(messageHash: Fr, blockHash?: BlockHash) {
    if (blockHash && this.hasPruned) {
      return Promise.reject(new Error(`The tree of block ${blockHash} was pruned`));
    }
    const { registration } = this.fixture;
    const { lastLeaf, path } = registration.later;
    if (messageHash.toString() === lastLeaf.hash) {
      return Promise.resolve(toMessageWitness(lastLeaf.index, lastLeaf.path));
    }
    return Promise.resolve(
      messageHash.toString() === registration.messageHash
        ? toMessageWitness(
            Number(readOxideFixtures().enclave.registrationLeafIndex),
            blockHash ? registration.path : path,
          )
        : undefined,
    );
  }

  public getL1ToL2MessageHash(leafIndex: bigint) {
    const { index, hash } = this.fixture.registration.later.lastLeaf;
    return Promise.resolve(leafIndex === BigInt(index) ? Fr.fromHexString(hash) : undefined);
  }
}

function toMessageWitness(index: number, path: string[]): MembershipWitness<typeof L1_TO_L2_MSG_TREE_HEIGHT> {
  return MembershipWitness.fromSiblingPath(
    BigInt(index),
    new SiblingPath(L1_TO_L2_MSG_TREE_HEIGHT, path.map(hexToBuffer)),
  );
}

/** Decodes the format in which wallets of Oxide keep a withdrawal. */
function decodeFinalizationData(bytes: Buffer): WithdrawalFinalizationData {
  const reader = new BufferReader(bytes);
  return {
    executor: EthAddress.fromBuffer(reader.readBytes(20)),
    amount: reader.readUInt128(),
    proverTip: reader.readUInt128(),
    randomness: Fr.fromBuffer(reader.readBytes(32)),
    withdrawalSignature: {
      sLo: new Fr(reader.readUInt128()),
      sHi: new Fr(reader.readUInt128()),
      rLo: new Fr(reader.readUInt128()),
      rHi: new Fr(reader.readUInt128()),
    },
    userPayload: reader.readBytes(reader.readUInt16()),
  };
}
