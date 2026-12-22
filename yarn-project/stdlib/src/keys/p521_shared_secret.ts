import { P521_SHARED_SECRET_SIZE_IN_BYTES } from '@aztec-labs/foundation/crypto/p521';
import type { Buffer } from 'buffer';

import { FieldChunkedBuffer, fieldChunkCount } from '../abi/buffer.js';

/**
 * The secret a P-521 ECDH exchange establishes: the x-coordinate of the shared point.
 *
 * TypeScript counterpart of aztec-nr's `P521SharedSecret`, whose fields are this secret's
 * {@link P521SharedSecret.toFields} encoding.
 */
export class P521SharedSecret extends FieldChunkedBuffer {
  declare private readonly _branding: 'P521SharedSecret';

  /** Byte length of a P-521 shared secret. */
  static readonly SIZE_IN_BYTES = P521_SHARED_SECRET_SIZE_IN_BYTES;
  /** Length of the {@link P521SharedSecret.toFields} encoding: one field per 31-byte chunk of the secret. */
  static readonly SIZE_IN_FIELDS = fieldChunkCount(P521SharedSecret.SIZE_IN_BYTES);

  private constructor(buffer: Buffer) {
    super(buffer, P521SharedSecret.SIZE_IN_BYTES, 'P-521 shared secret');
  }

  /**
   * Wraps the raw bytes of a P-521 shared secret.
   *
   * @throws If `buffer` is not {@link P521SharedSecret.SIZE_IN_BYTES} bytes long.
   */
  static fromBuffer(buffer: Buffer): P521SharedSecret {
    return new P521SharedSecret(buffer);
  }
}
