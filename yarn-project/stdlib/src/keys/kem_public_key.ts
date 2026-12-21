import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import { ml_kem768 as mlKem768 } from '@noble/post-quantum/ml-kem.js';
import type { Buffer } from 'buffer';

import { FieldChunkedBuffer, bufferFromExactFieldChunks, fieldChunkCount } from '../abi/buffer.js';

const NAME = 'KEM public key';

/**
 * An ML-KEM-768 public key, the part of a {@link PostQuantumPublicKey} that senders encapsulate to.
 *
 * TypeScript counterpart of aztec-nr's `KemPublicKey`, whose fields are this key's {@link KemPublicKey.toFields}
 * encoding.
 */
export class KemPublicKey extends FieldChunkedBuffer {
  declare private readonly _branding: 'KemPublicKey';

  /** Byte length of an ML-KEM-768 public key. */
  static readonly SIZE_IN_BYTES = mlKem768.lengths.publicKey!;
  /** Length of the {@link KemPublicKey.toFields} encoding: one field per 31-byte chunk of the key. */
  static readonly SIZE_IN_FIELDS = fieldChunkCount(KemPublicKey.SIZE_IN_BYTES);

  private constructor(buffer: Buffer) {
    super(buffer, KemPublicKey.SIZE_IN_BYTES, NAME);
  }

  /**
   * Wraps the raw bytes of an ML-KEM-768 public key.
   *
   * @throws If `buffer` is not {@link KemPublicKey.SIZE_IN_BYTES} bytes long.
   */
  static fromBuffer(buffer: Buffer): KemPublicKey {
    return new KemPublicKey(buffer);
  }

  /**
   * Decodes a key from its {@link KemPublicKey.toFields} encoding.
   *
   * @throws If `fields` is not the {@link KemPublicKey.toFields} encoding of a key.
   */
  static fromFields(fields: Fr[]): KemPublicKey {
    return new KemPublicKey(bufferFromExactFieldChunks(fields, KemPublicKey.SIZE_IN_BYTES, NAME));
  }
}
