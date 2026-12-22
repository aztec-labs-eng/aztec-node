import { P521_PUBLIC_KEY_SIZE_IN_BYTES } from '@aztec-labs/foundation/crypto/p521';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { Buffer } from 'buffer';

import { FieldChunkedBuffer, bufferFromExactFieldChunks, fieldChunkCount } from '../abi/buffer.js';

const NAME = 'P-521 public key';

/**
 * A P-521 public key in SEC1 compressed form.
 *
 * It need not be the encoding of a point on the curve: the operations that take it report that case themselves.
 *
 * TypeScript counterpart of aztec-nr's `P521PublicKey`, whose fields are this key's {@link P521PublicKey.toFields}
 * encoding.
 */
export class P521PublicKey extends FieldChunkedBuffer {
  declare private readonly _branding: 'P521PublicKey';

  /** Byte length of a P-521 public key in SEC1 compressed form. */
  static readonly SIZE_IN_BYTES = P521_PUBLIC_KEY_SIZE_IN_BYTES;
  /** Length of the {@link P521PublicKey.toFields} encoding: one field per 31-byte chunk of the key. */
  static readonly SIZE_IN_FIELDS = fieldChunkCount(P521PublicKey.SIZE_IN_BYTES);

  private constructor(buffer: Buffer) {
    super(buffer, P521PublicKey.SIZE_IN_BYTES, NAME);
  }

  /**
   * Wraps the raw bytes of a P-521 public key in SEC1 compressed form.
   *
   * @throws If `buffer` is not {@link P521PublicKey.SIZE_IN_BYTES} bytes long.
   */
  static fromBuffer(buffer: Buffer): P521PublicKey {
    return new P521PublicKey(buffer);
  }

  /**
   * Decodes a key from its {@link P521PublicKey.toFields} encoding.
   *
   * @throws If `fields` is not the {@link P521PublicKey.toFields} encoding of a key.
   */
  static fromFields(fields: Fr[]): P521PublicKey {
    return new P521PublicKey(bufferFromExactFieldChunks(fields, P521PublicKey.SIZE_IN_BYTES, NAME));
  }
}
