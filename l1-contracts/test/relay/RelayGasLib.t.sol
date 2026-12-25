// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {RelayGasHarness} from "@aztec-node/mock/RelayGasHarness.sol";
import {IRelayExecutor, RelayCall} from "@aztec-node/relay/interfaces/IRelayExecutor.sol";
import {RelayGasCoefficients} from "@aztec-node/relay/libraries/RelayGasCoefficients.sol";
import {GasPrices, OverheadParams, RelayGasLib} from "@aztec-node/relay/libraries/RelayGasLib.sol";
import {OutboxWitness} from "@aztec-node/relay/RelayTypes.sol";
import {Math} from "@oz/utils/math/Math.sol";
import {RelayFixtures} from "./RelayFixtures.sol";

contract RelayGasLibTest is RelayFixtures {
  struct RelayInputs {
    OutboxWitness[] witnesses;
    bytes relayerResolvedArgs;
  }

  uint256 private constant MIN_PATH_LENGTH = 5;
  uint256 private constant MAX_PATH_LENGTH = 28;

  RelayGasHarness private harness = new RelayGasHarness();
  string private json = readFixture("gas");

  function test_HasTheSharedCoefficients() external view {
    checkCoefficient("unmeasuredGas", RelayGasCoefficients.UNMEASURED_GAS);
    checkCoefficient("meteredBaseGas", RelayGasCoefficients.METERED_BASE_GAS);
    checkCoefficient("exposeContextGas", RelayGasCoefficients.EXPOSE_CONTEXT_GAS);
    checkCoefficient("perMessageGas", RelayGasCoefficients.PER_MESSAGE_GAS);
    checkCoefficient("perCalldataWordGas", RelayGasCoefficients.PER_CALLDATA_WORD_GAS);
    checkCoefficient("perTargetArgsWordGas", RelayGasCoefficients.PER_TARGET_ARGS_WORD_GAS);
    checkCoefficient("requestProofGas", RelayGasCoefficients.REQUEST_PROOF_GAS);
    checkCoefficient("baseMemoryWords", RelayGasCoefficients.BASE_MEMORY_WORDS);
    checkCoefficient("callGas", RelayGasCoefficients.CALL_GAS);
    checkCoefficient("finishGas", RelayGasCoefficients.FINISH_GAS);
  }

  function test_MatchesTheSharedQuotes() external view {
    uint256 count = countItems(json, ".quotes");
    for (uint256 i = 0; i < count; i++) {
      string memory key = at(".quotes", i);
      string memory name = vm.parseJsonString(json, string.concat(key, ".name"));
      OverheadParams memory params = parseParams(string.concat(key, ".params"));
      uint256 maxTotalGasLimit = parseUint(key, ".expected.maxTotalGasLimit");

      (uint256 maxTargetArgsLength, uint256 maxCalldataLength) = harness.computeSizeBounds(params);
      assertEq(maxTargetArgsLength, parseUint(key, ".expected.maxTargetArgsLength"), name);
      assertEq(maxCalldataLength, parseUint(key, ".expected.maxCalldataLength"), name);
      assertEq(harness.computeMaxOverheadGas(params), parseUint(key, ".expected.maxOverheadGas"), name);
      assertEq(harness.computeTargetGas(params, uint32(maxTotalGasLimit)), parseUint(key, ".targetGas"), name);
    }
  }

  function test_MatchesTheSharedSections() external view {
    uint256 count = countItems(json, ".sections");
    for (uint256 i = 0; i < count; i++) {
      string memory key = at(".sections", i);
      uint256 gasUsed = harness.computeSectionGas(parseUint(key, ".gasBefore"), parseUint(key, ".gasAfter"));
      assertEq(gasUsed, parseUint(key, ".expected.gasUsed"), vm.parseJsonString(json, string.concat(key, ".name")));
    }
  }

  function test_MatchesTheSharedCharges() external view {
    uint256 count = countItems(json, ".charges");
    for (uint256 i = 0; i < count; i++) {
      string memory key = at(".charges", i);
      uint256 reimbursableGas = harness.computeReimbursableGas(
        uint32(parseUint(key, ".maxTotalGasLimit")), parseUint(key, ".calldataLength"), parseUint(key, ".measuredGas")
      );
      assertEq(
        reimbursableGas,
        parseUint(key, ".expected.reimbursableGas"),
        vm.parseJsonString(json, string.concat(key, ".name"))
      );
    }
  }

  function test_MatchesTheSharedPayments() external view {
    uint256 count = countItems(json, ".payments");
    for (uint256 i = 0; i < count; i++) {
      string memory key = at(".payments", i);
      uint256 gasPayment = harness.computeGasPayment(uint32(parseUint(key, ".reimbursableGas")), parsePrices(key));
      assertEq(
        gasPayment, parseUint(key, ".expected.gasPayment"), vm.parseJsonString(json, string.concat(key, ".name"))
      );
    }
  }

  function test_RevertWhen_TheSharedInputsAreInvalid() external {
    uint256 count = countItems(json, ".invalid");
    for (uint256 i = 0; i < count; i++) {
      string memory key = at(".invalid", i);
      string memory input = string.concat(key, ".input");
      bytes32 operation = keccak256(bytes(vm.parseJsonString(json, string.concat(key, ".operation"))));
      vm.expectPartialRevert(errorSelector(vm.parseJsonString(json, string.concat(key, ".reason"))));
      if (operation == keccak256("computeMaxOverheadGas")) {
        harness.computeMaxOverheadGas(parseParams(input));
      } else if (operation == keccak256("computeTargetGas")) {
        harness.computeTargetGas(
          parseParams(string.concat(input, ".params")), uint32(parseUint(input, ".maxTotalGasLimit"))
        );
      } else {
        harness.computeGasPayment(uint32(parseUint(input, ".reimbursableGas")), parsePrices(input));
      }
    }
  }

  /// @dev The expected lengths come from encoding the calls, and not from a formula
  function testFuzz_BoundsEveryExecution(
    uint256 _maxArgsLen,
    uint256 _fixedArgsLength,
    uint8 _flags,
    uint256[8] memory _pathLengths,
    uint256 _messageCount,
    uint256 _resolvedLength,
    uint256 _requestPathLength
  ) external view {
    OverheadParams memory params = boundParams(_maxArgsLen, _fixedArgsLength, _flags, _messageCount);
    uint256[] memory pathLengths = new uint256[](params.messageCount);
    for (uint256 i = 0; i < pathLengths.length; i++) {
      pathLengths[i] = bound(_pathLengths[i], MIN_PATH_LENGTH, MAX_PATH_LENGTH);
    }
    uint256 resolvedLength = takesResolvedArgs(params) ? bound(_resolvedLength, 0, params.maxArgsLen) : 0;
    uint256 requestPathLength = bound(_requestPathLength, MIN_PATH_LENGTH, MAX_PATH_LENGTH);

    (uint256 targetArgsLength, uint256 calldataLength) =
      encodeExecution(params, pathLengths, resolvedLength, requestPathLength);
    vm.assume(targetArgsLength <= params.maxArgsLen);

    (uint256 maxTargetArgsLength, uint256 maxCalldataLength) = harness.computeSizeBounds(params);
    assertLe(targetArgsLength, maxTargetArgsLength);
    assertLe(calldataLength, maxCalldataLength);
  }

  /// @dev The bounds are not higher than needed: some execution reaches them
  function testFuzz_ReachesTheBounds(uint256 _maxArgsLen, uint256 _fixedArgsLength, uint8 _flags, uint256 _messageCount)
    external
    view
  {
    OverheadParams memory params = boundParams(_maxArgsLen, _fixedArgsLength, _flags, _messageCount);
    uint256[] memory pathLengths = new uint256[](params.messageCount);
    for (uint256 i = 0; i < pathLengths.length; i++) {
      pathLengths[i] = MIN_PATH_LENGTH;
    }
    uint256 resolvedLength = 0;
    (uint256 targetArgsLength, uint256 calldataLength) =
      encodeExecution(params, pathLengths, resolvedLength, MAX_PATH_LENGTH);

    // Add resolved bytes, or siblings to one path after the other, until not even a word fits.
    uint256 path = 0;
    while (targetArgsLength + 32 <= params.maxArgsLen && (takesResolvedArgs(params) || path < pathLengths.length)) {
      uint256 freeWords = (params.maxArgsLen - targetArgsLength) / 32;
      if (takesResolvedArgs(params)) {
        resolvedLength += 32 * freeWords;
      } else {
        pathLengths[path++] += Math.min(freeWords, MAX_PATH_LENGTH - MIN_PATH_LENGTH);
      }
      (targetArgsLength, calldataLength) = encodeExecution(params, pathLengths, resolvedLength, MAX_PATH_LENGTH);
    }
    assertLe(targetArgsLength, params.maxArgsLen);

    (uint256 maxTargetArgsLength, uint256 maxCalldataLength) = harness.computeSizeBounds(params);
    assertEq(targetArgsLength, maxTargetArgsLength);
    assertEq(calldataLength, maxCalldataLength);
  }

  function testFuzz_GivesTheTargetAFixedAmount(
    uint256 _maxArgsLen,
    uint256 _fixedArgsLength,
    uint8 _flags,
    uint256 _messageCount,
    uint256 _targetGas
  ) external {
    OverheadParams memory params = boundParams(_maxArgsLen, _fixedArgsLength, _flags, _messageCount);
    uint256 overhead = harness.computeMaxOverheadGas(params);
    uint256 targetGas = bound(_targetGas, 0, type(uint32).max - overhead);
    uint32 maxTotalGasLimit = uint32(targetGas + overhead);
    assertEq(harness.computeTargetGas(params, maxTotalGasLimit), targetGas);

    // The total covers a target that takes all its gas, on top of the fixed costs of the executor.
    (, uint256 maxCalldataLength) = harness.computeSizeBounds(params);
    uint256 measuredGas = targetGas + RelayGasCoefficients.METERED_BASE_GAS;
    assertLe(harness.computeReimbursableGas(type(uint32).max, maxCalldataLength, measuredGas), maxTotalGasLimit);

    uint32 tooLow = uint32(overhead - 1);
    vm.expectRevert(
      abi.encodeWithSelector(RelayGasLib.RelayGas__TotalGasLimitTooLow.selector, uint256(tooLow), overhead)
    );
    harness.computeTargetGas(params, tooLow);
  }

  function testFuzz_ChargesTheHigherOfExecutionAndTheCalldataFloor(
    uint32 _maxTotalGasLimit,
    uint256 _calldataLength,
    uint256 _measuredGas
  ) external view {
    uint256 calldataLength = bound(_calldataLength, 580, 70_000);
    uint256 measuredGas = bound(_measuredGas, 0, 5_000_000);
    uint256 executionGas = measuredGas + RelayGasCoefficients.UNMEASURED_GAS;
    // The floor charges 48 more gas per byte, and nothing for execution.
    uint256 expected =
      48 * calldataLength > executionGas ? 21_000 + 64 * calldataLength : 21_000 + 16 * calldataLength + executionGas;
    uint256 charged = harness.computeReimbursableGas(_maxTotalGasLimit, calldataLength, measuredGas);
    assertEq(charged, expected > _maxTotalGasLimit ? _maxTotalGasLimit : expected);
  }

  function testFuzz_PaysTheLowestOfThePriceAndItsCaps(uint32 _gas, GasPrices memory _prices) external view {
    _prices.gasPrice = bound(_prices.gasPrice, 0, type(uint128).max);
    _prices.baseFee = bound(_prices.baseFee, 0, _prices.gasPrice);
    _prices.ethPerFeeAsset = bound(_prices.ethPerFeeAsset, 1, 1e18);
    uint256 priority = uint256(_gas) * _prices.maxPriorityAztecPerGas;
    uint256 cap = uint256(_gas) * _prices.maxAztecPerGas;

    uint256 payment = harness.computeGasPayment(_gas, _prices);

    assertLe(payment, cap);
    bool paysThePrice = isRoundedUpConversion(payment, _gas * _prices.gasPrice, _prices.ethPerFeeAsset);
    bool paysThePriorityCap =
      payment >= priority && isRoundedUpConversion(payment - priority, _gas * _prices.baseFee, _prices.ethPerFeeAsset);
    assertTrue(payment == cap || paysThePrice || paysThePriorityCap, "none of the prices");
    assertTrue(costsAtLeast(_gas * _prices.gasPrice, _prices.ethPerFeeAsset, payment), "above the price");
    assertTrue(
      payment <= priority || costsAtLeast(_gas * _prices.baseFee, _prices.ethPerFeeAsset, payment - priority),
      "above the priority cap"
    );
  }

  function checkCoefficient(string memory _name, uint256 _value) private view {
    assertEq(_value, parseUint(".coefficients.", _name), _name);
  }

  function parseUint(string memory _key, string memory _field) private view returns (uint256) {
    return vm.parseJsonUint(json, string.concat(_key, _field));
  }

  function parseParams(string memory _key) private view returns (OverheadParams memory) {
    return OverheadParams({
      maxArgsLen: uint32(parseUint(_key, ".maxArgsLen")),
      fixedArgsLength: uint32(parseUint(_key, ".fixedArgsLength")),
      flags: uint8(parseUint(_key, ".flags")),
      messageCount: uint8(parseUint(_key, ".messageCount"))
    });
  }

  function parsePrices(string memory _key) private view returns (GasPrices memory) {
    return GasPrices({
      gasPrice: parseUint(_key, ".gasPrice"),
      baseFee: parseUint(_key, ".baseFee"),
      ethPerFeeAsset: parseUint(_key, ".ethPerFeeAsset"),
      maxAztecPerGas: uint64(parseUint(_key, ".maxAztecPerGas")),
      maxPriorityAztecPerGas: uint64(parseUint(_key, ".maxPriorityAztecPerGas"))
    });
  }

  function errorSelector(string memory _reason) private pure returns (bytes4) {
    bytes32 reason = keccak256(bytes(_reason));
    if (reason == keccak256("too_many_messages")) return RelayGasLib.RelayGas__TooManyMessages.selector;
    if (reason == keccak256("unsupported_flags")) return RelayGasLib.RelayGas__UnsupportedFlags.selector;
    if (reason == keccak256("message_flag_mismatch")) return RelayGasLib.RelayGas__MessageFlagMismatch.selector;
    if (reason == keccak256("max_args_len_out_of_range")) return RelayGasLib.RelayGas__MaxArgsLenTooHigh.selector;
    if (reason == keccak256("args_too_long")) return RelayGasLib.RelayGas__ArgsTooLong.selector;
    if (reason == keccak256("total_gas_limit_too_low")) return RelayGasLib.RelayGas__TotalGasLimitTooLow.selector;
    if (reason == keccak256("zero_fee_asset_price")) return RelayGasLib.RelayGas__ZeroFeeAssetPrice.selector;
    revert(string.concat("unknown reason ", _reason));
  }

  /// @dev Returns parameters whose limit fits at least the shortest arguments
  function boundParams(uint256 _maxArgsLen, uint256 _fixedArgsLength, uint8 _flags, uint256 _messageCount)
    private
    pure
    returns (OverheadParams memory params)
  {
    params.flags = _flags % 16;
    params.messageCount = params.flags & 1 == 1 ? uint8(bound(_messageCount, 1, 8)) : 0;

    uint256[] memory pathLengths = new uint256[](params.messageCount);
    for (uint256 i = 0; i < pathLengths.length; i++) {
      pathLengths[i] = MIN_PATH_LENGTH;
    }
    (uint256 appendedLength,) = encodeExecution(params, pathLengths, 0, MIN_PATH_LENGTH);
    params.fixedArgsLength = uint32(bound(_fixedArgsLength, 0, 65_536 - appendedLength));
    uint256 minArgsLen = params.fixedArgsLength + appendedLength;
    // In half of the cases, the limit is low enough to restrict the paths.
    uint256 maxArgsLen = _maxArgsLen % 2 == 0 ? 65_536 : Math.min(minArgsLen + 6000, 65_536);
    params.maxArgsLen = uint32(bound(_maxArgsLen, minArgsLen, maxArgsLen));
  }

  function takesResolvedArgs(OverheadParams memory _params) private pure returns (bool) {
    return _params.flags & 2 == 2;
  }

  /// @dev Encodes a call to the executor, and the arguments that it gives to the target, and returns their lengths
  function encodeExecution(
    OverheadParams memory _params,
    uint256[] memory _pathLengths,
    uint256 _resolvedLength,
    uint256 _requestPathLength
  ) private pure returns (uint256 targetArgsLength, uint256 calldataLength) {
    RelayInputs memory inputs;
    inputs.relayerResolvedArgs = new bytes(_resolvedLength);
    inputs.witnesses = new OutboxWitness[](_pathLengths.length);
    RelayCall memory relayCall;
    for (uint256 i = 0; i < _pathLengths.length; i++) {
      bytes32[] memory path = new bytes32[](_pathLengths[i]);
      inputs.witnesses[i].path = path;
      relayCall.packedWitnesses = bytes.concat(relayCall.packedWitnesses, packWitness(path));
    }
    relayCall.fixedArgs = new bytes(_params.fixedArgsLength);
    relayCall.relayerResolvedArgs = inputs.relayerResolvedArgs;
    if (_params.flags & 8 == 8) {
      relayCall.requestWitness = packWitness(new bytes32[](_requestPathLength));
    }

    // The offset of the last argument is part of the fixed ones.
    uint256 appendedLength = 0;
    if (_params.flags & 3 == 1) appendedLength = abi.encode(inputs.witnesses).length - 32;
    if (_params.flags & 3 == 2) appendedLength = abi.encode(inputs.relayerResolvedArgs).length - 32;
    if (_params.flags & 3 == 3) appendedLength = abi.encode(inputs).length - 32;
    targetArgsLength = _params.fixedArgsLength + appendedLength;
    calldataLength = abi.encodeCall(IRelayExecutor.execute, (relayCall, address(0))).length;
  }

  function packWitness(bytes32[] memory _path) private pure returns (bytes memory) {
    return abi.encodePacked(uint32(0), uint8(0), uint64(0), uint8(0), _path);
  }

  /// @dev Whether an amount of ETH is worth more than an amount of AZTEC minus one unit
  function costsAtLeast(uint256 _ethValue, uint256 _ethPerFeeAsset, uint256 _aztecValue) private pure returns (bool) {
    return _aztecValue == 0 || (_aztecValue - 1) * _ethPerFeeAsset < _ethValue * 1e12;
  }

  function isRoundedUpConversion(uint256 _aztecValue, uint256 _ethValue, uint256 _ethPerFeeAsset)
    private
    pure
    returns (bool)
  {
    return _aztecValue * _ethPerFeeAsset >= _ethValue * 1e12 && costsAtLeast(_ethValue, _ethPerFeeAsset, _aztecValue);
  }
}
