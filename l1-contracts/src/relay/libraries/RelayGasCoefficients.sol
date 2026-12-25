// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/**
 * @title RelayGasCoefficients
 * @author Aztec Labs
 * @notice Gas costs of the initial executor, which depend on its bytecode
 * @dev For each cost, take the higher one of the gas rules before and after Amsterdam.
 * PROVISIONAL: these are estimates, and not measurements. They have to be replaced with measurements of the
 * deployed bytecode before anyone pays for a request with them. The TypeScript and Noir libraries have the same values.
 */
library RelayGasCoefficients {
  /// @notice Work outside of the sections that the executor meters, such as writing the receipt and emitting the event
  /// @dev It is added to every charge, so it has to be the cost of an ordinary execution, with no margin
  uint256 internal constant UNMEASURED_GAS = 120_000;

  /// @notice Metered work that does not depend on the request, such as reading the price and accessing the target
  uint256 internal constant METERED_BASE_GAS = 60_000;

  /// @notice Exposing the request to the target
  uint256 internal constant EXPOSE_CONTEXT_GAS = 2000;

  /// @notice Validating and expanding a witness, besides what each of its words costs
  uint256 internal constant PER_MESSAGE_GAS = 2000;

  /// @notice Validating, copying and hashing a word of the executor's calldata
  uint256 internal constant PER_CALLDATA_WORD_GAS = 30;

  /// @notice Assembling a word of the target's arguments
  uint256 internal constant PER_TARGET_ARGS_WORD_GAS = 10;

  /// @notice Verifying the request's own message, with a path of the maximum length and besides what each of its words
  /// costs
  uint256 internal constant REQUEST_PROOF_GAS = 30_000;

  /// @notice Peak memory in words, besides a copy of the executor's calldata and one of the target's arguments
  uint256 internal constant BASE_MEMORY_WORDS = 64;
}
