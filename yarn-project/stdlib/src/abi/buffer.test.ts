import { times } from '@aztec-labs/foundation/collection';
import { randomBytes } from '@aztec-labs/foundation/crypto/random';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { Buffer } from 'buffer';

import { KemCiphertext } from '../keys/kem_ciphertext.js';
import { KemPublicKey } from '../keys/kem_public_key.js';
import { KemSharedSecret } from '../keys/kem_shared_secret.js';
import { P521PublicKey } from '../keys/p521_public_key.js';
import { P521SharedSecret } from '../keys/p521_shared_secret.js';
import {
  bufferAsFields,
  bufferFromExactFieldChunks,
  bufferFromFieldChunks,
  bufferFromFields,
  bufferToFieldChunks,
} from './buffer.js';

describe('buffer', () => {
  it('converts buffer back and forth from fields', () => {
    const buffer = Buffer.from('1234567890abcdef'.repeat(10), 'hex');
    const fields = bufferAsFields(buffer, 20);
    expect(bufferFromFields(fields).toString('hex')).toEqual(buffer.toString('hex'));
  });

  it('throws if max length is exceeded', () => {
    const buffer = Buffer.from('1234567890abcdef'.repeat(10), 'hex');
    expect(() => bufferAsFields(buffer, 3)).toThrow(/exceeds maximum size/);
  });

  it('pads with zeros when declared length exceeds payload', () => {
    // Create a small buffer, encode it, then truncate the field array before decoding.
    const buffer = Buffer.from('aabbccdd', 'hex'); // 4 bytes
    const fields = bufferAsFields(buffer, 10);
    // Declared length is 4 bytes, stored in fields[0]. Payload fields follow.
    // Artificially inflate the declared length to 62 bytes (2 full fields).

    const inflatedFields = [new Fr(62), ...fields.slice(1)];
    const result = bufferFromFields(inflatedFields);
    // Result should be exactly 62 bytes: original 4 bytes followed by 58 zero bytes.
    expect(result.length).toBe(62);
    expect(result.subarray(0, 4).toString('hex')).toEqual('aabbccdd');
    expect(result.subarray(4).every(b => b === 0)).toBe(true);
  });

  it('pads with zeros when payload fields are truncated', () => {
    // Simulate the blob reconstruction scenario: declared length says 93 bytes (3 fields),
    // but only 1 payload field is present.

    const payloadField = Fr.fromBuffer(
      Buffer.from('00' + 'ab'.repeat(31), 'hex'), // 31 bytes of 0xab
    );
    // Declared length = 93 bytes (would need 3 fields), but only 1 field in payload.
    const fields = [new Fr(93), payloadField];
    const result = bufferFromFields(fields);
    expect(result.length).toBe(93);
    // First 31 bytes come from the single payload field.
    expect(result.subarray(0, 31).every(b => b === 0xab)).toBe(true);
    // Remaining 62 bytes are zero-padded.
    expect(result.subarray(31).every(b => b === 0)).toBe(true);
  });

  it('returns exact buffer when payload matches declared length', () => {
    const buffer = Buffer.from('ff'.repeat(31), 'hex'); // exactly 1 field of payload
    const fields = bufferAsFields(buffer, 5);
    const result = bufferFromFields(fields);
    expect(result.length).toBe(31);
    expect(result.toString('hex')).toEqual(buffer.toString('hex'));
  });

  it('returns an empty buffer for an empty field array', () => {
    const result = bufferFromFields([]);
    expect(result.length).toBe(0);
  });

  it.each([0, 1, 31, 32, 63])('round-trips a %i-byte buffer through one field per 31-byte chunk', length => {
    const buffer = Buffer.from(times(length, i => i + 1));

    const fields = bufferToFieldChunks(buffer);

    expect(fields).toHaveLength(Math.ceil(length / 31));
    expect(bufferFromFieldChunks(fields).subarray(0, length)).toEqual(buffer);
  });

  const bytes = (length: number) => Buffer.from(times(length, i => i + 1));

  it.each([0, 1, 31, 32, 62, 63])('recovers a %i-byte buffer from its field chunks', length => {
    const buffer = bytes(length);

    expect(bufferFromExactFieldChunks(bufferToFieldChunks(buffer), length, 'test value')).toEqual(buffer);
  });

  it.each([
    [31, 0],
    [31, 2],
    [32, 1],
    [32, 3],
  ])('rejects %i bytes encoded in %i fields', (length, count) => {
    const fields = [...bufferToFieldChunks(bytes(length)), Fr.ZERO].slice(0, count);

    expect(() => bufferFromExactFieldChunks(fields, length, 'test value')).toThrow(`got ${count}`);
  });

  it('rejects a field with bits above its 31-byte chunk', () => {
    const fields = bufferToFieldChunks(bytes(62));
    fields[1] = fields[1].add(new Fr(1n << 248n));

    expect(() => bufferFromExactFieldChunks(fields, 62, 'test value')).toThrow('Field 1 of a test value');
  });

  it('rejects a last field with bytes past the end of the buffer', () => {
    const fields = bufferToFieldChunks(bytes(32));
    fields[1] = fields[1].add(Fr.ONE);

    expect(() => bufferFromExactFieldChunks(fields, 32, 'test value')).toThrow('Field 1 of a test value');
  });
});

describe('FieldChunkedBuffer', () => {
  const decodable = [KemCiphertext, KemPublicKey, P521PublicKey].map(type => ({ name: type.name, type }));
  const all = [...decodable, ...[KemSharedSecret, P521SharedSecret].map(type => ({ name: type.name, type }))];

  describe.each(all)('$name', ({ type }) => {
    it('wraps SIZE_IN_BYTES bytes, encoded in SIZE_IN_FIELDS fields', () => {
      const buffer = randomBytes(type.SIZE_IN_BYTES);
      const value = type.fromBuffer(buffer);

      expect(value.toBuffer()).toEqual(buffer);
      expect(value.toFields()).toEqual(bufferToFieldChunks(buffer));
      expect(value.toFields()).toHaveLength(type.SIZE_IN_FIELDS);
    });

    it.each([type.SIZE_IN_BYTES - 1, type.SIZE_IN_BYTES + 1, 0])('rejects a %i-byte buffer', length => {
      expect(() => type.fromBuffer(randomBytes(length))).toThrow(`got ${length} bytes`);
    });
  });

  describe.each(decodable)('$name', ({ type }) => {
    it('round-trips through its field encoding', () => {
      const buffer = randomBytes(type.SIZE_IN_BYTES);

      expect(type.fromFields(type.fromBuffer(buffer).toFields()).toBuffer()).toEqual(buffer);
    });
  });
});
