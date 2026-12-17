import {
  type AbiType,
  type ContractArtifact,
  type FunctionArtifact,
  emptyContractArtifact,
  emptyFunctionArtifact,
} from '@aztec-labs/stdlib/abi';
import { Buffer } from 'buffer';

import { abiChecker } from './checker.js';

const INTEGER: AbiType = { kind: 'integer', sign: 'unsigned', width: 5 };

/** Builds a constructor that takes a single parameter of the given type. */
function makeConstructor(type: AbiType): FunctionArtifact {
  return {
    ...emptyFunctionArtifact(),
    name: 'constructor',
    bytecode: Buffer.from('0af'),
    parameters: [{ name: 'param', type, visibility: 'private' }],
    isInitializer: true,
  };
}

function makeArtifact(functions: FunctionArtifact[]): ContractArtifact {
  return { ...emptyContractArtifact(), name: 'TEST_ABI', functions };
}

describe('abiChecker', () => {
  it('should throw an error if it has no functions', () => {
    // @ts-expect-error the artifact is missing its functions
    expect(() => abiChecker({ name: 'TEST_ABI' })).toThrow('artifact has no functions');
    expect(() => abiChecker(makeArtifact([]))).toThrow('artifact has no functions');
  });

  it('should error if ABI has no names', () => {
    const { name: _name, ...unnamedFunction } = makeConstructor(INTEGER);
    // @ts-expect-error the function is missing its name
    const abi = makeArtifact([unnamedFunction]);
    expect(() => abiChecker(abi)).toThrow('ABI function has no name');
  });

  it('should error if ABI function has unrecognized type', () => {
    // @ts-expect-error there is no such type kind
    const abi = makeArtifact([makeConstructor({ kind: 'test' })]);
    expect(() => abiChecker(abi)).toThrow('ABI function parameter has an unrecognized type');
  });

  it('should error if integer is incorrectly formed', () => {
    // @ts-expect-error the integer has no width and its sign is a number
    const abi = makeArtifact([makeConstructor({ kind: 'integer', sign: 5 })]);
    expect(() => abiChecker(abi)).toThrow('Unrecognized attribute on type integer');
  });

  it('should error if string is incorrectly formed', () => {
    // @ts-expect-error the string has no length and has unknown attributes
    const abi = makeArtifact([makeConstructor({ kind: 'string', sign: 5, additionalParam: true })]);
    expect(() => abiChecker(abi)).toThrow('Unrecognized attribute on type string');
  });

  it('should error if struct is incorrectly formed', () => {
    // @ts-expect-error the struct has no path or fields
    const abi = makeArtifact([makeConstructor({ kind: 'struct' })]);
    expect(() => abiChecker(abi)).toThrow('Unrecognized attribute on type struct');
  });

  it('should error if array is incorrectly formed', () => {
    // @ts-expect-error the array length is a string
    const innerArray: AbiType = { kind: 'array', length: '5', type: INTEGER };
    const abi = makeArtifact([makeConstructor({ kind: 'array', length: 5, type: innerArray })]);
    expect(() => abiChecker(abi)).toThrow('ABI function parameter has an incorrectly formed array');
  });

  it('valid matrix should pass checker', () => {
    const innerArray: AbiType = { kind: 'array', length: 5, type: INTEGER };
    const abi = makeArtifact([makeConstructor({ kind: 'array', length: 5, type: innerArray })]);
    expect(abiChecker(abi)).toBe(true);
  });

  it('valid struct should pass checker', () => {
    const struct: AbiType = { kind: 'struct', path: 'mystruct', fields: [{ name: 'name', type: INTEGER }] };
    const abi = makeArtifact([makeConstructor(struct)]);
    expect(abiChecker(abi)).toBe(true);
  });
});
