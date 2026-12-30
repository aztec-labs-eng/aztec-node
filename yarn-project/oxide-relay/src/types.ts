// Modified from yarn-project/oxide-lib-tee/src/types.ts, yarn-project/oxide-lib-tee/src/attestation/user_data.ts and
// yarn-project/oxide-lib/src/withdrawal_finalization_data.ts of Oxide. See NOTICE.md.
import type { ARCHIVE_HEIGHT, L1_TO_L2_MSG_TREE_HEIGHT } from '@aztec-labs/constants';
import { toBigIntBE } from '@aztec-labs/foundation/bigint-buffer';
import { Buffer32 } from '@aztec-labs/foundation/buffer';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { Signature } from '@aztec-labs/foundation/eth-signature';
import type { MembershipWitness } from '@aztec-labs/foundation/trees';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { BlockHash } from '@aztec-labs/stdlib/block';
import type { BlockHeader, TxHash } from '@aztec-labs/stdlib/tx';
import { Buffer } from 'buffer';
import { z } from 'zod';

/** The contracts of an Oxide deployment, and the chains they are on. */
export type PortalDomain = {
  readonly l1ChainId: bigint;
  readonly rollupVersion: bigint;
  readonly l1Portal: EthAddress;
  readonly l2Token: AztecAddress;
  readonly teeRegistry: EthAddress;
};

/** A signature of an enclave as the L2 token takes it: each half has the 128 bits of an integer in Noir. */
export type K1NoteSignature = {
  readonly sLo: Fr;
  readonly sHi: Fr;
  readonly rLo: Fr;
  readonly rHi: Fr;
};

/** A withdrawal as it was initiated. The message to the portal only has the hash of the first values. */
export type WithdrawalFinalizationData = {
  readonly executor: EthAddress;
  readonly amount: bigint;
  readonly proverTip: bigint;
  readonly randomness: Fr;
  readonly userPayload: Buffer;
  /** With which an enclave authorized the withdrawal on L2. */
  readonly withdrawalSignature: K1NoteSignature;
};

/** A withdrawal, and the transaction that says to have initiated it. */
export type WithdrawalInTx = {
  readonly txHash: TxHash;
  readonly finalizationData: WithdrawalFinalizationData;
};

export type SecpPublicKey = {
  readonly x: Buffer32;
  readonly y: Buffer32;
};

/** The public keys of an enclave: one on secp256k1 to sign, and one on P-256 to encrypt. */
export type EnclaveKeys = {
  readonly publicKeyX: Buffer32;
  readonly publicKeyY: Buffer32;
  readonly encPubKeyX: Buffer32;
  readonly encPubKeyY: Buffer32;
};

const buffer32Schema = z
  .string()
  .regex(/^(0x)?[0-9a-fA-F]{64}$/, 'Expected 32 bytes in hexadecimal')
  .transform(value => Buffer32.fromString(value));

/** The keys in an attestation. Its document is left out, since the registry on L1 has verified it. */
export const attestationSchema = z
  .object({
    userData: z.object({
      publicKeyX: buffer32Schema,
      publicKeyY: buffer32Schema,
      encPubKeyX: buffer32Schema,
      encPubKeyY: buffer32Schema,
    }),
  })
  .transform(({ userData }): EnclaveKeys => userData);

/** The effects of a transaction, with hashes in place of the ones that enclaves do not read. */
export type TxEffectHintData = {
  readonly txStartMarker: Fr;
  readonly txHash: Fr;
  readonly transactionFee: Fr;
  readonly noteHashes: readonly Fr[];
  readonly nullifiers: readonly Fr[];
  readonly l2ToL1Msgs: readonly Fr[];
  readonly privateLogs: readonly (readonly Fr[])[];
  readonly publicDataWritesHash: Fr;
  readonly publicLogsHash: Fr;
  readonly contractClassLogHash: Fr;
};

/** Proves that a transaction had some effects in a block. */
export type TxEffectsHints = {
  readonly txBlockHeader: BlockHeader;
  readonly txEffect: TxEffectHintData;
  /** Index of the leaf at its own depth, since the tree of effects is not balanced. */
  readonly leafIndex: bigint;
  /** From the leaf to `txBlockHeader.txEffectsTreeRoot`. */
  readonly siblingPath: readonly Fr[];
};

/** What an enclave needs to sign the finalization of a withdrawal. */
export type WithdrawalFinalizationInput = {
  readonly archiveRoot: Fr;
  readonly hints: {
    /** Proves that the block of the transaction is in the archive. */
    readonly archiveMembershipWitness: MembershipWitness<typeof ARCHIVE_HEIGHT>;
    readonly txEffectsHints: TxEffectsHints;
  };
  readonly withdrawalSignature: K1NoteSignature;
  /** Hash of the message to the portal. */
  readonly messageHash: Fr;
  /** Proves that the block that the operation was built on is in the archive. */
  readonly anchorBlockHashMembershipWitness: MembershipWitness<typeof ARCHIVE_HEIGHT>;
  /** Proves that the enclave that authorized the withdrawal was registered by the block of the transaction. */
  readonly signerRegistrationWitness: MembershipWitness<typeof L1_TO_L2_MSG_TREE_HEIGHT>;
};

/** What an enclave signs so that the portal pays a withdrawal. */
export type WithdrawalFinalizationOutput = {
  readonly withdrawalId: Buffer32;
  readonly finalDigest: Buffer32;
  readonly signature: Signature;
};

export const withdrawalFinalizationOutputSchema: z.ZodType<WithdrawalFinalizationOutput> = z.object({
  withdrawalId: buffer32Schema,
  finalDigest: buffer32Schema,
  signature: Signature.schema,
});

/** What an operation publishes about the enclave that authorized it. */
export class TEEMetadata {
  constructor(
    public readonly pubKeyXHi: Fr,
    public readonly pubKeyXLo: Fr,
    public readonly pubKeyYHi: Fr,
    public readonly pubKeyYLo: Fr,
    /** The block that the operation was built on. */
    public readonly anchorBlockHash: BlockHash,
    /** Index of the message to L2 that announced the enclave. */
    public readonly registrationLeafIndex: Fr,
  ) {}

  /** Joins the halves of the key, which have 128 bits each. */
  public publicKey(): SecpPublicKey {
    return {
      x: joinSecpCoord(this.pubKeyXHi, this.pubKeyXLo),
      y: joinSecpCoord(this.pubKeyYHi, this.pubKeyYLo),
    };
  }
}

/** Splits a signature into the halves that the L2 token takes. */
export function toK1NoteSignature({ r, s }: { r: Buffer32; s: Buffer32 }): K1NoteSignature {
  const [rHi, rLo] = splitHalves(r);
  const [sHi, sLo] = splitHalves(s);
  return { sLo, sHi, rLo, rHi };
}

function splitHalves(value: Buffer32): [hi: Fr, lo: Fr] {
  const buffer = value.toBuffer();
  return [new Fr(toBigIntBE(buffer.subarray(0, 16))), new Fr(toBigIntBE(buffer.subarray(16)))];
}

function joinSecpCoord(hi: Fr, lo: Fr): Buffer32 {
  return Buffer32.fromBuffer(Buffer.concat([hi.toBuffer().subarray(16), lo.toBuffer().subarray(16)]));
}
