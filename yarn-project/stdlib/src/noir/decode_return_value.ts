import { type Abi, type WitnessMap, abiDecode } from '@aztec-foundation/noir-noirc_abi';

import { abiTypeSize, countArgumentsSize } from '../abi/encoder.js';

/**
 * Decodes the value that a circuit returned.
 *
 * The value is represented as `abiDecode` does, and is null if the circuit returns nothing.
 */
export function decodeReturnValue<ReturnType>(abi: Abi, solvedWitness: WitnessMap): ReturnType {
  const parametersSize = countArgumentsSize(abi);
  const returnSize = abi.return_type ? abiTypeSize(abi.return_type.abi_type) : 0;

  // Passing a witness to wasm costs per entry, and the return value is a small part of it. Return values always appear
  // in the witness after the parameters, so under an ABI without parameters they start at index 0.
  const returnWitness: WitnessMap = new Map();
  for (let i = 0; i < returnSize; i++) {
    const returnedField = solvedWitness.get(parametersSize + i);
    if (returnedField === undefined) {
      throw new Error(`Missing return value for index ${parametersSize + i}`);
    }
    returnWitness.set(i, returnedField);
  }
  return abiDecode({ ...abi, parameters: [] }, returnWitness).return_value;
}
