import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import { ml_kem768 as mlKem768 } from '@noble/post-quantum/ml-kem.js';
import type { Buffer } from 'buffer';

import { FieldChunkedBuffer, bufferFromExactFieldChunks, fieldChunkCount } from '../abi/buffer.js';

const NAME = 'KEM ciphertext';

/**
 * The ciphertext of an ML-KEM-768 encapsulation.
 *
 * TypeScript counterpart of aztec-nr's `KemCiphertext`, whose fields are this ciphertext's
 * {@link KemCiphertext.toFields} encoding.
 */
export class KemCiphertext extends FieldChunkedBuffer {
  declare private readonly _branding: 'KemCiphertext';

  /** Byte length of an ML-KEM-768 ciphertext. */
  static readonly SIZE_IN_BYTES = mlKem768.lengths.cipherText!;
  /** Length of the {@link KemCiphertext.toFields} encoding: one field per 31-byte chunk of the ciphertext. */
  static readonly SIZE_IN_FIELDS = fieldChunkCount(KemCiphertext.SIZE_IN_BYTES);

  private constructor(buffer: Buffer) {
    super(buffer, KemCiphertext.SIZE_IN_BYTES, NAME);
  }

  /**
   * Wraps the raw bytes of an ML-KEM-768 ciphertext.
   *
   * @throws If `buffer` is not {@link KemCiphertext.SIZE_IN_BYTES} bytes long.
   */
  static fromBuffer(buffer: Buffer): KemCiphertext {
    return new KemCiphertext(buffer);
  }

  /**
   * Decodes a ciphertext from its {@link KemCiphertext.toFields} encoding.
   *
   * @throws If `fields` is not the {@link KemCiphertext.toFields} encoding of a ciphertext.
   */
  static fromFields(fields: Fr[]): KemCiphertext {
    return new KemCiphertext(bufferFromExactFieldChunks(fields, KemCiphertext.SIZE_IN_BYTES, NAME));
  }
}
