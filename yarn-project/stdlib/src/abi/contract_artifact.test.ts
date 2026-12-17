/* eslint-disable camelcase */
import { Fr } from '@aztec-labs/foundation/curves/bn254';

import { AZTEC_UTILITY_ATTRIBUTE, type NoirCompiledContract } from '../noir/index.js';
import { getBenchmarkContractArtifact, getTestContractArtifact } from '../tests/fixtures.js';
import { ephemeralArrayOf } from '../tests/mocks.js';
import type { AbiNamedValue, AbiType, AbiValue } from './abi.js';
import {
  contractArtifactFromBuffer,
  contractArtifactToBuffer,
  getGlobalsByTag,
  loadContractArtifact,
} from './contract_artifact.js';

const storageLayoutValue = {
  kind: 'struct',
  fields: [
    { name: 'contract_name', value: { kind: 'string', value: 'TestContract' } },
    {
      name: 'fields',
      value: {
        kind: 'struct',
        fields: [
          {
            name: 'balance',
            value: {
              kind: 'struct',
              fields: [{ name: 'slot', value: { kind: 'integer', sign: false, value: '01' } }],
            },
          },
        ],
      },
    },
  ],
} satisfies AbiValue;

describe('contract_artifact', () => {
  it('serializes and deserializes an instance', () => {
    const artifact = getBenchmarkContractArtifact();
    const serialized = contractArtifactToBuffer(artifact);
    const deserialized = contractArtifactFromBuffer(serialized);
    expect(deserialized).toEqual(artifact);
  });

  it('loads named global values emitted by Noir', () => {
    const artifact = loadContractArtifact(
      contractWithGlobals({ storage: [{ name: 'STORAGE_LAYOUT_TestContract', value: storageLayoutValue }] }),
    );

    expect(artifact.outputs.globals.storage[0]).toEqual({
      name: 'STORAGE_LAYOUT_TestContract',
      value: storageLayoutValue,
    });
    expect(artifact.storageLayout).toEqual({ balance: { slot: new Fr(1) } });
  });

  it('loads the constants exported by the Test contract', () => {
    const artifact = getTestContractArtifact();
    const constants = getGlobalsByTag(artifact, 'constants');
    expect(constants.EXPORTED_FIELD_CONSTANT).toEqual({
      kind: 'integer',
      sign: false,
      value: '00000000000000000000000000000000000000000000000000000000000004d2',
    });
    expect(constants.EXPORTED_STRING_CONSTANT).toEqual({ kind: 'string', value: 'exported' });

    const limits = getGlobalsByTag(artifact, 'limits');
    expect(limits.EXPORTED_LIMIT_CONSTANT).toEqual({
      kind: 'integer',
      sign: false,
      value: '0000000000000000000000000000000000000000000000000000000000000064',
    });
    expect(constants.EXPORTED_LIMIT_CONSTANT).toBeUndefined();
    expect(limits.EXPORTED_FIELD_CONSTANT).toBeUndefined();

    // EXPORTED_SHARED_CONSTANT stacks #[abi(constants)] and #[abi(limits)], exporting it under both tags.
    expect(constants.EXPORTED_SHARED_CONSTANT).toEqual({
      kind: 'integer',
      sign: false,
      value: '0000000000000000000000000000000000000000000000000000000000000007',
    });
    expect(limits.EXPORTED_SHARED_CONSTANT).toEqual(constants.EXPORTED_SHARED_CONSTANT);
  });

  describe('utility function signatures', () => {
    // How a utility function's compiled ABI describes an ephemeral array: without the type of its elements.
    const compiledArray: AbiType = {
      kind: 'struct',
      path: 'aztec::unconstrained_array::UnconstrainedArray',
      fields: [{ name: 'slot', type: { kind: 'field' } }],
    };
    const u32: AbiType = { kind: 'integer', sign: 'unsigned', width: 32 };
    const page = (items: AbiType, points: AbiType): AbiType => ({
      kind: 'struct',
      path: 'TestContract::Page',
      fields: [
        { name: 'items', type: items },
        { name: 'total', type: u32 },
        { name: 'points', type: points },
      ],
    });

    it('describes each ephemeral array as the contract does, in the order they appear in the signature', () => {
      const items = ephemeralArrayOf({ kind: 'field' });
      const points = ephemeralArrayOf({ kind: 'boolean' });
      const returned = ephemeralArrayOf(u32);
      const artifact = loadContractArtifact(
        contractWithUtilityFunction(
          page(compiledArray, compiledArray),
          { kind: 'tuple', fields: [compiledArray, { kind: 'field' }] },
          { ephemeralArrays: [items, points, returned] },
        ),
      );

      const [foo] = artifact.functions;
      expect(foo.parameters).toEqual([{ name: 'values', type: page(items, points), visibility: 'private' }]);
      expect(foo.returnType).toEqual({ kind: 'tuple', fields: [returned, { kind: 'field' }] });
    });

    it('fails if the contract describes fewer ephemeral arrays than the signature holds', () => {
      expect(() =>
        loadContractArtifact(
          contractWithUtilityFunction(page(compiledArray, compiledArray), compiledArray, {
            ephemeralArrays: [ephemeralArrayOf({ kind: 'field' })],
          }),
        ),
      ).toThrow('Utility function foo has 3 ephemeral arrays in its signature, but its contract describes 1');
    });

    it('fails if the contract describes more ephemeral arrays than the signature holds', () => {
      expect(() =>
        loadContractArtifact(
          contractWithUtilityFunction({ kind: 'field' }, compiledArray, {
            ephemeralArrays: [ephemeralArrayOf({ kind: 'field' }), ephemeralArrayOf({ kind: 'field' })],
          }),
        ),
      ).toThrow('Utility function foo has 1 ephemeral arrays in its signature, but its contract describes 2');
    });

    it('fails if the contract describes no ephemeral arrays for a signature that holds one', () => {
      expect(() => loadContractArtifact(contractWithUtilityFunction(compiledArray, { kind: 'field' }))).toThrow(
        'Utility function foo has 1 ephemeral arrays in its signature, but its contract describes 0',
      );
    });
  });

  describe('getGlobalsByTag', () => {
    const fieldValue = { kind: 'integer', sign: false, value: '04d2' } satisfies AbiValue;
    const stringValue = { kind: 'string', value: 'exported' } satisfies AbiValue;

    it('returns an empty record for an unknown tag', () => {
      const artifact = loadContractArtifact(contractWithGlobals({}));
      expect(getGlobalsByTag(artifact, 'constants')).toEqual({});
    });

    it('handles global names that collide with Object prototype properties', () => {
      const artifact = loadContractArtifact(
        contractWithGlobals({ constants: [{ name: 'toString', value: fieldValue }] }),
      );
      expect(getGlobalsByTag(artifact, 'constants')).toEqual({ toString: fieldValue });
    });

    it('throws on duplicate names under the same tag', () => {
      // Reachable from valid Noir: repeating the same #[abi(tag)] attribute on one global emits the
      // entry once per attribute, without deduplication.
      const artifact = loadContractArtifact(
        contractWithGlobals({
          constants: [
            { name: 'MY_FIELD', value: fieldValue },
            { name: 'MY_FIELD', value: stringValue },
          ],
        }),
      );
      expect(() => getGlobalsByTag(artifact, 'constants')).toThrow(/Duplicate global 'MY_FIELD'/);
    });
  });
});

function contractWithGlobals(globals: Record<string, AbiNamedValue[]>): NoirCompiledContract {
  return {
    name: 'TestContract',
    aztec_version: '1.0.0',
    transpiled: true,
    functions: [],
    outputs: { structs: {}, globals },
    file_map: {},
  };
}

/**
 * Returns a contract with a utility function `foo(values)`, compiled with the given parameter and return types, that
 * exports the given descriptions of its ephemeral arrays.
 */
function contractWithUtilityFunction(
  parameterType: AbiType,
  returnType: AbiType,
  exported?: { ephemeralArrays: AbiType[] },
): NoirCompiledContract {
  const exportedSignature: AbiType = {
    kind: 'struct',
    path: 'TestContract::foo_abi',
    fields: exported ? [{ name: 'ephemeral_arrays', type: { kind: 'tuple', fields: exported.ephemeralArrays } }] : [],
  };
  return {
    name: 'TestContract',
    aztec_version: '1.0.0',
    transpiled: true,
    functions: [
      {
        name: 'foo',
        is_unconstrained: true,
        custom_attributes: [AZTEC_UTILITY_ATTRIBUTE],
        abi: {
          abi_version: 1,
          parameters: [{ name: 'values', type: parameterType, visibility: 'private' }],
          return_type: { abi_type: returnType, visibility: 'public' },
          error_types: {},
        },
        bytecode: '',
        debug_symbols: '',
      },
    ],
    outputs: { structs: { functions: [exportedSignature] }, globals: {} },
    file_map: {},
  };
}
