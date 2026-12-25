// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IRelayExecutor, RelayCall} from "@aztec-node/relay/interfaces/IRelayExecutor.sol";
import {RelayGasCoefficients} from "@aztec-node/relay/libraries/RelayGasCoefficients.sol";
import {OverheadParams, RelayGasLib} from "@aztec-node/relay/libraries/RelayGasLib.sol";
import {RelayTerms} from "@aztec-node/relay/libraries/RelayRequestLib.sol";
import {Math} from "@oz/utils/math/Math.sol";
import {ExecutorFixture} from "./ExecutorFixture.sol";

/**
 * @notice Measures the gas of the executor besides the one of the target, and checks the coefficients against it
 * @dev Run it with `-vv` to see the measurements, with the rules of each fork. They are of the compiled bytecode, with
 * the real rollup and Outbox, and with a target that delegates to another account, which is the most expensive one to
 * call. Isolation makes each execution a transaction, so that it finds all accounts and storage cold.
 */
contract RelayExecutorCalibrationTest is ExecutorFixture {
  /// @dev What the relayer and the app choose, and changes how much the executor has to do
  struct Shape {
    uint8 flags;
    uint8 messageCount;
    uint256 pathLength;
    uint256 fixedArgsLength;
    uint256 resolvedArgsLength;
    uint256 requestPathLength;
  }

  /// @dev Writes a byte far in memory. It takes so much gas that no execution pays the calldata floor, which would hide
  /// what the executor measured.
  bytes private constant BURNER_CODE = hex"5f6213ffff5300";
  uint256 private constant BURNER_MEMORY_WORDS = 0x140000 / 32;
  uint256 private constant BURNED_GAS = 8 + 3 * BURNER_MEMORY_WORDS + BURNER_MEMORY_WORDS ** 2 / 512;
  /// @dev What the test pays for a call to an account that is already warm
  uint256 private constant WARM_CALL_GAS = 100;
  /// @dev What the target gets and does not use. Without it, the total would cap the charge of an executor that takes
  /// more than its bound, and hide it.
  uint256 private constant SPARE_GAS = 1_000_000;
  uint256 private constant MAX_TARGET_ARGS_LENGTH = 65_536;

  address private delegator = makeAddr("delegator");
  uint256 private unusedSlot;

  function setUp() external {
    deployExecutor();
    address burner = makeAddr("burner");
    vm.etch(burner, BURNER_CODE);
    vm.etch(delegator, abi.encodePacked(hex"ef0100", burner));
  }

  /// forge-config: default.isolate = true
  /// forge-config: amsterdam.isolate = true
  function test_BoundsTheGasOfEachPart() external {
    check("base", Shape(0, 0, 0, 0, 0, 0));
    check("context", Shape(4, 0, 0, 0, 0, 0));
    check("proof of the request, 5 siblings", Shape(8, 0, 0, 0, 0, 5));
    check("proof of the request, 28 siblings", Shape(8, 0, 0, 0, 0, 28));
    check("1 message, 5 siblings", Shape(1, 1, 5, 32, 0, 0));
    check("8 messages, 5 siblings", Shape(1, 8, 5, 32, 0, 0));
    check("8 messages, 28 siblings", Shape(1, 8, 28, 32, 0, 0));
    check("32 KiB of fixed arguments", Shape(0, 0, 0, 32_768, 0, 0));
    check("64 KiB of fixed arguments", Shape(0, 0, 0, 65_536, 0, 0));
    check("64 KiB of fixed arguments, with proof", Shape(8, 0, 0, 65_536, 0, 28));
    check("32 KiB of resolved arguments", Shape(2, 0, 0, 32, 32_768, 0));
    check("64 KiB of resolved arguments", Shape(2, 0, 0, 32, 65_472, 0));
    check("everything", Shape(15, 8, 28, 32_768, 23_000, 28));
  }

  /// forge-config: default.isolate = true
  /// forge-config: amsterdam.isolate = true
  function testFuzz_BoundsTheGasOfTheExecutor(Shape memory _shape, uint256 _seed) external {
    _shape.flags %= 16;
    bool takesWitnesses = _shape.flags & 1 == 1;
    _shape.messageCount = takesWitnesses ? uint8(bound(_shape.messageCount, 1, 8)) : 0;
    _shape.pathLength = bound(_shape.pathLength, 5, 28);
    _shape.requestPathLength = bound(_shape.requestPathLength, 5, 28);
    _shape.resolvedArgsLength = 0;
    uint256 freeLength = MAX_TARGET_ARGS_LENGTH - 32 * countAppendedWords(_shape);
    _shape.fixedArgsLength = bound(_shape.fixedArgsLength, 0, freeLength);
    if (_shape.flags & 2 == 2) {
      _shape.resolvedArgsLength = bound(_seed, 0, (freeLength - _shape.fixedArgsLength) / 32 * 32);
    }
    check("", _shape);
  }

  /// @dev It is part of every charge, so it cannot be less than the cost, and after Amsterdam it cannot be much more
  function test_ChargesTheCostOfWhatItCannotMeasure() external {
    uint256 gasBefore = gasleft();
    unusedSlot = 1;
    bool isAmsterdam = gasBefore - gasleft() > 50_000;

    for (uint8 i = 0; i < 32; i++) {
      uint8 flags = i % 16;
      uint256 length = i < 16 ? 100 : 63_000;
      (RelayCall memory relayCall, OverheadParams memory params) =
        buildShape(Shape(flags, flags & 1, 28, length, flags & 2 == 2 ? 100 : 0, 28));
      bytes memory data = abi.encodeCall(IRelayExecutor.execute, (relayCall, payee));
      uint256 snapshot = vm.snapshotState();
      uint256 meteredGas = measure(relayCall);
      vm.revertToState(snapshot);

      address to = address(executor);
      assertGt(to.code.length, 0, "makes the account warm");
      uint256 gasLimit = computeRequiredGas(params);
      uint256 gasUsed;
      bool success;
      assembly ("memory-safe") {
        gasUsed := gas()
        success := call(gasLimit, to, 0, add(data, 32), mload(data), 0, 0)
        gasUsed := sub(gasUsed, gas())
      }
      assertTrue(success, "needs more gas than computed");
      uint256 unmeasuredGas = gasUsed - WARM_CALL_GAS - meteredGas - BURNED_GAS;
      string memory name = string.concat(vm.toString(length), " bytes with flags ", vm.toString(flags));
      emit log_named_uint(string.concat("not metered, for ", name), unmeasuredGas);
      assertLe(unmeasuredGas, RelayGasCoefficients.UNMEASURED_GAS, name);
      if (isAmsterdam) assertGt(unmeasuredGas + 200, RelayGasCoefficients.UNMEASURED_GAS, name);
    }
  }

  function check(string memory _name, Shape memory _shape) private {
    (RelayCall memory relayCall, OverheadParams memory params) = buildShape(_shape);
    uint256 meteredGas = measure(relayCall);
    (uint256 maxTargetArgsLength, uint256 maxCalldataLength) = RelayGasLib.computeSizeBounds(params);
    uint256 maxGas = RelayGasLib.computeMaxExecutorGas(params, maxTargetArgsLength, maxCalldataLength)
      - RelayGasCoefficients.UNMEASURED_GAS;
    assertLe(meteredGas, maxGas, _name);
    if (bytes(_name).length > 0) {
      emit log_named_string(_name, string.concat(vm.toString(meteredGas), " of ", vm.toString(maxGas)));
    }
  }

  /// @dev Executes a request, and returns the gas that the executor measured, without the one of the target
  function measure(RelayCall memory _relayCall) private returns (uint256) {
    uint256 length = abi.encodeCall(IRelayExecutor.execute, (_relayCall, payee)).length;
    uint256 charge = execute(_relayCall);
    assertGt(charge, 21_000 + 64 * length, "pays the calldata floor");
    return charge - 21_000 - 16 * length - RelayGasCoefficients.UNMEASURED_GAS - BURNED_GAS;
  }

  function buildShape(Shape memory _shape) private returns (RelayCall memory relayCall, OverheadParams memory params) {
    relayCall = buildSimpleCall(delegator);
    relayCall.descriptor = packDescriptor(1, delegator, 0x11223344, _shape.flags, _shape.messageCount);
    relayCall.fixedArgs = new bytes(_shape.fixedArgsLength);
    relayCall.relayerResolvedArgs = new bytes(_shape.resolvedArgsLength);
    for (uint256 i = 0; i < _shape.messageCount; i++) {
      relayCall.packedWitnesses = bytes.concat(relayCall.packedWitnesses, packWitness(makeWitness(_shape.pathLength)));
    }

    // The limit is the actual length, so that the quote has no room for anything else.
    params = OverheadParams({
      maxArgsLen: uint32(_shape.fixedArgsLength + 32 * countAppendedWords(_shape)),
      fixedArgsLength: uint32(_shape.fixedArgsLength),
      flags: _shape.flags,
      messageCount: _shape.messageCount
    });
    RelayTerms memory terms = defaultTerms();
    terms.maxArgsLen = params.maxArgsLen;
    terms.maxTotalGasLimit = uint32(RelayGasLib.computeMaxOverheadGas(params) + BURNED_GAS + SPARE_GAS);
    setTerms(relayCall, terms);
    seal(relayCall);
    if (_shape.flags & 8 == 8) proveRequest(relayCall, _shape.requestPathLength);
  }

  /// @dev The gas limit of a call to the executor that is always enough, as the TypeScript library computes it
  function computeRequiredGas(OverheadParams memory _params) private pure returns (uint256) {
    (uint256 maxTargetArgsLength, uint256 maxCalldataLength) = RelayGasLib.computeSizeBounds(_params);
    uint256 maxExecutorGas = RelayGasLib.computeMaxExecutorGas(_params, maxTargetArgsLength, maxCalldataLength);
    uint256 targetGas = BURNED_GAS + SPARE_GAS;
    return maxExecutorGas - RelayGasCoefficients.UNMEASURED_GAS + targetGas + RelayGasCoefficients.CALL_GAS
      + Math.max(Math.ceilDiv(targetGas, 63), RelayGasCoefficients.FINISH_GAS);
  }

  /// @dev What the encoding of the witnesses and the resolved arguments takes after the fixed ones
  function countAppendedWords(Shape memory _shape) private pure returns (uint256 words) {
    if (_shape.flags & 1 == 1) words += 1 + _shape.messageCount * (6 + _shape.pathLength);
    if (_shape.flags & 2 == 2) words += 1 + Math.ceilDiv(_shape.resolvedArgsLength, 32);
    if (_shape.flags & 3 == 3) words += 2;
  }
}
