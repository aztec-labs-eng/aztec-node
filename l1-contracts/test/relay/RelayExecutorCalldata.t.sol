// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {RelayExecutor} from "@aztec-node/relay/RelayExecutor.sol";
import {IRelayExecutor, RelayCall} from "@aztec-node/relay/interfaces/IRelayExecutor.sol";
import {RelayCallLib} from "@aztec-node/relay/libraries/RelayCallLib.sol";
import {RelayGasLib} from "@aztec-node/relay/libraries/RelayGasLib.sol";
import {RelayRequestLib, RelayTerms} from "@aztec-node/relay/libraries/RelayRequestLib.sol";
import {OutboxWitness, RelayRequest} from "@aztec-node/relay/RelayTypes.sol";
import {ExecutorFixture, RelayInputs} from "./ExecutorFixture.sol";
import {RelayFixtures} from "./RelayFixtures.sol";

interface ITargets {
  function plain(uint256 _value, bytes calldata _data) external;
  function witnesses(uint256 _value, bytes calldata _data, OutboxWitness[] calldata _witnesses) external;
  function resolved(uint256 _value, bytes calldata _data, bytes calldata _resolvedArgs) external;
  function both(uint256 _value, bytes calldata _data, RelayInputs calldata _inputs) external;
}

/// @notice How the executor reads its calldata, and what it makes of it for the target
contract RelayExecutorCalldataTest is ExecutorFixture, RelayFixtures {
  uint256 private constant TUPLE = 4 + 64;
  uint256 private constant BYTES_OFFSETS = TUPLE + 8 * 32;

  function setUp() external {
    deployExecutor();
  }

  /// @dev The fixtures call precompiles with little gas, so this changes their target, total gas and salt
  function test_BuildsTheSharedTargetArgs() external {
    string memory json = readFixture("execute_calls");
    uint256 count = countItems(json, ".calls");
    for (uint256 i = 0; i < count; i++) {
      string memory expected = string.concat(at(".calls", i), ".expected");
      bytes memory data = vm.parseJsonBytes(json, string.concat(expected, ".executeCalldata"));
      (RelayCall memory relayCall, address fixturePayee) = decodeExecute(data);
      assertEq(abi.encodeCall(IRelayExecutor.execute, (relayCall, fixturePayee)), data, "not canonical");
      bytes32 payloadHash = relayCall.request.payloadHash;
      seal(relayCall);
      assertEq(relayCall.request.payloadHash, payloadHash, "payload hash");

      uint8 flags = uint8(uint256(relayCall.descriptor) >> 8);
      bytes4 selector = bytes4(uint32(uint256(relayCall.descriptor) >> 16));
      relayCall.descriptor = packDescriptor(1, address(target), selector, flags, uint8(uint256(relayCall.descriptor)));
      relayCall.request.a += 5_000_000;
      // Some cases only differ in what the relayer adds, so they are the same request.
      relayCall.request.salt = bytes32(i);
      seal(relayCall);
      if (flags & 8 == 8) proveRequest(relayCall, 5);
      (, bytes memory targetCall) = executeAndRecord(relayCall);
      bytes memory targetArgs = vm.parseJsonBytes(json, string.concat(expected, ".targetArgs"));
      assertEq(targetCall, bytes.concat(selector, targetArgs), vm.toString(i));
    }
  }

  function test_RevertWhen_TheSharedRequestsAreInvalid() external {
    string memory json = readFixture("invalid_cases");
    string[] memory keys = listInvalidCases(json, "decodeCore");
    uint256 checkedCases = 0;
    for (uint256 i = 0; i < keys.length; i++) {
      string memory reason = vm.parseJsonString(json, string.concat(keys[i], ".reason"));
      // Execution does not depend on the reward for a proof.
      if (isEqual(reason, "latency_terms_mismatch")) continue;

      bytes32[] memory words = vm.parseJsonBytes32Array(json, string.concat(keys[i], ".input.words"));
      RelayCall memory relayCall = buildSimpleCall(address(target));
      relayCall.request = RelayRequest({
        app: words[0], salt: words[1], payloadHash: words[2], a: uint256(words[3]), b: uint256(words[4])
      });
      expectPartialError(relayCall, requestError(reason));
      checkedCases++;
    }
    assertGt(checkedCases, 0, "no cases");
  }

  function test_RevertWhen_TheSharedWitnessesAreInvalid() external {
    string memory json = readFixture("invalid_cases");
    string[] memory keys = listInvalidCases(json, "unpackWitnesses");
    for (uint256 i = 0; i < keys.length; i++) {
      uint256 count = vm.parseJsonUint(json, string.concat(keys[i], ".input.count"));
      RelayCall memory relayCall = count == 0 ? buildSimpleCall(address(target)) : buildWitnessCall(uint8(count));
      relayCall.packedWitnesses = vm.parseJsonBytes(json, string.concat(keys[i], ".input.packedWitnesses"));
      expectPartialError(relayCall, witnessError(vm.parseJsonString(json, string.concat(keys[i], ".reason"))));
    }
  }

  /// @dev Compares with the encoder of Solidity, for calls whose other arguments are static and dynamic
  function testFuzz_EncodesTheTargetCall(
    uint256 _value,
    bytes memory _data,
    bytes memory _resolved,
    uint256[8] memory _pathLengths,
    uint256 _count,
    uint8 _flags
  ) external {
    uint8 flags = _flags % 4;
    uint8 count = flags & 1 == 1 ? uint8(bound(_count, 1, 8)) : 0;
    OutboxWitness[] memory witnesses = new OutboxWitness[](count);
    for (uint256 i = 0; i < count; i++) {
      witnesses[i] = makeWitness(bound(_pathLengths[i], 5, 28));
      witnesses[i].epoch = _pathLengths[i] % 2 ** 32;
      witnesses[i].numCheckpointsInEpoch = 1 + _pathLengths[i] % 32;
      witnesses[i].leafIndex = _value % 2 ** witnesses[i].path.length;
    }

    bytes memory expected;
    // The placeholder of each last argument, which is not part of the fixed ones.
    uint256 emptyLength;
    bytes memory empty;
    if (flags == 0) {
      expected = abi.encodeCall(ITargets.plain, (_value, _data));
      empty = expected;
    } else if (flags == 1) {
      expected = abi.encodeCall(ITargets.witnesses, (_value, _data, witnesses));
      empty = abi.encodeCall(ITargets.witnesses, (_value, _data, new OutboxWitness[](0)));
      emptyLength = 32;
    } else if (flags == 2) {
      expected = abi.encodeCall(ITargets.resolved, (_value, _data, _resolved));
      empty = abi.encodeCall(ITargets.resolved, (_value, _data, ""));
      emptyLength = 32;
    } else {
      expected = abi.encodeCall(ITargets.both, (_value, _data, RelayInputs(witnesses, _resolved)));
      empty = abi.encodeCall(ITargets.both, (_value, _data, RelayInputs(new OutboxWitness[](0), "")));
      emptyLength = 128;
    }

    bytes memory fixedArgs = slice(empty, 4, empty.length - emptyLength);
    RelayCall memory relayCall = buildCall(address(target), bytes4(expected), flags, count, "");
    relayCall.fixedArgs = fixedArgs;
    relayCall.packedWitnesses = packWitnesses(witnesses);
    if (flags & 2 == 2) relayCall.relayerResolvedArgs = _resolved;
    RelayTerms memory terms = defaultTerms();
    terms.maxTotalGasLimit = 10_000_000;
    // The exact length has to fit.
    terms.maxArgsLen = uint32(expected.length - 4);
    setTerms(relayCall, terms);
    seal(relayCall);
    uint256 snapshot = vm.snapshotState();
    (, bytes memory targetCall) = executeAndRecord(relayCall);
    assertEq(targetCall, expected);

    // One byte less does not.
    vm.revertToState(snapshot);
    terms.maxArgsLen--;
    setTerms(relayCall, terms);
    // If not even the shortest arguments fit, the quote rejects them first.
    bool fitsAny = expected.length - 4 > minArgsLength(fixedArgs.length, flags, count);
    vm.expectPartialRevert(
      fitsAny ? RelayExecutor.RelayExecutor__TargetArgsTooLong.selector : RelayGasLib.RelayGas__ArgsTooLong.selector
    );
    executor.execute(relayCall, payee);
  }

  function test_AcceptsFixedArgsOfAnyLength() external {
    for (uint256 length = 0; length <= 65; length++) {
      bytes memory fixedArgs = new bytes(length);
      for (uint256 i = 0; i < length; i++) {
        fixedArgs[i] = bytes1(uint8(0xff - i));
      }
      (, bytes memory targetCall) = executeAndRecord(buildCall(address(target), 0x11223344, 0, 0, fixedArgs));
      assertEq(targetCall, bytes.concat(bytes4(0x11223344), fixedArgs));

      (, targetCall) = executeAndRecord(buildCall(address(target), 0x11223344, 2, 0, fixedArgs));
      assertEq(targetCall, bytes.concat(bytes4(0x11223344), fixedArgs, bytes32(0)));

      // The resolved arguments are padded with zeros.
      RelayCall memory relayCall = buildCall(address(target), 0x11223344, 2, 0, fixedArgs);
      relayCall.relayerResolvedArgs = hex"ffffff";
      (, targetCall) = executeAndRecord(relayCall);
      assertEq(targetCall, bytes.concat(bytes4(0x11223344), fixedArgs, bytes32(uint256(3)), bytes32(hex"ffffff")));
    }
  }

  function test_RevertWhen_AnyOffsetMoves() external {
    bytes memory data = encodeFullCall();
    expectSuccess(data);
    // The offset of the call itself, and the ones of its byte strings.
    checkOffset(data, 4);
    for (uint256 i = 0; i < 4; i++) {
      checkOffset(data, BYTES_OFFSETS + 32 * i);
    }
  }

  function test_RevertWhen_TwoByteStringsOverlap() external {
    // The request witness is empty, and so could share its length with the resolved arguments if they were too.
    RelayCall memory relayCall = buildSimpleCall(address(target));
    bytes memory data = abi.encodeCall(IRelayExecutor.execute, (relayCall, payee));
    expectSuccess(data);
    uint256 last = BYTES_OFFSETS + 3 * 32;
    setWord(data, last, loadWord(data, last - 32));
    expectNonCanonical(data);
    // Also without the word that nothing uses anymore.
    expectNonCanonical(truncate(data, data.length - 32));
  }

  /// @dev Its offset could point to another call, inside of one that is canonical
  function test_RevertWhen_TheCallIsSomewhereElse() external {
    bytes memory hidden = abi.encode(buildSimpleCall(address(target)));
    RelayCall memory relayCall = buildFullCall();
    relayCall.relayerResolvedArgs = slice(hidden, 32, hidden.length);
    bytes memory data = abi.encodeCall(IRelayExecutor.execute, (relayCall, payee));
    expectSuccess(data);
    // The resolved arguments are the third string.
    uint256 position = TUPLE + loadWord(data, BYTES_OFFSETS + 2 * 32) + 32;
    setWord(data, 4, position - 4);
    expectNonCanonical(data);
  }

  function test_RevertWhen_ThereIsAGapBetweenByteStrings() external {
    RelayCall memory relayCall = buildSimpleCall(address(target));
    bytes memory data = abi.encodeCall(IRelayExecutor.execute, (relayCall, payee));
    // Moves the last string, which is empty, one word further.
    uint256 last = BYTES_OFFSETS + 3 * 32;
    setWord(data, last, loadWord(data, last) + 32);
    expectNonCanonical(bytes.concat(data, bytes32(0)));
  }

  function test_RevertWhen_PaddingIsDirty() external {
    RelayCall memory relayCall = buildFullCall();
    bytes memory data = abi.encodeCall(IRelayExecutor.execute, (relayCall, payee));
    uint256 position = TUPLE + 12 * 32;
    uint256[3] memory lengths =
      [relayCall.fixedArgs.length, relayCall.packedWitnesses.length, relayCall.relayerResolvedArgs.length];
    for (uint256 i = 0; i < lengths.length; i++) {
      assertNotEq(lengths[i] % 32, 0, "nothing to pad");
      uint256 end = position + 32 + lengths[i];
      position += 32 + (lengths[i] + 31) / 32 * 32;
      for (uint256 j = end; j < position; j++) {
        data[j] = 0x01;
        expectNonCanonical(data);
        data[j] = 0;
      }
    }
    expectSuccess(data);

    // The fourth string has to be empty for now, but its padding is checked before that.
    relayCall.requestWitness = hex"01";
    data = abi.encodeCall(IRelayExecutor.execute, (relayCall, payee));
    data[data.length - 1] = 0x01;
    expectNonCanonical(data);
  }

  function test_RevertWhen_BytesFollowTheCall() external {
    bytes memory data = encodeFullCall();
    expectNonCanonical(bytes.concat(data, bytes1(0)));
    expectNonCanonical(bytes.concat(data, bytes32(0)));
  }

  function test_RevertWhen_TheCallIsTruncated() external {
    bytes memory data = encodeFullCall();
    for (uint256 length = 0; length < data.length; length += 7) {
      (bool success,) = address(executor).call(truncate(data, length));
      assertFalse(success, vm.toString(length));
    }
    // The last word is the length of the empty witness of the request, so the call reads the same without it.
    expectNonCanonical(truncate(data, data.length - 1));
    expectNonCanonical(truncate(data, data.length - 32));
  }

  function test_RevertWhen_ALengthIsWrong() external {
    bytes memory data = encodeFullCall();
    uint256 fixedArgsLength = TUPLE + 12 * 32;
    uint256[5] memory wrong = [uint256(0), 1, 2 ** 64, type(uint256).max - 31, type(uint256).max];
    uint256 right = loadWord(data, fixedArgsLength);
    for (uint256 i = 0; i < wrong.length; i++) {
      setWord(data, fixedArgsLength, wrong[i]);
      expectNonCanonical(data);
    }
    setWord(data, fixedArgsLength, right);
    expectSuccess(data);
  }

  function test_RevertWhen_ThePayeeHasDirtyBits() external {
    bytes memory data = encodeFullCall();
    data[36] = 0x01;
    (bool success,) = address(executor).call(data);
    assertFalse(success);
  }

  function test_RevertWhen_TheNumberOfWitnessesIsWrong() external {
    RelayCall memory relayCall = buildWitnessCall(2);
    bytes memory one = packWitness(makeWitness(5));

    relayCall.packedWitnesses = "";
    expectError(relayCall, abi.encodeWithSelector(RelayCallLib.RelayCall__InvalidWitness.selector, 0));
    relayCall.packedWitnesses = one;
    expectError(relayCall, abi.encodeWithSelector(RelayCallLib.RelayCall__InvalidWitness.selector, 1));
    relayCall.packedWitnesses = bytes.concat(one, one, one);
    expectError(relayCall, abi.encodeWithSelector(RelayCallLib.RelayCall__TrailingWitnessBytes.selector, one.length));
    relayCall.packedWitnesses = bytes.concat(one, one, hex"00");
    expectError(relayCall, abi.encodeWithSelector(RelayCallLib.RelayCall__TrailingWitnessBytes.selector, 1));
    relayCall.packedWitnesses = bytes.concat(one, one);
    executor.execute(relayCall, payee);
  }

  function test_RevertWhen_AWitnessIsTruncated() external {
    RelayCall memory relayCall = buildWitnessCall(1);
    bytes memory packed = packWitness(makeWitness(5));
    for (uint256 length = 0; length < packed.length; length++) {
      relayCall.packedWitnesses = truncate(packed, length);
      expectError(relayCall, abi.encodeWithSelector(RelayCallLib.RelayCall__InvalidWitness.selector, 0));
    }
  }

  function test_BoundsTheValuesOfWitnesses() external {
    checkWitness(17, 8, 3, 4, false);
    checkWitness(17, 8, 3, 5, true);
    checkWitness(17, 8, 3, 28, true);
    checkWitness(17, 8, 3, 29, false);
    checkWitness(17, 0, 3, 5, false);
    checkWitness(17, 1, 3, 5, true);
    checkWitness(17, 32, 3, 5, true);
    checkWitness(17, 33, 3, 5, false);
    checkWitness(17, 8, 31, 5, true);
    checkWitness(17, 8, 32, 5, false);
    checkWitness(17, 8, type(uint64).max, 28, false);
    checkWitness(type(uint32).max, 8, 2 ** 28 - 1, 28, true);
  }

  function test_RevertWhen_InputsDoNotMatchTheFlags() external {
    RelayCall memory relayCall = buildSimpleCall(address(target));
    relayCall.packedWitnesses = packWitness(makeWitness(5));
    expectError(
      relayCall,
      abi.encodeWithSelector(RelayCallLib.RelayCall__TrailingWitnessBytes.selector, relayCall.packedWitnesses.length)
    );
    relayCall.packedWitnesses = "";
    relayCall.relayerResolvedArgs = hex"00";
    expectError(relayCall, abi.encodeWithSelector(RelayCallLib.RelayCall__UnexpectedResolvedArgs.selector));
    relayCall.relayerResolvedArgs = "";
    relayCall.requestWitness = packWitness(makeWitness(5));
    expectError(relayCall, abi.encodeWithSelector(RelayExecutor.RelayExecutor__UnexpectedRequestWitness.selector));
  }

  /// @dev The error for each reason to reject the words of a request
  function requestError(string memory _reason) private pure returns (bytes4) {
    if (isEqual(_reason, "non_canonical_field")) return RelayExecutor.RelayExecutor__NonCanonicalField.selector;
    if (isEqual(_reason, "unused_bits_set")) return RelayRequestLib.RelayRequest__UnusedBitsSet.selector;
    if (isEqual(_reason, "missing_deadline")) return RelayExecutor.RelayExecutor__DeadlinePassed.selector;
    // No request without a payload hash can execute, whatever its terms are.
    if (isEqual(_reason, "payload_hash_out_of_range") || isEqual(_reason, "invalid_proof_only_terms")) {
      return RelayExecutor.RelayExecutor__InvalidPayloadHash.selector;
    }
    revert(string.concat("unknown reason: ", _reason));
  }

  /// @dev The error for each reason to reject the witnesses of a call
  function witnessError(string memory _reason) private pure returns (bytes4) {
    if (isEqual(_reason, "trailing_witness_bytes")) return RelayCallLib.RelayCall__TrailingWitnessBytes.selector;
    if (
      isEqual(_reason, "truncated_witness") || isEqual(_reason, "invalid_path_length")
        || isEqual(_reason, "invalid_checkpoint_count") || isEqual(_reason, "invalid_leaf_index")
    ) {
      return RelayCallLib.RelayCall__InvalidWitness.selector;
    }
    revert(string.concat("unknown reason: ", _reason));
  }

  function minArgsLength(uint256 _fixedArgsLength, uint8 _flags, uint256 _count) private pure returns (uint256) {
    if (_flags == 0) return _fixedArgsLength;
    if (_flags == 2) return _fixedArgsLength + 32;
    // An offset, five words and five siblings per witness, after their number.
    return _fixedArgsLength + 32 + 352 * _count + (_flags == 3 ? 96 : 0);
  }

  function checkWitness(uint256 _epoch, uint256 _checkpoints, uint256 _leafIndex, uint256 _pathLength, bool _isValid)
    private
  {
    OutboxWitness memory witness = makeWitness(_pathLength);
    (witness.epoch, witness.numCheckpointsInEpoch, witness.leafIndex) = (_epoch, _checkpoints, _leafIndex);
    RelayCall memory relayCall = buildWitnessCall(1);
    relayCall.packedWitnesses = packWitness(witness);
    if (!_isValid) {
      vm.expectRevert(abi.encodeWithSelector(RelayCallLib.RelayCall__InvalidWitness.selector, 0));
    }
    executor.execute(relayCall, payee);
  }

  function checkOffset(bytes memory _data, uint256 _position) private {
    uint256 offset = loadWord(_data, _position);
    uint256[7] memory wrong = [0, offset - 32, offset - 1, offset + 1, offset + 32, offset + 2 ** 64, offset + 2 ** 255];
    for (uint256 i = 0; i < wrong.length; i++) {
      setWord(_data, _position, wrong[i]);
      (bool success,) = address(executor).call(_data);
      assertFalse(success, "wrong offset");
    }
    setWord(_data, _position, offset);
  }

  function expectSuccess(bytes memory _data) private {
    uint256 snapshot = vm.snapshotState();
    (bool success,) = address(executor).call(_data);
    assertTrue(success);
    vm.revertToState(snapshot);
  }

  function expectNonCanonical(bytes memory _data) private {
    (bool success, bytes memory result) = address(executor).call(_data);
    assertFalse(success);
    assertEq(result, abi.encodeWithSelector(RelayCallLib.RelayCall__NonCanonicalCalldata.selector));
  }

  function buildWitnessCall(uint8 _count) private returns (RelayCall memory) {
    return buildCall(address(target), 0x11223344, 1, _count, abi.encode(32));
  }

  /// @dev A call whose byte strings all need padding, except for the witness of the request, which is empty
  function buildFullCall() private returns (RelayCall memory relayCall) {
    relayCall = buildCall(address(target), 0x11223344, 3, 1, "fixed");
    relayCall.packedWitnesses = packWitness(makeWitness(5));
    relayCall.relayerResolvedArgs = "resolved arguments";
  }

  function encodeFullCall() private returns (bytes memory) {
    return abi.encodeCall(IRelayExecutor.execute, (buildFullCall(), payee));
  }

  function decodeExecute(bytes memory _data) private pure returns (RelayCall memory, address) {
    return abi.decode(slice(_data, 4, _data.length), (RelayCall, address));
  }

  function slice(bytes memory _data, uint256 _start, uint256 _end) private pure returns (bytes memory result) {
    result = new bytes(_end - _start);
    for (uint256 i = 0; i < result.length; i++) {
      result[i] = _data[_start + i];
    }
  }

  function truncate(bytes memory _data, uint256 _length) private pure returns (bytes memory result) {
    result = bytes.concat(_data);
    assembly {
      mstore(result, _length)
    }
  }

  function loadWord(bytes memory _data, uint256 _position) private pure returns (uint256 word) {
    assembly {
      word := mload(add(add(_data, 32), _position))
    }
  }

  function setWord(bytes memory _data, uint256 _position, uint256 _word) private pure {
    assembly {
      mstore(add(add(_data, 32), _position), _word)
    }
  }
}
