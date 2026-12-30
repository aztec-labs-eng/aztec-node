import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';

import type { FactScope, FactWithOriginState, RetractableFactOrigin } from '../../storage/fact_store/index.js';
import type { EphemeralArrays } from '../execution_state/ephemeral_arrays.js';
import { EphemeralArray } from './ephemeral_array.js';
import type { Fact } from './fact.js';
import { Option } from './option.js';

/**
 * A fact collection.
 */
export type FactCollection = {
  contractAddress: AztecAddress;
  scope: FactScope;
  factCollectionTypeId: Fr;
  factCollectionId: Fr;
  facts: EphemeralArray<Fact>;
};

/**
 * Builds the Noir-facing `FactCollection` from stored facts.
 */
export function toNoirFactCollection(
  ephemeralArrays: EphemeralArrays,
  contractAddress: AztecAddress,
  scope: FactScope,
  factCollectionTypeId: Fr,
  factCollectionId: Fr,
  facts: FactWithOriginState[],
): FactCollection {
  return {
    contractAddress,
    scope,
    factCollectionTypeId,
    factCollectionId,
    facts: EphemeralArray.fromValues(
      ephemeralArrays,
      facts.map(
        (fact: FactWithOriginState): Fact => ({
          factTypeId: fact.factTypeId,
          payload: EphemeralArray.fromValues(ephemeralArrays, fact.payload),
          originBlock: fact.originBlock ? Option.some(fact.originBlock) : Option.none<RetractableFactOrigin>(),
        }),
      ),
    ),
  };
}
