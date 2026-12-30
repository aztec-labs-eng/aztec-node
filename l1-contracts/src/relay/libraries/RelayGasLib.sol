// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {RelayGasCoefficients} from "@aztec-node/relay/libraries/RelayGasCoefficients.sol";
import {
  EXPOSE_CONTEXT_FLAG,
  MAX_RELAY_MESSAGES,
  MAX_TARGET_ARGS_LENGTH,
  MAX_WITNESS_PATH_LENGTH,
  MIN_WITNESS_PATH_LENGTH,
  REQUIRE_PROVEN_FLAG,
  RESOLVED_ARGS_FLAG,
  WITNESS_HEADER_LENGTH,
  WITNESSES_FLAG
} from "@aztec-node/relay/RelayTypes.sol";
import {
  EthPerFeeAssetE12,
  EthValue,
  FeeAssetValue,
  PriceLib
} from "@aztec/core/libraries/compressed-data/fees/FeeConfig.sol";
import {Math} from "@oz/utils/math/Math.sol";
import {SafeCast} from "@oz/utils/math/SafeCast.sol";

/**
 * @notice The committed parameters of a request that determine the most that the executor can spend around its call
 * @param maxArgsLen - Limit on the encoded arguments of the target call, in bytes
 * @param fixedArgsLength - Length of the arguments that the request commits to, in bytes
 * @param flags - Flags of the request
 * @param messageCount - Number of messages that the request references
 */
struct OverheadParams {
  uint32 maxArgsLen;
  uint32 fixedArgsLength;
  uint8 flags;
  uint8 messageCount;
}

/**
 * @notice What an execution pays per gas, and the limits of its request
 * @param gasPrice - What the transaction pays per gas, in wei
 * @param baseFee - Base fee of its block, in wei
 * @param ethPerFeeAsset - Price of AZTEC in ETH, with the 12 decimals that the rollup uses
 * @param maxAztecPerGas - Cap on the total reimbursement per gas
 * @param maxPriorityAztecPerGas - Cap on the reimbursement of the priority fee per gas
 */
struct GasPrices {
  uint256 gasPrice;
  uint256 baseFee;
  uint256 ethPerFeeAsset;
  uint64 maxAztecPerGas;
  uint64 maxPriorityAztecPerGas;
}

/**
 * @title RelayGasLib
 * @author Aztec Labs
 * @notice Computes the most gas that an execution can take around the target call, and what it charges for its gas
 * @dev It prices a transaction that calls the executor directly, even if the actual one goes through another contract.
 * Each price is the higher one of the gas rules before and after Amsterdam, so that it does not change when it
 * activates. All bytes of calldata cost the same, so nobody has to count the ones that are zero.
 */
library RelayGasLib {
  using SafeCast for uint256;

  /// @dev Cost of a transaction before its calldata and execution
  uint256 private constant BASE_TX_GAS = 21_000;
  uint256 private constant CALLDATA_BYTE_GAS = 16;
  /// @dev Cost per byte in a transaction whose execution is so cheap that it pays the calldata floor
  uint256 private constant CALLDATA_BYTE_FLOOR_GAS = 64;

  /// @dev Calldata of an `execute` call whose four byte strings are empty
  uint256 private constant EXECUTE_BASE_LENGTH = 580;

  error RelayGas__TooManyMessages(uint256 count);
  error RelayGas__UnsupportedFlags(uint256 flags);
  error RelayGas__MessageFlagMismatch(uint256 flags, uint256 messageCount);
  error RelayGas__MaxArgsLenTooHigh(uint256 maxArgsLen);
  error RelayGas__ArgsTooLong(uint256 minLength, uint256 maxArgsLen);
  error RelayGas__TotalGasLimitTooLow(uint256 maxTotalGasLimit, uint256 maxOverheadGas);
  error RelayGas__ZeroFeeAssetPrice();

  /**
   * @notice Returns the longest data that the executor can handle for a request, whatever the relayer adds to it
   * @dev Reverts if no arguments that the relayer can add fit in the limit of the request
   * @param _params - The parameters of the request
   * @return maxTargetArgsLength - Arguments of the target call, in bytes and excluding its selector
   * @return maxCalldataLength - Canonical calldata of the executor, in bytes and including its selector
   */
  function computeSizeBounds(OverheadParams memory _params)
    internal
    pure
    returns (uint256 maxTargetArgsLength, uint256 maxCalldataLength)
  {
    uint256 messageCount = _params.messageCount;
    require(messageCount <= MAX_RELAY_MESSAGES, RelayGas__TooManyMessages(messageCount));
    require(
      _params.flags <= WITNESSES_FLAG | RESOLVED_ARGS_FLAG | EXPOSE_CONTEXT_FLAG | REQUIRE_PROVEN_FLAG,
      RelayGas__UnsupportedFlags(_params.flags)
    );
    bool takesWitnesses = hasFlag(_params.flags, WITNESSES_FLAG);
    bool takesResolvedArgs = hasFlag(_params.flags, RESOLVED_ARGS_FLAG);
    require(takesWitnesses == (messageCount > 0), RelayGas__MessageFlagMismatch(_params.flags, messageCount));
    require(_params.maxArgsLen <= MAX_TARGET_ARGS_LENGTH, RelayGas__MaxArgsLenTooHigh(_params.maxArgsLen));

    // With the shortest paths and no resolved bytes, the target gets these siblings and the words that encode them.
    uint256 minSiblings = MIN_WITNESS_PATH_LENGTH * messageCount;
    uint256 appendedWords = minSiblings;
    if (takesWitnesses) {
      appendedWords += 1 + 6 * messageCount;
    }
    if (takesResolvedArgs) {
      appendedWords += takesWitnesses ? 3 : 1;
    }
    uint256 minTargetArgsLength = _params.fixedArgsLength + 32 * appendedWords;
    require(minTargetArgsLength <= _params.maxArgsLen, RelayGas__ArgsTooLong(minTargetArgsLength, _params.maxArgsLen));

    // The siblings above the shortest paths and the resolved arguments share the words that are left.
    uint256 extraWords = (_params.maxArgsLen - minTargetArgsLength) / 32;
    if (!takesResolvedArgs) {
      extraWords = Math.min(extraWords, (MAX_WITNESS_PATH_LENGTH - MIN_WITNESS_PATH_LENGTH) * messageCount);
    }

    // Only whole words fit, so the division has to round down.
    // forge-lint: disable-next-line(divide-before-multiply)
    maxTargetArgsLength = minTargetArgsLength + 32 * extraWords;
    maxCalldataLength = EXECUTE_BASE_LENGTH + padToWords(_params.fixedArgsLength)
      + padToWords(WITNESS_HEADER_LENGTH * messageCount) + 32 * (minSiblings + extraWords);
    if (hasFlag(_params.flags, REQUIRE_PROVEN_FLAG)) {
      maxCalldataLength += padToWords(WITNESS_HEADER_LENGTH + 32 * MAX_WITNESS_PATH_LENGTH);
    }
  }

  /**
   * @notice Returns the most gas that an execution can take around the target call
   * @dev It only depends on what the request commits to, so an app can compute it before a relayer executes the request
   * @param _params - The parameters of the request
   * @return The maximum overhead, which fits in 32 bits
   */
  function computeMaxOverheadGas(OverheadParams memory _params) internal pure returns (uint256) {
    (uint256 maxTargetArgsLength, uint256 maxCalldataLength) = computeSizeBounds(_params);
    return
      computeTransactionGas(maxCalldataLength, computeMaxExecutorGas(_params, maxTargetArgsLength, maxCalldataLength));
  }

  /**
   * @notice Returns the gas to give to the target, which does not depend on what the relayer adds to the request
   * @dev Reverts if the total does not cover the maximum overhead
   * @param _params - The parameters of the request
   * @param _maxTotalGasLimit - The total gas limit of the request
   * @return The gas for the target call
   */
  function computeTargetGas(OverheadParams memory _params, uint32 _maxTotalGasLimit) internal pure returns (uint256) {
    uint256 maxOverheadGas = computeMaxOverheadGas(_params);
    require(_maxTotalGasLimit >= maxOverheadGas, RelayGas__TotalGasLimitTooLow(_maxTotalGasLimit, maxOverheadGas));
    return _maxTotalGasLimit - maxOverheadGas;
  }

  /**
   * @notice Returns the gas used by a section of code, given the gas left before and after it
   * @dev Under the rules of Amsterdam, a refill of state gas can leave more gas after a section than before it. Such a
   * section counts as zero, so meter each one on its own and add up the results.
   * @param _gasBefore - The gas left before the section
   * @param _gasAfter - The gas left after the section
   * @return The gas used
   */
  function computeSectionGas(uint256 _gasBefore, uint256 _gasAfter) internal pure returns (uint256) {
    return _gasBefore > _gasAfter ? _gasBefore - _gasAfter : 0;
  }

  /**
   * @notice Returns the gas that an execution charges
   * @param _maxTotalGasLimit - The total gas limit of the request
   * @param _calldataLength - The length of the canonical `execute` calldata
   * @param _measuredGas - The gas of the metered sections, which include the target call
   * @return The gas to reimburse
   */
  function computeReimbursableGas(uint32 _maxTotalGasLimit, uint256 _calldataLength, uint256 _measuredGas)
    internal
    pure
    returns (uint32)
  {
    uint256 gasUsed = computeTransactionGas(_calldataLength, _measuredGas + RelayGasCoefficients.UNMEASURED_GAS);
    return Math.min(_maxTotalGasLimit, gasUsed).toUint32();
  }

  /**
   * @notice Converts the gas that an execution charges to AZTEC, rounding up and applying both price caps
   * @param _reimbursableGas - The gas to reimburse
   * @param _prices - What the transaction pays per gas, and the caps of the request
   * @return The payment, which never exceeds the gas times the cap on the total price
   */
  function computeGasPayment(uint32 _reimbursableGas, GasPrices memory _prices) internal pure returns (uint96) {
    require(_prices.ethPerFeeAsset != 0, RelayGas__ZeroFeeAssetPrice());
    uint256 gasUsed = _reimbursableGas;
    uint256 total = toFeeAsset(gasUsed * _prices.gasPrice, _prices.ethPerFeeAsset);
    uint256 withPriorityCap =
      toFeeAsset(gasUsed * _prices.baseFee, _prices.ethPerFeeAsset) + gasUsed * _prices.maxPriorityAztecPerGas;
    uint256 withTotalCap = gasUsed * _prices.maxAztecPerGas;
    return Math.min(Math.min(total, withPriorityCap), withTotalCap).toUint96();
  }

  function padToWords(uint256 _length) internal pure returns (uint256) {
    return Math.ceilDiv(_length, 32) * 32;
  }

  function hasFlag(uint256 _flags, uint256 _flag) internal pure returns (bool) {
    return _flags & _flag != 0;
  }

  /**
   * @notice Returns the most gas that the executor can use itself, without the target or the costs of a transaction
   * @param _params - The parameters of the request
   * @param _maxTargetArgsLength - The first result of `computeSizeBounds`
   * @param _maxCalldataLength - The second one
   */
  function computeMaxExecutorGas(
    OverheadParams memory _params,
    uint256 _maxTargetArgsLength,
    uint256 _maxCalldataLength
  ) internal pure returns (uint256 executorGas) {
    uint256 calldataWords = Math.ceilDiv(_maxCalldataLength, 32);
    uint256 targetArgsWords = Math.ceilDiv(_maxTargetArgsLength, 32);
    executorGas = RelayGasCoefficients.UNMEASURED_GAS + RelayGasCoefficients.METERED_BASE_GAS
      + RelayGasCoefficients.PER_MESSAGE_GAS * _params.messageCount + RelayGasCoefficients.PER_CALLDATA_WORD_GAS
      * calldataWords + RelayGasCoefficients.PER_TARGET_ARGS_WORD_GAS * targetArgsWords
      + computeMemoryGas(RelayGasCoefficients.BASE_MEMORY_WORDS + calldataWords + targetArgsWords);
    if (hasFlag(_params.flags, EXPOSE_CONTEXT_FLAG)) {
      executorGas += RelayGasCoefficients.EXPOSE_CONTEXT_GAS;
    }
    if (hasFlag(_params.flags, REQUIRE_PROVEN_FLAG)) {
      executorGas += RelayGasCoefficients.REQUEST_PROOF_GAS;
    }
  }

  function computeTransactionGas(uint256 _calldataLength, uint256 _executionGas) private pure returns (uint256) {
    return BASE_TX_GAS
      + Math.max(CALLDATA_BYTE_GAS * _calldataLength + _executionGas, CALLDATA_BYTE_FLOOR_GAS * _calldataLength);
  }

  function computeMemoryGas(uint256 _words) private pure returns (uint256) {
    return 3 * _words + _words * _words / 512;
  }

  function toFeeAsset(uint256 _ethValue, uint256 _ethPerFeeAsset) private pure returns (uint256) {
    return FeeAssetValue.unwrap(PriceLib.toFeeAsset(EthValue.wrap(_ethValue), EthPerFeeAssetE12.wrap(_ethPerFeeAsset)));
  }
}
