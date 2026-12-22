import type { Buffer } from 'buffer';

import { FieldChunkedBuffer, fieldChunkCount } from '../abi/buffer.js';

/**
 * The secret an ML-KEM-768 encapsulation establishes.
 *
 * TypeScript counterpart of aztec-nr's `KemSharedSecret`, whose fields are this secret's
 * {@link KemSharedSecret.toFields} encoding.
 */
export class KemSharedSecret extends FieldChunkedBuffer {
  declare private readonly _branding: 'KemSharedSecret';

  /** Byte length of an ML-KEM-768 shared secret. */
  static readonly SIZE_IN_BYTES = 32;
  /** Length of the {@link KemSharedSecret.toFields} encoding: one field per 31-byte chunk of the secret. */
  static readonly SIZE_IN_FIELDS = fieldChunkCount(KemSharedSecret.SIZE_IN_BYTES);

  private constructor(buffer: Buffer) {
    super(buffer, KemSharedSecret.SIZE_IN_BYTES, 'KEM shared secret');
  }

  /**
   * Wraps the raw bytes of an ML-KEM-768 shared secret.
   *
   * @throws If `buffer` is not {@link KemSharedSecret.SIZE_IN_BYTES} bytes long.
   */
  static fromBuffer(buffer: Buffer): KemSharedSecret {
    return new KemSharedSecret(buffer);
  }
}
