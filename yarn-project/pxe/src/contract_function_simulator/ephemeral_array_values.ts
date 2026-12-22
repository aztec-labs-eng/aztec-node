import { times } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { FieldReader } from '@aztec-labs/foundation/serialize';
import {
  type AbiType,
  type FunctionAbi,
  abiTypeSize,
  getEphemeralArrayElementType,
  getFunctionReturnType,
} from '@aztec-labs/stdlib/abi';

import type { EphemeralArrayService } from './ephemeral_array_service.js';

/** Returns the types of `fn`'s arguments, as `types` for the functions in this module. */
export function getParameterTypes(fn: Pick<FunctionAbi, 'parameters'>): AbiType[] {
  return fn.parameters.map(param => param.type);
}

/** Returns the type of `fn`'s return value, if it has one, as `types` for the functions in this module. */
export function getReturnTypes(fn: Pick<FunctionAbi, 'returnType' | 'returnTypes'>): AbiType[] {
  const returnType = getFunctionReturnType(fn);
  return returnType ? [returnType] : [];
}

/**
 * Copies the ephemeral arrays in values of the given types, such as a utility function's arguments or its return value,
 * from one frame's store to another's. An array at slot zero is not copied: the copy keeps slot zero.
 *
 * Returns the values with each array's slot replaced by the slot of its copy in `to`.
 */
export function copyEphemeralArrays(
  types: AbiType[],
  fields: Fr[],
  from: EphemeralArrayService,
  to: EphemeralArrayService,
): Fr[] {
  return replaceEphemeralArrays(types, fields, reader => {
    const slot = reader.readField();
    // Zeroed values, such as the one inside an absent option, hold slot zero: copying it would hand the other frame
    // whatever array this one keeps there.
    if (slot.isZero()) {
      return [slot];
    }
    const elements = from.readArrayAt(slot).map(element => [...element]);
    return [to.newArray(elements)];
  });
}

/**
 * Extracts the contents of the ephemeral arrays in values of the given types from a frame's store, as values returned
 * to TypeScript hold them. An array's contents are its length followed by its elements, and an array at slot zero gets
 * the contents of an empty array.
 *
 * Returns the values with each array's slot replaced by its contents.
 */
export function extractEphemeralArrayContents(types: AbiType[], fields: Fr[], from: EphemeralArrayService): Fr[] {
  return replaceEphemeralArrays(types, fields, (reader, elementType) => {
    const slot = reader.readField();
    // Zeroed values, such as the one inside an absent option, hold slot zero: extracting its contents would hand
    // TypeScript whatever array this frame keeps there.
    if (slot.isZero()) {
      return [Fr.ZERO];
    }
    const elements = from.readArrayAt(slot);
    const elementSize = abiTypeSize(elementType);
    const mismatched = elements.find(element => element.length !== elementSize);
    if (mismatched !== undefined) {
      throw new Error(
        `Ephemeral array at slot ${slot} holds an element of size ${mismatched.length}, ` +
          `but its element type has size ${elementSize}`,
      );
    }
    return [new Fr(elements.length), ...elements.flat()];
  });
}

/**
 * Stores the contents of the ephemeral arrays in values of the given types, as arguments passed from TypeScript hold
 * them, in a frame's store. An array's contents are its length followed by its elements.
 *
 * Returns the values with each array's contents replaced by the slot it is stored at in `to`.
 */
export function storeEphemeralArrayContents(types: AbiType[], fields: Fr[], to: EphemeralArrayService): Fr[] {
  return replaceEphemeralArrays(types, fields, (reader, elementType) => {
    const length = reader.readU32();
    const elementSize = abiTypeSize(elementType);
    const elements = times(length, () => reader.readFieldArray(elementSize));
    return [to.newArray(elements)];
  });
}

/**
 * Returns the fields of values of the given types with each ephemeral array in them replaced by what `replace` returns
 * for it, and every other field unchanged. `replace` reads the array from `reader`.
 */
function replaceEphemeralArrays(
  types: AbiType[],
  fields: Fr[],
  replace: (reader: FieldReader, elementType: AbiType) => Fr[],
): Fr[] {
  if (!types.some(containsEphemeralArray)) {
    return fields;
  }

  const reader = new FieldReader(fields);
  const replaced: Fr[] = [];
  const visit = (type: AbiType) => {
    const elementType = getEphemeralArrayElementType(type);
    if (elementType) {
      replaced.push(...replace(reader, elementType));
    } else if (!containsEphemeralArray(type)) {
      replaced.push(...reader.readFieldArray(abiTypeSize(type)));
    } else if (type.kind === 'array') {
      for (let i = 0; i < type.length; i++) {
        visit(type.type);
      }
    } else if (type.kind === 'struct') {
      type.fields.forEach(field => visit(field.type));
    } else if (type.kind === 'tuple') {
      type.fields.forEach(visit);
    } else {
      throw new Error(`Type of kind '${type.kind}' cannot hold an ephemeral array`);
    }
  };
  types.forEach(visit);

  if (!reader.isFinished()) {
    throw new Error(`${reader.remainingFields()} fields left over after reading values of the given types`);
  }
  return replaced;
}

/** Whether `type` is or holds an ephemeral array, at any depth. */
export function containsEphemeralArray(type: AbiType): boolean {
  if (getEphemeralArrayElementType(type)) {
    return true;
  }
  switch (type.kind) {
    case 'array':
      return containsEphemeralArray(type.type);
    case 'struct':
      return type.fields.some(field => containsEphemeralArray(field.type));
    case 'tuple':
      return type.fields.some(containsEphemeralArray);
    case 'field':
    case 'boolean':
    case 'integer':
    case 'string':
      return false;
    default: {
      const exhaustiveCheck: never = type;
      throw new Error(`Unhandled abi type: ${exhaustiveCheck}`);
    }
  }
}
