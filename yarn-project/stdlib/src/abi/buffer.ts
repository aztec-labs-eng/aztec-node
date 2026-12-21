import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { Buffer } from 'buffer';
import chunk from 'lodash.chunk';

/**
 * Formats a buffer as an array of fields. Splits the input into 31-byte chunks, and stores each
 * of them into a field, omitting the field's first byte, then adds zero-fields at the end until the max length.
 * @param input - Input to format.
 * @param targetLength - Length of the target array in number of fields.
 * @returns A field with the total length in bytes, followed by an array of fields such that their concatenation is equal to the input buffer, followed by enough zeroes to reach targetLength.
 */
export function bufferAsFields(input: Buffer, targetLength: number): Fr[] {
  const encoded = [new Fr(input.length), ...bufferToFieldChunks(input)];
  if (encoded.length > targetLength) {
    throw new Error(`Input buffer exceeds maximum size: got ${encoded.length} but max is ${targetLength}`);
  }
  // Fun fact: we cannot use padArrayEnd here since typescript cannot deal with a Tuple this big
  return [...encoded, ...Array(targetLength - encoded.length).fill(Fr.ZERO)];
}

/**
 * Recovers a buffer from an array of fields previously encoded with bufferAsFields.
 *
 * The first field encodes the byte length of the original buffer. The remaining fields
 * each carry 31 bytes of payload (the leading byte of each 32-byte field element is skipped).
 *
 * If the declared byte length exceeds the bytes available from the payload fields, the result
 * is zero-padded to the full declared length. This is important for correctness when the field
 * array has been truncated (e.g. contract class logs reconstructed from blobs using a short
 * emittedLength): without padding, the resulting buffer would be shorter than declared, causing
 * bytecode commitment computations to diverge from what the circuit produced.
 *
 * @param fields - An output from bufferAsFields: [byteLength, ...payloadFields].
 * @param maxByteLength - Optional upper bound on the declared byte length. When the field array comes
 *   from untrusted input (e.g. a gossiped contract-class log), pass the payload capacity so an
 *   attacker-declared length cannot force a large `Buffer.alloc` before the value is otherwise
 *   rejected. Throws if the declared length exceeds it, before allocating.
 * @returns A buffer of exactly `byteLength` bytes.
 */
export function bufferFromFields(fields: Fr[], maxByteLength?: number): Buffer {
  // A valid bufferAsFields output always has at least the leading byte-length field, so an empty
  // input encodes no data. Guard so `length` (the destructured head) is never undefined.
  if (fields.length === 0) {
    return Buffer.alloc(0);
  }
  const [length, ...payload] = fields;
  const byteLength = length.toNumber();
  if (maxByteLength !== undefined && byteLength > maxByteLength) {
    throw new Error(`Declared byte length ${byteLength} exceeds maximum ${maxByteLength}`);
  }
  const raw = bufferFromFieldChunks(payload);
  if (raw.length >= byteLength) {
    return raw.subarray(0, byteLength);
  }
  // Pad with zeros if the declared length exceeds the available payload bytes.
  // This ensures the returned buffer always matches the declared length, so that
  // downstream bytecode commitment computations are consistent even when the
  // source field array was truncated (e.g. reconstructed from blob with a short emittedLength).
  const result = Buffer.alloc(byteLength);
  raw.copy(result);
  return result;
}

/**
 * Splits a buffer into 31-byte chunks and stores each in a field, omitting the field's first byte so that it fits. The
 * last chunk holds the remaining bytes, followed by zeros.
 */
export function bufferToFieldChunks(input: Buffer): Fr[] {
  return chunk(input, Fr.SIZE_IN_BYTES - 1).map(c => {
    const fieldBytes = Buffer.alloc(Fr.SIZE_IN_BYTES);
    Buffer.from(c).copy(fieldBytes, 1);
    return Fr.fromBuffer(fieldBytes);
  });
}

/** Number of fields {@link bufferToFieldChunks} stores `byteLength` bytes in. */
export function fieldChunkCount(byteLength: number): number {
  return Math.ceil(byteLength / (Fr.SIZE_IN_BYTES - 1));
}

/**
 * Concatenates the 31-byte chunks {@link bufferToFieldChunks} stores in fields, ignoring each field's first byte. The
 * result is 31 bytes per field, so it ends with the zeros that pad the last chunk.
 */
export function bufferFromFieldChunks(fields: Fr[]): Buffer {
  return Buffer.concat(fields.map(f => f.toBuffer().subarray(1)));
}

/**
 * Recovers the `byteLength` bytes that {@link bufferToFieldChunks} stored in `fields`.
 *
 * Unlike {@link bufferFromFieldChunks}, it only accepts the fields `bufferToFieldChunks` produces for those bytes, so
 * that no two field arrays decode to the same bytes.
 *
 * @param name - What the bytes are, for error messages: a noun phrase with no article, e.g. `'KEM ciphertext'`.
 * @throws If `fields` is not the {@link bufferToFieldChunks} encoding of `byteLength` bytes.
 */
export function bufferFromExactFieldChunks(fields: Fr[], byteLength: number, name: string): Buffer {
  const fieldCount = fieldChunkCount(byteLength);
  if (fields.length !== fieldCount) {
    throw new Error(`A ${name} is encoded in ${fieldCount} fields, got ${fields.length}`);
  }
  const buffer = bufferFromFieldChunks(fields).subarray(0, byteLength);
  // Decoding ignores each field's top byte, and the last field's bytes past `byteLength`, so a field with bits set
  // there decodes to the same bytes as a well-formed encoding. Re-encoding the bytes and comparing catches it.
  const index = bufferToFieldChunks(buffer).findIndex((field, i) => !field.equals(fields[i]));
  if (index !== -1) {
    throw new Error(`Field ${index} of a ${name} encoding holds bits outside the ${name}: ${fields[index]}`);
  }
  return buffer;
}

/**
 * Bytes of a fixed length, such as a key or a ciphertext, encoded in fields as their 31-byte chunks
 * ({@link bufferToFieldChunks}).
 *
 * Each subclass is one kind of value, with its own length, and wraps only bytes of that length.
 */
export abstract class FieldChunkedBuffer {
  private readonly bytes: Buffer;

  /**
   * @param name - What the bytes are, for error messages: a noun phrase with no article, e.g. `'KEM ciphertext'`.
   * @throws If `bytes` is not `byteLength` bytes long.
   */
  protected constructor(bytes: Buffer, byteLength: number, name: string) {
    if (bytes.length !== byteLength) {
      throw new Error(`A ${name} is ${byteLength} bytes long, got ${bytes.length} bytes`);
    }
    this.bytes = Buffer.from(bytes);
  }

  toBuffer(): Buffer {
    return Buffer.from(this.bytes);
  }

  /** Encodes the bytes as one field per 31-byte chunk ({@link bufferToFieldChunks}). */
  toFields(): Fr[] {
    return bufferToFieldChunks(this.bytes);
  }
}
