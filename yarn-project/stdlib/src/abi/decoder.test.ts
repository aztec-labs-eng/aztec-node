import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { Buffer } from 'buffer';

import { AztecAddress } from '../aztec-address/index.js';
import { ephemeralArrayOf } from '../tests/mocks.js';
import type { ABIParameterVisibility, AbiType, FunctionArtifact } from './abi.js';
import { decodeEachFromAbi, decodeFromAbi } from './decoder.js';
import { decodeFunctionSignature, decodeFunctionSignatureWithParameterNames } from './function_signature_decoder.js';

describe('abi/decoder', () => {
  // Copied from noir-contracts/contracts/test_contract/target/Test.json
  const abi = {
    name: 'testCodeGen',
    parameters: [
      { name: 'aField', type: { kind: 'field' }, visibility: 'private' },
      { name: 'aBool', type: { kind: 'boolean' }, visibility: 'private' },
      { name: 'aNumber', type: { kind: 'integer', sign: 'unsigned', width: 32 }, visibility: 'private' },
      { name: 'anArray', type: { kind: 'array', length: 2, type: { kind: 'field' } }, visibility: 'private' },
      {
        name: 'aStruct',
        type: {
          kind: 'struct',
          path: 'Test::DummyNote',
          fields: [
            { name: 'amount', type: { kind: 'field' } },
            { name: 'secretHash', type: { kind: 'field' } },
          ],
        },
        visibility: 'private' as ABIParameterVisibility,
      },
      {
        name: 'aDeepStruct',
        type: {
          kind: 'struct',
          path: 'Test::DeepStruct',
          fields: [
            { name: 'aField', type: { kind: 'field' } },
            { name: 'aBool', type: { kind: 'boolean' } },
            {
              name: 'aNote',
              type: {
                kind: 'struct',
                path: 'Test::DummyNote',
                fields: [
                  { name: 'amount', type: { kind: 'field' } },
                  { name: 'secretHash', type: { kind: 'field' } },
                ],
              },
            },
            {
              name: 'manyNotes',
              type: {
                kind: 'array',
                length: 3,
                type: {
                  kind: 'struct',
                  path: 'Test::DummyNote',
                  fields: [
                    { name: 'amount', type: { kind: 'field' } },
                    { name: 'secretHash', type: { kind: 'field' } },
                  ],
                },
              },
            },
          ],
        },
        visibility: 'private' as ABIParameterVisibility,
      },
    ],
  } as Pick<FunctionArtifact, 'name' | 'parameters'>;

  it('decodes function signature', () => {
    expect(decodeFunctionSignature(abi.name, abi.parameters)).toMatchInlineSnapshot(
      `"testCodeGen(Field,bool,u32,[Field;2],(Field,Field),(Field,bool,(Field,Field),[(Field,Field);3]))"`,
    );
  });

  it('decodes an ephemeral array in a function signature as an array of its elements, unlike a one-field struct', () => {
    const address: AbiType = {
      kind: 'struct',
      path: 'aztec::protocol_types::address::aztec_address::AztecAddress',
      fields: [{ name: 'inner', type: { kind: 'field' } }],
    };
    const signatureOf = (type: AbiType) =>
      decodeFunctionSignature('foo', [{ name: 'values', type, visibility: 'private' }]);

    expect(signatureOf(address)).toEqual('foo((Field))');
    expect(signatureOf(ephemeralArrayOf({ kind: 'field' }))).toEqual('foo([Field])');
    expect(signatureOf(ephemeralArrayOf(address))).toEqual('foo([(Field)])');
  });

  it('decodes a tuple in a function signature as its members', () => {
    const parameters = [
      {
        name: 'pair',
        type: { kind: 'tuple', fields: [{ kind: 'field' }, { kind: 'integer', sign: 'unsigned', width: 32 }] },
        visibility: 'private',
      },
    ] satisfies FunctionArtifact['parameters'];

    expect(decodeFunctionSignature('foo', parameters)).toEqual('foo((Field,u32))');
    expect(decodeFunctionSignatureWithParameterNames('foo', parameters)).toEqual('foo(pair: (Field, u32))');
  });

  it('decodes function signature with parameter names', () => {
    expect(decodeFunctionSignatureWithParameterNames(abi.name, abi.parameters)).toMatchInlineSnapshot(
      `"testCodeGen(aField: Field, aBool: bool, aNumber: u32, anArray: [Field;2], aStruct: (amount: Field, secretHash: Field), aDeepStruct: (aField: Field, aBool: bool, aNote: (amount: Field, secretHash: Field), manyNotes: [(amount: Field, secretHash: Field);3]))"`,
    );
  });
});

describe('decoder', () => {
  it('decodes an i8', () => {
    let decoded = decodeFromAbi(
      {
        kind: 'integer',
        sign: 'signed',
        width: 8,
      },
      [Fr.fromBuffer(Buffer.from('00000000000000000000000000000000000000000000000000000000000000ff', 'hex'))],
    );
    expect(decoded).toBe(-1n);

    decoded = decodeFromAbi(
      {
        kind: 'integer',
        sign: 'signed',
        width: 8,
      },
      [Fr.fromBuffer(Buffer.from('000000000000000000000000000000000000000000000000000000000000007f', 'hex'))],
    );
    expect(decoded).toBe(2n ** 7n - 1n);
  });

  it('decodes an i16', () => {
    let decoded = decodeFromAbi(
      {
        kind: 'integer',
        sign: 'signed',
        width: 16,
      },
      [Fr.fromBuffer(Buffer.from('000000000000000000000000000000000000000000000000000000000000ffff', 'hex'))],
    );
    expect(decoded).toBe(-1n);

    decoded = decodeFromAbi(
      {
        kind: 'integer',
        sign: 'signed',
        width: 16,
      },
      [Fr.fromBuffer(Buffer.from('0000000000000000000000000000000000000000000000000000000000007fff', 'hex'))],
    );
    expect(decoded).toBe(2n ** 15n - 1n);
  });

  it('decodes an i32', () => {
    let decoded = decodeFromAbi(
      {
        kind: 'integer',
        sign: 'signed',
        width: 32,
      },
      [Fr.fromBuffer(Buffer.from('00000000000000000000000000000000000000000000000000000000ffffffff', 'hex'))],
    );
    expect(decoded).toBe(-1n);

    decoded = decodeFromAbi(
      {
        kind: 'integer',
        sign: 'signed',
        width: 32,
      },
      [Fr.fromBuffer(Buffer.from('000000000000000000000000000000000000000000000000000000007fffffff', 'hex'))],
    );
    expect(decoded).toBe(2n ** 31n - 1n);
  });

  it('decodes an i64', () => {
    let decoded = decodeFromAbi(
      {
        kind: 'integer',
        sign: 'signed',
        width: 64,
      },
      [Fr.fromBuffer(Buffer.from('000000000000000000000000000000000000000000000000ffffffffffffffff', 'hex'))],
    );
    expect(decoded).toBe(-1n);

    decoded = decodeFromAbi(
      {
        kind: 'integer',
        sign: 'signed',
        width: 64,
      },
      [Fr.fromBuffer(Buffer.from('0000000000000000000000000000000000000000000000007fffffffffffffff', 'hex'))],
    );
    expect(decoded).toBe(2n ** 63n - 1n);
  });

  it('decodes a tuple', () => {
    // ABI copied from noir-projects/noir-contracts/target/returning_tuple_contract-ReturningTuple.json
    const decoded = decodeFromAbi(
      {
        kind: 'tuple',
        fields: [
          {
            kind: 'field',
          },
          {
            kind: 'integer',
            sign: 'unsigned',
            width: 128,
          },
          {
            kind: 'boolean',
          },
          {
            kind: 'string',
            length: 3,
          },
          {
            kind: 'struct',
            path: 'aztec::protocol_types::address::aztec_address::AztecAddress',
            fields: [
              {
                name: 'inner',
                type: {
                  kind: 'field',
                },
              },
            ],
          },
          {
            kind: 'struct',
            path: 'std::embedded_curve_ops::EmbeddedCurvePoint',
            fields: [
              {
                name: 'x',
                type: {
                  kind: 'field',
                },
              },
              {
                name: 'y',
                type: {
                  kind: 'field',
                },
              },
            ],
          },
        ],
      },
      [
        Fr.fromBuffer(Buffer.from('0000000000000000000000000000000000000000000000000000000000000001', 'hex')), // field
        Fr.fromBuffer(Buffer.from('0000000000000000000000000000000000000000000000000000000000000002', 'hex')), // u128
        Fr.fromBuffer(Buffer.from('0000000000000000000000000000000000000000000000000000000000000000', 'hex')), // bool
        Fr.fromBuffer(Buffer.from('0000000000000000000000000000000000000000000000000000000000000078', 'hex')), // "x"
        Fr.fromBuffer(Buffer.from('0000000000000000000000000000000000000000000000000000000000000079', 'hex')), // "y"
        Fr.fromBuffer(Buffer.from('000000000000000000000000000000000000000000000000000000000000007a', 'hex')), // "z"
        Fr.fromBuffer(Buffer.from('0000000000000000000000000000000000000000000000000000000000000001', 'hex')), // address
        Fr.fromBuffer(Buffer.from('0000000000000000000000000000000000000000000000000000000000000001', 'hex')), // point.x
        Fr.fromBuffer(Buffer.from('0000000000000000000000000000000000000000000000000000000000000002', 'hex')), // point.y
      ],
    );

    expect(decoded).toEqual([1n, 2n, false, 'xyz', AztecAddress.fromBigIntUnsafe(1n), { x: 1n, y: 2n }]);
  });

  it('decodes Option::Some as the wrapped value', () => {
    const decoded = decodeFromAbi(
      {
        kind: 'struct',
        path: 'std::option::Option',
        fields: [
          { name: '_is_some', type: { kind: 'boolean' } },
          {
            name: '_value',
            type: {
              kind: 'struct',
              path: 'Test::CustomStruct',
              fields: [
                { name: 'w', type: { kind: 'field' } },
                { name: 'x', type: { kind: 'boolean' } },
              ],
            },
          },
        ],
      },
      [new Fr(1n), new Fr(7n), new Fr(1n)],
    );

    expect(decoded).toEqual({ w: 7n, x: true });
  });

  it('decodes Option::None as undefined', () => {
    const decoded = decodeFromAbi(
      {
        kind: 'struct',
        path: 'std::option::Option',
        fields: [
          { name: '_is_some', type: { kind: 'boolean' } },
          {
            name: '_value',
            type: {
              kind: 'struct',
              path: 'Test::CustomStruct',
              fields: [
                { name: 'w', type: { kind: 'field' } },
                { name: 'x', type: { kind: 'boolean' } },
              ],
            },
          },
        ],
      },
      [Fr.ZERO, new Fr(7n), new Fr(1n)],
    );

    expect(decoded).toBeUndefined();
  });

  it('decodes EthAddress struct as EthAddress instance', () => {
    const field = new Fr(0xdeadbeefn);
    const decoded = decodeFromAbi(
      {
        kind: 'struct',
        path: 'aztec::protocol_types::address::EthAddress',
        fields: [{ name: 'inner', type: { kind: 'field' } }],
      },
      [field],
    );

    expect(decoded).toBeInstanceOf(EthAddress);
    expect(decoded).toEqual(EthAddress.fromField(field));
  });

  it('decodes wrapped field struct as Fr', () => {
    const field = new Fr(42n);
    const decoded = decodeFromAbi(
      {
        kind: 'struct',
        path: 'some::custom::WrappedType',
        fields: [{ name: 'inner', type: { kind: 'field' } }],
      },
      [field],
    );

    expect(decoded).toBeInstanceOf(Fr);
    expect(decoded).toEqual(field);
  });

  it('decodes EthAddress inside a larger struct', () => {
    const addressField = new Fr(0x1234n);
    const amountField = new Fr(100n);
    const decoded = decodeFromAbi(
      {
        kind: 'struct',
        path: 'MyContract::MyEvent',
        fields: [
          {
            name: 'recipient',
            type: {
              kind: 'struct',
              path: 'aztec::protocol_types::address::EthAddress',
              fields: [{ name: 'inner', type: { kind: 'field' } }],
            },
          },
          { name: 'amount', type: { kind: 'field' } },
        ],
      },
      [addressField, amountField],
    );

    expect(decoded).toEqual({
      recipient: EthAddress.fromField(addressField),
      amount: 100n,
    });
  });
  describe('ephemeral arrays', () => {
    it('decodes an array written as its length followed by its elements', () => {
      expect(decodeFromAbi(ephemeralArrayOf({ kind: 'field' }), [new Fr(2), new Fr(7), new Fr(8)])).toEqual([7n, 8n]);
    });

    it('decodes an empty array', () => {
      expect(decodeFromAbi(ephemeralArrayOf({ kind: 'field' }), [new Fr(0)])).toEqual([]);
    });

    it('decodes elements that span several fields', () => {
      const type = ephemeralArrayOf({
        kind: 'struct',
        path: 'Test::Pair',
        fields: [
          { name: 'a', type: { kind: 'field' } },
          { name: 'b', type: { kind: 'boolean' } },
        ],
      });

      expect(decodeFromAbi(type, [new Fr(2), new Fr(1), new Fr(1), new Fr(2), new Fr(0)])).toEqual([
        { a: 1n, b: true },
        { a: 2n, b: false },
      ]);
    });

    it('decodes the values that follow an array', () => {
      const type: AbiType = { kind: 'tuple', fields: [ephemeralArrayOf({ kind: 'field' }), { kind: 'boolean' }] };

      expect(decodeFromAbi(type, [new Fr(1), new Fr(7), new Fr(1)])).toEqual([[7n], true]);
    });

    it('decodes an array inside an option', () => {
      const type: AbiType = {
        kind: 'struct',
        path: 'std::option::Option',
        fields: [
          { name: '_is_some', type: { kind: 'boolean' } },
          { name: '_value', type: ephemeralArrayOf({ kind: 'field' }) },
        ],
      };

      expect(decodeFromAbi(type, [new Fr(1), new Fr(1), new Fr(9)])).toEqual([9n]);
      expect(decodeFromAbi(type, [new Fr(0), new Fr(0)])).toBeUndefined();
    });
  });

  describe('decodeFromAbi', () => {
    it('decodes nothing when the function returns nothing', () => {
      expect(decodeFromAbi(undefined, [new Fr(1n)])).toBeUndefined();
    });

    it('decodes multiple return values from the tuple they are expressed as', () => {
      const type: AbiType = { kind: 'tuple', fields: [{ kind: 'boolean' }, { kind: 'field' }] };

      expect(decodeFromAbi(type, [new Fr(1n), new Fr(7n)])).toEqual([true, 7n]);
    });
  });

  describe('decodeEachFromAbi', () => {
    it('decodes one value per type, in order', () => {
      const types: AbiType[] = [{ kind: 'field' }, { kind: 'boolean' }];

      expect(decodeEachFromAbi(types, [new Fr(5n), new Fr(0n)])).toEqual([5n, false]);
    });

    it('decodes a single argument as a one-element list', () => {
      expect(decodeEachFromAbi([{ kind: 'field' }], [new Fr(5n)])).toEqual([5n]);
    });

    it('decodes nothing when there are no arguments', () => {
      expect(decodeEachFromAbi([], [])).toEqual([]);
    });
  });
});
