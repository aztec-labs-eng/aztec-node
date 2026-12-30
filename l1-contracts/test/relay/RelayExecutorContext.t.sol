// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {RelayExecutionContext} from "@aztec-node/relay/RelayExecutionContext.sol";
import {RelayExecutor} from "@aztec-node/relay/RelayExecutor.sol";
import {ExecutionContext, IRelayExecutionContext} from "@aztec-node/relay/interfaces/IRelayExecutionContext.sol";
import {IRelayExecutor, RelayCall} from "@aztec-node/relay/interfaces/IRelayExecutor.sol";
import {Constants} from "@aztec/core/libraries/ConstantsGen.sol";
import {Vm} from "forge-std/Vm.sol";
import {ExecutorFixture} from "./ExecutorFixture.sol";

/// @notice Logs what both getters return, or their errors
contract ContextReader {
  event Read(bool hasContext, bytes context, bool hasApp, bytes app);

  function read(address _executor) public {
    (bool hasContext, bytes memory context) =
      _executor.staticcall(abi.encodeCall(IRelayExecutionContext.getExecutionContext, ()));
    (bool hasApp, bytes memory app) = _executor.staticcall(abi.encodeCall(IRelayExecutionContext.getProvenApp, ()));
    emit Read(hasContext, context, hasApp, app);
  }
}

/// @notice Reads the context, before and after trying to execute another request
contract ReadingTarget {
  ContextReader private immutable READER;
  bytes private nested;

  constructor(ContextReader _reader) {
    READER = _reader;
  }

  function setNested(bytes calldata _nested) external {
    nested = _nested;
  }

  fallback() external {
    // The reader is not the target, but it can read the context too.
    READER.read(msg.sender);
    if (nested.length > 0) {
      (bool success, bytes memory result) = msg.sender.call(nested);
      require(
        !success && bytes4(result) == RelayExecutionContext.RelayExecutionContext__AlreadyExecuting.selector, "nested"
      );
      READER.read(msg.sender);
    }
  }
}

/// @notice Reverts, but only if it could read a proven context first
contract FailingTarget {
  fallback() external {
    IRelayExecutionContext(msg.sender).getProvenApp();
    revert("failed as asked");
  }
}

/// @notice Executes requests in one transaction, and reads the context before, between and after them
contract ReadingMulticaller {
  function run(ContextReader _reader, address _executor, bytes[] calldata _calls) external returns (bytes[] memory) {
    bytes[] memory results = new bytes[](_calls.length);
    _reader.read(_executor);
    for (uint256 i = 0; i < _calls.length; i++) {
      (, results[i]) = _executor.call(_calls[i]);
      _reader.read(_executor);
    }
    return results;
  }
}

contract RelayExecutorContextTest is ExecutorFixture {
  uint8 private constant EXPOSED = 4;
  uint8 private constant PROVEN = 8;

  ContextReader private reader = new ContextReader();
  ReadingTarget private readingTarget = new ReadingTarget(reader);
  ReadingMulticaller private multicaller = new ReadingMulticaller();
  address private submitter = address(multicaller);

  function setUp() external {
    deployExecutor();
  }

  function test_HasNoContextWithoutAnExecution() external {
    vm.expectRevert(IRelayExecutionContext.ContextUnavailable.selector);
    executor.getExecutionContext();
    vm.expectRevert(IRelayExecutionContext.ContextUnavailable.selector);
    executor.getProvenApp();
  }

  /// @dev The word that holds the app also holds the state, in the two bits that no app uses
  function testFuzz_ExposesTheRequest(bytes32 _app, bytes32 _salt, uint80 _relayTip, uint8 _flags) external {
    uint8 flags = _flags % 4 * 4;
    bytes32[4] memory apps = [_app, 0, bytes32(uint256(1)), bytes32(Constants.P - 1)];
    for (uint256 i = 0; i < apps.length; i++) {
      RelayCall memory relayCall = buildReadingCall(flags);
      relayCall.request.app = bytes32(uint256(apps[i]) % Constants.P);
      relayCall.request.salt = bytes32(uint256(keccak256(abi.encode(_salt, i))) % Constants.P);
      relayCall.request.b |= _relayTip;
      if (flags & PROVEN == PROVEN) proveRequest(relayCall, 5);

      Vm.Log[] memory readings = run(asArray(relayCall));
      checkReading(readings[1], relayCall, flags);
    }
  }

  function test_RevertWhen_TheAppIsNotAField() external {
    RelayCall memory relayCall = buildReadingCall(EXPOSED);
    relayCall.request.app = bytes32(uint256(APP) | 1 << 255);
    expectPartialError(relayCall, RelayExecutor.RelayExecutor__NonCanonicalField.selector);
    relayCall.request.app = bytes32(uint256(APP) | 1 << 254);
    expectPartialError(relayCall, RelayExecutor.RelayExecutor__NonCanonicalField.selector);
    relayCall.request.app = bytes32(Constants.P);
    expectPartialError(relayCall, RelayExecutor.RelayExecutor__NonCanonicalField.selector);
  }

  function test_BlocksOtherExecutionsAndKeepsTheContext() external {
    for (uint8 i = 0; i < 16; i++) {
      uint8 flags = i % 4 * 4;
      // Its own request, and another one.
      for (uint256 j = 0; j < 2; j++) {
        RelayCall memory relayCall = buildReadingCall(flags);
        RelayCall memory other = j == 0 ? relayCall : buildReadingCall(i / 4 * 4);
        readingTarget.setNested(abi.encodeCall(IRelayExecutor.execute, (other, makeAddr("another payee"))));

        Vm.Log[] memory readings = run(asArray(relayCall));

        assertEq(readings.length, 4);
        checkReading(readings[1], relayCall, flags);
        checkReading(readings[2], relayCall, flags);
        checkUnavailable(readings[3]);
        assertReceipt(relayCall, payee);
        if (j == 1) assertNoReceipt(other);
      }
    }
  }

  /// @dev For every pair of requests in one transaction, with and without context
  function test_LeavesNothingForLaterExecutions() external {
    for (uint8 i = 0; i < 16; i++) {
      (uint8 firstFlags, uint8 secondFlags) = (i % 4 * 4, i / 4 * 4);
      RelayCall memory first = buildReadingCall(firstFlags);
      RelayCall memory second = buildReadingCall(secondFlags);
      second.request.app = bytes32(uint256(0xbbb));
      if (secondFlags & PROVEN == PROVEN) proveRequest(second, 6);
      RelayCall[] memory relayCalls = new RelayCall[](2);
      (relayCalls[0], relayCalls[1]) = (first, second);

      Vm.Log[] memory readings = run(relayCalls);

      assertEq(readings.length, 5);
      checkUnavailable(readings[0]);
      checkReading(readings[1], first, firstFlags);
      checkUnavailable(readings[2]);
      checkReading(readings[3], second, secondFlags);
      checkUnavailable(readings[4]);
      assertReceipt(first, payee);
      assertReceipt(second, payee);
    }
  }

  function test_LeavesNothingAfterAFailure() external {
    for (uint8 flags = 0; flags < 16; flags += 4) {
      RelayCall memory failing = buildCall(address(new FailingTarget()), 0x11223344, EXPOSED | PROVEN, 0, abi.encode(7));
      proveRequest(failing, 5);
      bytes memory reason = abi.encodeWithSignature("Error(string)", "failed as asked");
      expectError(failing, abi.encodeWithSelector(IRelayExecutor.TargetCallFailed.selector, reason));

      RelayCall memory relayCall = buildReadingCall(flags);
      RelayCall[] memory relayCalls = new RelayCall[](2);
      (relayCalls[0], relayCalls[1]) = (failing, relayCall);

      Vm.Log[] memory readings = run(relayCalls);

      assertEq(readings.length, 4);
      checkUnavailable(readings[1]);
      checkReading(readings[2], relayCall, flags);
      checkUnavailable(readings[3]);
      assertNoReceipt(failing);
      assertReceipt(relayCall, payee);
    }
  }

  function buildReadingCall(uint8 _flags) private returns (RelayCall memory relayCall) {
    relayCall = buildCall(address(readingTarget), 0x11223344, _flags, 0, abi.encode(7));
    if (_flags & PROVEN == PROVEN) proveRequest(relayCall, 5);
  }

  /// @dev Executes the requests in one transaction, and returns all readings of the context
  function run(RelayCall[] memory _relayCalls) private returns (Vm.Log[] memory readings) {
    bytes[] memory calls = new bytes[](_relayCalls.length);
    for (uint256 i = 0; i < calls.length; i++) {
      calls[i] = abi.encodeCall(IRelayExecutor.execute, (_relayCalls[i], payee));
    }
    vm.recordLogs();
    multicaller.run(reader, address(executor), calls);
    Vm.Log[] memory logs = vm.getRecordedLogs();
    readings = new Vm.Log[](logs.length);
    uint256 count = 0;
    for (uint256 i = 0; i < logs.length; i++) {
      if (logs[i].emitter == address(reader)) readings[count++] = logs[i];
    }
    assembly {
      mstore(readings, count)
    }
  }

  function checkReading(Vm.Log memory _reading, RelayCall memory _relayCall, uint8 _flags) private view {
    if (_flags & EXPOSED == 0) {
      checkUnavailable(_reading);
      return;
    }
    (bool hasContext, bytes memory context, bool hasApp, bytes memory app) =
      abi.decode(_reading.data, (bool, bytes, bool, bytes));
    bool isProven = _flags & PROVEN == PROVEN;
    assertTrue(hasContext);
    ExecutionContext memory expected =
      ExecutionContext(requestId(_relayCall), _relayCall.request, submitter, payee, isProven);
    assertEq(context, abi.encode(expected));
    assertEq(hasApp, isProven);
    assertEq(
      app,
      isProven
        ? abi.encode(_relayCall.request.app)
        : abi.encodeWithSelector(IRelayExecutionContext.RequestNotProven.selector)
    );
  }

  function checkUnavailable(Vm.Log memory _reading) private pure {
    (bool hasContext, bytes memory context, bool hasApp, bytes memory app) =
      abi.decode(_reading.data, (bool, bytes, bool, bytes));
    bytes memory unavailable = abi.encodeWithSelector(IRelayExecutionContext.ContextUnavailable.selector);
    assertFalse(hasContext);
    assertEq(context, unavailable);
    assertFalse(hasApp);
    assertEq(app, unavailable);
  }

  function asArray(RelayCall memory _relayCall) private pure returns (RelayCall[] memory relayCalls) {
    relayCalls = new RelayCall[](1);
    relayCalls[0] = _relayCall;
  }
}
