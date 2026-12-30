/* eslint-disable camelcase */
import { type Abi, type WitnessMap, abiEncode } from '@aztec-foundation/noir-noirc_abi';

import { Fr } from '@aztec-labs/foundation/curves/bn254';

import { decodeReturnValue } from './decode_return_value.js';

describe('decodeReturnValue', () => {
  const abi: Abi = {
    abi_version: 1,
    parameters: [
      { name: 'a', type: { kind: 'field' }, visibility: 'private' },
      { name: 'b', type: { kind: 'array', length: 2, type: { kind: 'boolean' } }, visibility: 'private' },
    ],
    return_type: {
      abi_type: {
        kind: 'struct',
        path: 'Returned',
        fields: [
          { name: 'x', type: { kind: 'integer', sign: 'unsigned', width: 32 } },
          { name: 'y', type: { kind: 'array', length: 2, type: { kind: 'field' } } },
        ],
      },
      visibility: 'public',
    },
    error_types: {},
  };
  const inputs = { a: new Fr(1).toString(), b: [true, false] };
  const returnValue = { x: '0x02', y: [new Fr(3).toString(), new Fr(4).toString()] };

  let solvedWitness: WitnessMap;

  beforeEach(() => {
    solvedWitness = abiEncode(abi, inputs, returnValue);
    // A solved witness also holds the circuit's other witnesses, after the parameters and the return value.
    solvedWitness.set(solvedWitness.size, new Fr(5).toString());
  });

  it('decodes the return value', () => {
    const { x, y } = decodeReturnValue<typeof returnValue>(abi, solvedWitness);

    expect(BigInt(x)).toEqual(BigInt(returnValue.x));
    expect(y.map(Fr.fromHexString)).toEqual(returnValue.y.map(Fr.fromHexString));
  });

  it('decodes a circuit that returns nothing to null', () => {
    expect(decodeReturnValue({ ...abi, return_type: null }, abiEncode(abi, inputs))).toBeNull();
  });

  it('rejects a witness that lacks part of the return value', () => {
    // The witness holds `a` at index 0 and `b` at 1 and 2, then `x` at 3 and `y` at 4 and 5.
    const firstIndexOfY = 4;
    solvedWitness.delete(firstIndexOfY);

    expect(() => decodeReturnValue(abi, solvedWitness)).toThrow(`Missing return value for index ${firstIndexOfY}`);
  });
});
