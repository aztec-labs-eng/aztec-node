import { padArrayEnd } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { bufferFromFieldChunks, bufferToFieldChunks } from '@aztec-labs/stdlib/abi';
import type { Buffer } from 'buffer';

/** Number of bytes each field encodes: the most that fit in any field. */
const BYTES_PER_FIELD = Fr.SIZE_IN_BYTES - 1;

/** TypeScript counterpart of `BytesAsFields` in Aztec.nr. */
export type BytesAsFields = { fields: Fr[]; numBytes: number };

/** Encodes `bytes` as Aztec.nr's `encode_bytes_as_fields` does, in `numFields` fields. */
export function encodeBytesAsFields(bytes: Buffer, numFields: number): BytesAsFields {
  return { fields: padArrayEnd(bufferToFieldChunks(bytes), Fr.ZERO, numFields), numBytes: bytes.length };
}

/**
 * Decodes the bytes that `bytes` holds.
 *
 * @throws If its fields encode fewer bytes than its length, or if any of them does not fit in 31 bytes.
 */
export function decodeBytesFromFields({ fields, numBytes }: BytesAsFields): Buffer {
  const maxBytes = fields.length * BYTES_PER_FIELD;
  if (numBytes > maxBytes) {
    throw new Error(
      `Malformed bytes: length ${numBytes} exceeds the ${maxBytes} byte(s) that ${fields.length} field(s) encode`,
    );
  }
  const invalidIndex = fields.findIndex(field => field.toBigInt() >> BigInt(BYTES_PER_FIELD * 8) !== 0n);
  if (invalidIndex !== -1) {
    throw new Error(`Malformed bytes: field ${invalidIndex} does not fit in 31 bytes: ${fields[invalidIndex]}`);
  }
  return bufferFromFieldChunks(fields).subarray(0, numBytes);
}
