import type { ABIParameter, AbiType } from '@aztec-labs/stdlib/abi';
import { ephemeralArrayOf } from '@aztec-labs/stdlib/testing';

import { encodeArgs } from './encoding.js';

describe('encodeArgs', () => {
  const field: AbiType = { kind: 'field' };
  const point: AbiType = {
    kind: 'struct',
    path: 'test::Point',
    fields: [
      { name: 'x', type: field },
      { name: 'y', type: { kind: 'integer', sign: 'unsigned', width: 32 } },
    ],
  };
  const parameter = (type: AbiType): ABIParameter => ({ name: 'values', type, visibility: 'private' });

  it('parses an array of fixed-size arrays', () => {
    const rows: AbiType = { kind: 'array', length: 2, type: { kind: 'array', length: 2, type: field } };

    expect(encodeArgs(['[[1, 2], [3, 4]]'], [parameter(rows)])).toEqual([
      [
        [1n, 2n],
        [3n, 4n],
      ],
    ]);
  });

  it('parses a struct with a struct field', () => {
    const segment: AbiType = {
      kind: 'struct',
      path: 'test::Segment',
      fields: [
        { name: 'start', type: point },
        { name: 'end', type: point },
      ],
    };

    expect(encodeArgs(['{"start": {"x": 1, "y": 2}, "end": {"x": 3, "y": 4}}'], [parameter(segment)])).toEqual([
      { start: { x: 1n, y: 2n }, end: { x: 3n, y: 4n } },
    ]);
  });

  it('parses booleans inside an array', () => {
    const flags: AbiType = { kind: 'array', length: 2, type: { kind: 'boolean' } };

    expect(encodeArgs(['[true, false]'], [parameter(flags)])).toEqual([[true, false]]);
  });

  it('parses struct fields set to zero or false', () => {
    const flagged: AbiType = {
      kind: 'struct',
      path: 'test::Flagged',
      fields: [
        { name: 'x', type: field },
        { name: 'flag', type: { kind: 'boolean' } },
      ],
    };

    expect(encodeArgs(['{"x": 0, "flag": false}'], [parameter(flagged)])).toEqual([{ x: 0n, flag: false }]);
  });

  it('throws when a struct field is missing', () => {
    expect(() => encodeArgs(['{"x": 1}'], [parameter(point)])).toThrow('Expected field y not found in struct values.');
  });

  describe('ephemeral arrays', () => {
    it('parses an ephemeral array as an array of its elements', () => {
      expect(encodeArgs(['[1, 2, 3]'], [parameter(ephemeralArrayOf(field))])).toEqual([[1n, 2n, 3n]]);
    });

    it('parses an empty ephemeral array', () => {
      expect(encodeArgs(['[]'], [parameter(ephemeralArrayOf(field))])).toEqual([[]]);
    });

    it('parses each element of an ephemeral array of structs', () => {
      expect(encodeArgs(['[{"x": 1, "y": 2}, {"x": 3, "y": 4}]'], [parameter(ephemeralArrayOf(point))])).toEqual([
        [
          { x: 1n, y: 2n },
          { x: 3n, y: 4n },
        ],
      ]);
    });

    it('parses each element of an ephemeral array of fixed-size arrays', () => {
      const pair: AbiType = { kind: 'array', length: 2, type: field };

      expect(encodeArgs(['[[1, 2], [3, 4]]'], [parameter(ephemeralArrayOf(pair))])).toEqual([
        [
          [1n, 2n],
          [3n, 4n],
        ],
      ]);
    });

    it('throws when the argument is not an array', () => {
      expect(() => encodeArgs(['{"slot": 1}'], [parameter(ephemeralArrayOf(field))])).toThrow(
        'Invalid argument {"slot": 1} passed for array parameter values.',
      );
    });
  });
});
