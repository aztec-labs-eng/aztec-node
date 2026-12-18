import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { type ABIParameter, type AbiType, type StructType, getEphemeralArrayElementType } from '@aztec-labs/stdlib/abi';
import { Buffer } from 'buffer';

/**
 * Parses a hex string into an ABI struct type.
 * @param str - The encoded hex string.
 * @param abiType - The ABI Struct type.
 * @returns An object in the ABI struct type's format.
 */
export function parseStructString(str: string, abiType: StructType) {
  // Assign string bytes to struct fields.
  const buf = Buffer.from(str.replace(/^0x/i, ''), 'hex');
  const struct: any = {};
  let byteIndex = 0;
  let argIndex = 0;
  while (byteIndex < buf.length) {
    const { name } = abiType.fields[argIndex];
    struct[name] = Fr.fromBuffer(buf.subarray(byteIndex, byteIndex + 32));
    byteIndex += 32;
    argIndex += 1;
  }

  return struct;
}

/**
 * Parses an argument as a JSON array.
 * @param arg - The CLI argument, or a value inside one, which JSON has already parsed.
 * @param name - The name of the parameter, for errors.
 * @returns The array's elements.
 */
function parseArrayArg(arg: any, name: string): any[] {
  let arr;
  try {
    arr = typeof arg === 'string' ? JSON.parse(arg) : arg;
  } catch {
    throw new Error(`Unable to parse arg ${arg} as array for ${name} parameter`);
  }
  if (!Array.isArray(arr)) {
    const shown = typeof arg === 'string' ? arg : JSON.stringify(arg);
    throw Error(`Invalid argument ${shown} passed for array parameter ${name}.`);
  }
  return arr;
}

/**
 * Helper function to encode CLI string args to an appropriate JS type.
 * @param arg - The CLI argument, or a value inside one, which JSON has already parsed.
 * @param abiType - The type as described by the contract's ABI.
 * @returns The encoded argument.
 */
function encodeArg(arg: any, abiType: AbiType, name: string): any {
  const { kind } = abiType;
  if (kind === 'field' || kind === 'integer') {
    let res: bigint;
    try {
      res = BigInt(arg);
    } catch {
      throw new Error(
        `Invalid value passed for ${name}. Could not parse ${arg} as a${kind === 'integer' ? 'n' : ''} ${kind}.`,
      );
    }
    return res;
  } else if (kind === 'boolean') {
    if (arg === 'true' || arg === true) {
      return true;
    }
    if (arg === 'false' || arg === false) {
      return false;
    } else {
      throw Error(`Invalid boolean value passed for ${name}: ${arg}.`);
    }
  } else if (kind === 'string') {
    return arg;
  } else if (kind === 'array') {
    const arr = parseArrayArg(arg, name);
    const res = [];
    if (arr.length !== abiType.length) {
      throw Error(`Invalid array length passed for ${name}. Expected ${abiType.length}, received ${arr.length}.`);
    }
    for (let i = 0; i < abiType.length; i += 1) {
      res.push(encodeArg(arr[i], abiType.type, name));
    }
    return res;
  } else if (kind === 'struct') {
    const ephemeralArrayElementType = getEphemeralArrayElementType(abiType);
    if (ephemeralArrayElementType) {
      return parseArrayArg(arg, name).map(element => encodeArg(element, ephemeralArrayElementType, name));
    }
    // check if input is encoded long string
    if (typeof arg === 'string' && arg.startsWith('0x')) {
      return parseStructString(arg, abiType);
    }
    let obj;
    try {
      obj = typeof arg === 'string' ? JSON.parse(arg) : arg;
    } catch {
      throw new Error(`Unable to parse arg ${arg} as struct`);
    }
    if (Array.isArray(obj)) {
      throw Error(`Array passed for arg ${name}. Expected a struct.`);
    }
    const res: any = {};
    for (const field of abiType.fields) {
      // Remove field name from list as it's present
      const arg = obj[field.name];
      if (arg === undefined) {
        throw Error(`Expected field ${field.name} not found in struct ${name}.`);
      }
      res[field.name] = encodeArg(obj[field.name], field.type, field.name);
    }
    return res;
  }
}

/**
 * Tries to encode function args to their equivalent TS type.
 * @param args - An array of function's / constructor's args.
 * @returns The encoded array.
 */
export function encodeArgs(args: any[], params: ABIParameter[]) {
  if (args.length !== params.length) {
    throw new Error(
      `Invalid args provided.\nExpected args: [${params
        .map(param => param.name + ': ' + param.type.kind)
        .join(', ')}]\nReceived args: ${args.join(', ')}`,
    );
  }
  return args.map((arg: any, index) => {
    const { type, name } = params[index];
    return encodeArg(arg, type, name);
  });
}
