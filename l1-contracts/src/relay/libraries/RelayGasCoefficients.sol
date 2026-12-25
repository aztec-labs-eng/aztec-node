// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/**
 * @title RelayGasCoefficients
 * @author Aztec Labs
 * @notice Gas costs of the initial executor, which depend on its bytecode
 * @dev Each cost is the higher one of the gas rules before and after Amsterdam. The tests of RelayExecutorCalibration
 * measure them on the compiled bytecode, and have to run again after any change to it. The TypeScript and Noir
 * libraries
 * have the same values.
 */
library RelayGasCoefficients {
  /// @notice Work outside of the sections that the executor meters, such as writing the receipt and emitting the event
  /// @dev It is added to every charge, so it has to be the cost of an ordinary execution, with no margin
  uint256 internal constant UNMEASURED_GAS = 115_100;

  /// @notice Metered work that does not depend on the request, such as reading the price and accessing the target
  uint256 internal constant METERED_BASE_GAS = 49_000;

  /// @notice Exposing the request to the target
  uint256 internal constant EXPOSE_CONTEXT_GAS = 1800;

  /// @notice Validating and expanding a witness, besides what each of its words costs
  uint256 internal constant PER_MESSAGE_GAS = 3700;

  /// @notice Validating, copying and hashing a word of the executor's calldata
  uint256 internal constant PER_CALLDATA_WORD_GAS = 16;

  /// @notice Assembling a word of the target's arguments
  uint256 internal constant PER_TARGET_ARGS_WORD_GAS = 8;

  /// @notice Verifying the request's own message, with a path of the maximum length and besides what each of its words
  /// costs
  uint256 internal constant REQUEST_PROOF_GAS = 51_000;

  /// @notice Peak memory in words, besides a copy of the executor's calldata and one of the target's arguments
  uint256 internal constant BASE_MEMORY_WORDS = 96;

  /// @notice Bound on the gas between the check of the gas left and the start of the target, besides what the target
  /// gets
  /// @dev Most of it is for a target that delegates to the code of another account, which can be cold
  uint256 internal constant CALL_GAS = 5000;

  /// @notice Bound on the gas from the end of the target call to the end of the execution
  /// @dev Writing the receipt takes most of it, and costs several times more after Amsterdam
  uint256 internal constant FINISH_GAS = 150_000;
}
