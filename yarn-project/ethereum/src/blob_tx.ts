import {
  type Address,
  type ByteArray,
  type Hex,
  type TransactionSerializable,
  type TransactionSerializableEIP4844,
  type TransactionSerialized,
  blobsToCommitments,
  bytesToHex,
  commitmentToVersionedHash,
  concatHex,
  fromRlp,
  getTransactionType,
  hexToBytes,
  keccak256,
  parseTransaction,
  recoverTransactionAddress,
  serializeTransaction,
  toRlp,
} from 'viem';

/**
 * Chains whose execution layer runs Fusaka, which only accepts blob txs in the EIP-7594 network wrapper
 * (wrapper version 1, with cell proofs). Other chains (e.g. anvil) keep the EIP-4844 wrapper. Since foundry 1.8.5, anvil
 * accepts both wrappers on every hardfork, so it gets the EIP-4844 wrapper only because chains are opted in by id here.
 */
const EIP7594_CHAIN_IDS = new Set([
  1, // mainnet
  11_155_111, // sepolia
  560_048, // hoodi
]);

/** Number of cell proofs per blob in an EIP-7594 network wrapper. */
const CELLS_PER_EXT_BLOB = 128;

type KzgWithCellProofs = {
  blobToKzgCommitment(blob: ByteArray): ByteArray;
  computeCellsAndKzgProofs(blob: ByteArray): [ByteArray[], ByteArray[]];
};

type TransactionSignature = Parameters<typeof serializeTransaction>[1];

/** Returns whether blob txs sent to the given chain must use the EIP-7594 network wrapper. */
export function usesEip7594BlobWrapper(chainId: number | undefined): boolean {
  return chainId !== undefined && EIP7594_CHAIN_IDS.has(chainId);
}

/**
 * Serializes a signed tx for broadcasting. Behaves like viem's `serializeTransaction`, except that blob txs
 * for chains that require it are wrapped in the EIP-7594 network wrapper, which viem v2 does not support:
 * `0x03 || rlp([tx_payload_body, wrapper_version, blobs, commitments, cell_proofs])`.
 */
export function serializeSignedTransaction(tx: TransactionSerializable, signature: TransactionSignature): Hex {
  if (getTransactionType(tx) !== 'eip4844' || !tx.blobs || !usesEip7594BlobWrapper(tx.chainId)) {
    return serializeTransaction(tx, signature);
  }

  const kzg = tx.kzg as Partial<KzgWithCellProofs> | undefined;
  if (!kzg?.blobToKzgCommitment || !kzg.computeCellsAndKzgProofs) {
    throw new Error('Serializing an EIP-7594 blob tx requires a kzg instance with computeCellsAndKzgProofs');
  }

  const envelope = serializeTransaction(
    { ...tx, type: 'eip4844', sidecars: false } as TransactionSerializableEIP4844,
    signature,
  );
  const payloadBody = fromRlp(`0x${envelope.slice(4)}`, 'hex');

  const blobs = tx.blobs.map(blob => (typeof blob === 'string' ? blob : bytesToHex(blob)));
  const commitments = blobsToCommitments({ blobs, kzg: kzg as KzgWithCellProofs, to: 'hex' });
  const cellProofs = blobs.flatMap(blob => {
    const [, proofs] = kzg.computeCellsAndKzgProofs!(hexToBytes(blob));
    if (proofs.length !== CELLS_PER_EXT_BLOB) {
      throw new Error(`Expected ${CELLS_PER_EXT_BLOB} cell proofs per blob but got ${proofs.length}`);
    }
    return proofs.map(proof => bytesToHex(proof));
  });

  return concatHex(['0x03', toRlp([payloadBody, '0x01', blobs, commitments, cellProofs])]);
}

/**
 * Parses a signed serialized tx like viem's `parseTransaction`, also accepting blob txs in the EIP-7594 network
 * wrapper. The network wrapper of such txs is dropped, so the result carries no blobs or sidecars.
 */
export function parseSignedTransaction(serializedTransaction: Hex) {
  return parseTransaction(stripEip7594BlobWrapper(serializedTransaction));
}

/**
 * Computes the hash of a signed serialized tx. For blob txs, this is the hash of the tx payload without the network
 * wrapper, i.e. without blobs, commitments, and proofs.
 */
export function computeSignedTransactionHash(serializedTransaction: Hex): Hex {
  if (!serializedTransaction.startsWith('0x03')) {
    return keccak256(serializedTransaction);
  }
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { blobs, sidecars, ...rest } = parseSignedTransaction(serializedTransaction);
  return keccak256(serializeTransaction({ ...rest, type: 'eip4844' } as TransactionSerializableEIP4844));
}

/** Recovers the sender of a signed serialized tx, also accepting blob txs in the EIP-7594 network wrapper. */
export function recoverSignedTransactionAddress(serializedTransaction: Hex): Promise<Address> {
  return recoverTransactionAddress({
    serializedTransaction: stripEip7594BlobWrapper(serializedTransaction) as TransactionSerialized,
  });
}

/**
 * Returns the hashes of the blobs that a signed serialized tx carries, from the commitments in its network wrapper, in
 * either form. Undefined if it has no wrapper. Does not check the blobs against the commitments.
 */
export function getWrappedBlobHashes(serializedTransaction: Hex): Hex[] | undefined {
  return readBlobWrapper(serializedTransaction)?.commitments.map(commitment =>
    commitmentToVersionedHash({ commitment, to: 'hex' }),
  );
}

/**
 * Returns the blobs that a signed serialized tx carries in its network wrapper, in either form. Undefined if it has no
 * wrapper. Does not check them against anything else in the tx.
 */
export function getWrappedBlobs(serializedTransaction: Hex): Hex[] | undefined {
  return readBlobWrapper(serializedTransaction)?.blobs;
}

function readBlobWrapper(serializedTransaction: Hex): { blobs: Hex[]; commitments: Hex[] } | undefined {
  if (!serializedTransaction.startsWith('0x03')) {
    return undefined;
  }
  const decoded = fromRlp(`0x${serializedTransaction.slice(4)}`, 'hex');
  if (!Array.isArray(decoded) || !Array.isArray(decoded[0]) || ![4, 5].includes(decoded.length)) {
    return undefined;
  }
  const [blobs, commitments] = decoded.slice(-3);
  if (!Array.isArray(blobs) || !Array.isArray(commitments) || blobs.length !== commitments.length) {
    return undefined;
  }
  return isHexList(blobs) && isHexList(commitments) ? { blobs, commitments } : undefined;
}

function isHexList(items: readonly unknown[]): items is Hex[] {
  return items.every(item => typeof item === 'string');
}

function stripEip7594BlobWrapper(serializedTransaction: Hex): Hex {
  if (!serializedTransaction.startsWith('0x03')) {
    return serializedTransaction;
  }
  const decoded = fromRlp(`0x${serializedTransaction.slice(4)}`, 'hex');
  if (Array.isArray(decoded) && decoded.length === 5 && Array.isArray(decoded[0]) && decoded[1] === '0x01') {
    return concatHex(['0x03', toRlp(decoded[0])]);
  }
  return serializedTransaction;
}
