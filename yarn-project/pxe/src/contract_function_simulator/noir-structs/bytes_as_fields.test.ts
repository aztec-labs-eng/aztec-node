import { times } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { Buffer } from 'buffer';

import { decodeBytesFromFields, encodeBytesAsFields } from './bytes_as_fields.js';

describe('BytesAsFields', () => {
  const MAX_31_BYTE_FIELD = new Fr(2n ** 248n - 1n);

  it('encodes bytes into each field from its most significant byte', () => {
    expect(encodeBytesAsFields(Buffer.from([0x41, 0x42]), 2)).toEqual({
      fields: [new Fr(0x4142n * 256n ** 29n), Fr.ZERO],
      numBytes: 2,
    });
  });

  it.each([0, 1, 31, 32, 61, 62])('round-trips %d bytes in 2 fields', length => {
    const bytes = Buffer.from(times(length, i => 255 - i));

    expect(decodeBytesFromFields(encodeBytesAsFields(bytes, 2))).toEqual(bytes);
  });

  it('decodes only the bytes up to the length', () => {
    expect(decodeBytesFromFields({ fields: [MAX_31_BYTE_FIELD, MAX_31_BYTE_FIELD], numBytes: 2 })).toEqual(
      Buffer.from([0xff, 0xff]),
    );
  });

  it('rejects a length beyond the bytes that the fields encode', () => {
    expect(() => decodeBytesFromFields({ fields: [Fr.ZERO, Fr.ZERO], numBytes: 63 })).toThrow(
      'length 63 exceeds the 62 byte(s) that 2 field(s) encode',
    );
  });

  it('rejects a field that does not fit in 31 bytes', () => {
    expect(() =>
      decodeBytesFromFields({ fields: [MAX_31_BYTE_FIELD, MAX_31_BYTE_FIELD.add(Fr.ONE)], numBytes: 1 }),
    ).toThrow('field 1 does not fit in 31 bytes');
  });
});
