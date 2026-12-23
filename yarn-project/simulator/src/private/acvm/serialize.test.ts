import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { Buffer } from 'buffer';

import { toACVMField } from './serialize.js';

describe('toACVMField', () => {
  const FIVE = `0x${'5'.padStart(64, '0')}`;

  it.each([
    ['an Fr', new Fr(5)],
    ['an AztecAddress', AztecAddress.fromNumberUnsafe(5)],
    ['an EthAddress', EthAddress.fromNumber(5)],
    ['a number', 5],
    ['a bigint', 5n],
    ['a hex string', '0x05' as const],
    ['a buffer shorter than a field', Buffer.from([5])],
  ])('converts %s to 32 bytes of 0x prefixed hex', (_name, value) => {
    expect(toACVMField(value)).toBe(FIVE);
  });

  it('converts booleans to one and zero', () => {
    expect(toACVMField(true)).toBe(Fr.ONE.toString());
    expect(toACVMField(false)).toBe(Fr.ZERO.toString());
  });

  it('converts the largest field', () => {
    expect(toACVMField(Fr.MAX_FIELD_VALUE)).toBe(`0x${(Fr.MODULUS - 1n).toString(16)}`);
  });

  it('rejects values past the field modulus', () => {
    expect(() => toACVMField(Fr.MODULUS)).toThrow('greater or equal to field modulus');
    expect(() => toACVMField(`0x${Fr.MODULUS.toString(16)}`)).toThrow('greater or equal to field modulus');
  });

  it('rejects a buffer longer than a field', () => {
    expect(() => toACVMField(Buffer.alloc(Fr.SIZE_IN_BYTES + 1))).toThrow('Buffer does not fit in field');
  });
});
