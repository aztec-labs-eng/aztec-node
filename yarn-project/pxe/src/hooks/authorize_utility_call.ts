import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { FunctionSelector } from '@aztec-labs/stdlib/abi';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';

import type { AuthorizationResponse } from './authorization_response.js';

/** Information about a cross-contract utility call that requires authorization. */
export type UtilityCallAuthorizationRequest = {
  /** The contract requesting the cross-contract call. */
  caller: AztecAddress;
  /** The contract class ID of the calling contract. */
  callerClassId: Fr;
  /** The target contract being called. */
  target: AztecAddress;
  /** The contract class ID of the target contract. */
  targetClassId: Fr;
  /** The function selector being invoked on the target. */
  functionSelector: FunctionSelector;
  /** The name of the function being called, from the contract artifact. */
  functionName: string;
  /**
   * The serialized arguments passed to the function, with each ephemeral array replaced by its contents, its length
   * followed by its elements, as the target function's parameter types describe them for decoding.
   */
  args: Fr[];
  /** The execution context from which the call originates. */
  callerContext: 'private' | 'private view' | 'utility';
};

/** @deprecated Use {@link AuthorizationResponse}. */
export type UtilityCallAuthorizationResponse = AuthorizationResponse;

/**
 * Hook called when a utility function attempts a cross-contract call.
 * Returns a response indicating whether the call is authorized and an optional denial reason.
 */
export type AuthorizeUtilityCall = (request: UtilityCallAuthorizationRequest) => Promise<AuthorizationResponse>;
