import { type WitnessMap, abiDecode } from '@aztec-foundation/noir-noirc_abi';

import { times } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { abiTypeSize, countArgumentsSize } from '@aztec-labs/stdlib/abi';
import type { NoirCompiledCircuit } from '@aztec-labs/stdlib/noir';
import { decodeReturnValue } from '@aztec-labs/stdlib/noir/decode-return-value';

import { ClientCircuitArtifacts, SimulatedClientCircuitArtifacts } from '../artifacts/client/bundle.js';
import { ServerCircuitArtifacts, SimulatedServerCircuitArtifacts } from '../artifacts/server.js';

/**
 * Witnesses that a circuit solves besides its parameters and return value.
 *
 * Any positive count serves, since they only have to keep the return value from being at the end of the witness.
 */
const INTERMEDIATE_WITNESSES = 100;

/**
 * Makes a witness that decodes under any ABI.
 *
 * Every type accepts 0 and 1. The ones follow the Thue-Morse sequence, which does not repeat periodically, so that
 * reading the witness from the wrong index would give a different value.
 */
function makeSolvedWitness({ abi }: NoirCompiledCircuit): WitnessMap {
  const size = countArgumentsSize(abi) + abiTypeSize(abi.return_type!.abi_type) + INTERMEDIATE_WITNESSES;
  const countOnes = (i: number) => i.toString(2).replaceAll('0', '').length;
  return new Map(times(size, i => [i, new Fr(countOnes(i) % 2).toString()]));
}

describe('decodeReturnValue', () => {
  describe.each([
    ['client', ClientCircuitArtifacts],
    ['simulated client', SimulatedClientCircuitArtifacts],
    ['server', ServerCircuitArtifacts],
    ['simulated server', SimulatedServerCircuitArtifacts],
  ])('%s circuits', (_, artifacts) => {
    it.each(Object.entries(artifacts))('decodes the return value of %s as a full decode does', (_, artifact) => {
      const witness = makeSolvedWitness(artifact);
      const { return_value: expected } = abiDecode(artifact.abi, witness);

      expect(expected).not.toBeNull();
      expect(decodeReturnValue(artifact.abi, witness)).toEqual(expected);
    });
  });
});
