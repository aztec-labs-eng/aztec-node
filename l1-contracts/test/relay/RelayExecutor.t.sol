// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {RelayTargetMock} from "@aztec-node/mock/RelayTargetMock.sol";
import {RelayExecutor} from "@aztec-node/relay/RelayExecutor.sol";
import {IAztecOutbox} from "@aztec-node/relay/interfaces/IAztecOutbox.sol";
import {IAztecRollup} from "@aztec-node/relay/interfaces/IAztecRollup.sol";
import {IRelayExecutor, RelayCall} from "@aztec-node/relay/interfaces/IRelayExecutor.sol";
import {RelayCallLib} from "@aztec-node/relay/libraries/RelayCallLib.sol";
import {RelayGasLib} from "@aztec-node/relay/libraries/RelayGasLib.sol";
import {RelayRequestLib, RelayTerms} from "@aztec-node/relay/libraries/RelayRequestLib.sol";
import {OutboxWitness} from "@aztec-node/relay/RelayTypes.sol";
import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";
import {Constants} from "@aztec/core/libraries/ConstantsGen.sol";
import {DataStructures} from "@aztec/core/libraries/DataStructures.sol";
import {Errors} from "@aztec/core/libraries/Errors.sol";
import {Epoch} from "@aztec/core/libraries/TimeLib.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {Vm} from "forge-std/Vm.sol";
import {ExecutorFixture} from "./ExecutorFixture.sol";

/// @notice Consumes messages from an L2 app, each with a fixed content, in a fixed order
contract Portal {
  IAztecOutbox private immutable OUTBOX;
  uint256 private immutable VERSION;
  bytes32 private immutable L2_APP;
  uint256 public finalized;

  constructor(IAztecOutbox _outbox, uint256 _version, bytes32 _l2App) {
    OUTBOX = _outbox;
    VERSION = _version;
    L2_APP = _l2App;
  }

  /// @dev Consumes the messages with contents `_first`, `_first + 1` and so on
  function finalize(uint256 _first, OutboxWitness[] calldata _witnesses) external {
    for (uint256 i = 0; i < _witnesses.length; i++) {
      OutboxWitness calldata witness = _witnesses[i];
      OUTBOX.consume(
        message(bytes32(_first + i)), witness.epoch, witness.numCheckpointsInEpoch, witness.leafIndex, witness.path
      );
    }
    finalized += _witnesses.length;
  }

  function message(bytes32 _content) public view returns (DataStructures.L2ToL1Msg memory) {
    return DataStructures.L2ToL1Msg({
      sender: DataStructures.L2Actor({actor: L2_APP, version: VERSION}),
      recipient: DataStructures.L1Actor({actor: address(this), chainId: block.chainid}),
      content: _content
    });
  }
}

/// @notice Tries to execute another request during its own
contract ReentrantTarget {
  bytes private nested;
  bool public nestedSuccess;
  bytes public nestedResult;

  function setNested(bytes calldata _nested) external {
    nested = _nested;
  }

  fallback() external {
    (nestedSuccess, nestedResult) = msg.sender.call(nested);
  }
}

contract Reverter {
  bytes private result;

  constructor(bytes memory _result) {
    result = _result;
  }

  fallback() external {
    bytes memory data = result;
    assembly {
      revert(add(data, 32), mload(data))
    }
  }
}

contract FalseReturner {
  fallback(bytes calldata) external returns (bytes memory) {
    return abi.encode(false);
  }
}

/// @notice Executes several requests in one transaction
contract Multicaller {
  function run(address _executor, bytes[] calldata _calls) external {
    for (uint256 i = 0; i < _calls.length; i++) {
      (bool success, bytes memory result) = _executor.call(_calls[i]);
      require(success, string(result));
    }
  }
}

contract RelayExecutorTest is ExecutorFixture {
  uint256 private constant EPOCH = 3;

  function setUp() external {
    deployExecutor();
  }

  function test_KnowsItsDeployment() external {
    assertEq(executor.ROLLUP(), address(rollup));
    assertEq(executor.VERSION(), ROLLUP_VERSION);
    assertEq(executor.LEDGER(), LEDGER);
    assertEq(address(executor.OUTBOX()), address(outbox));
    assertEq(executor.VAULT(), vault);
    assertEq(executor.AUTHORITY_ID(), 0);
    assertEq(new RelayExecutor(rollup, LEDGER, vault, type(uint16).max).AUTHORITY_ID(), type(uint16).max);
  }

  /// @dev Requests of one deployment have other IDs in any other
  function test_HasTheDomainOfItsDeployment() external {
    assertEq(executor.DOMAIN(), RelayRequestLib.computeDomain(block.chainid, ROLLUP_VERSION, LEDGER, vault));
    assertNotEq(executor.DOMAIN(), new RelayExecutor(rollup, APP, vault, 0).DOMAIN());
    assertNotEq(executor.DOMAIN(), new RelayExecutor(rollup, LEDGER, payee, 0).DOMAIN());
    vm.chainId(block.chainid + 1);
    assertNotEq(executor.DOMAIN(), new RelayExecutor(rollup, LEDGER, vault, 0).DOMAIN());
  }

  function testFuzz_HasNoReceiptOfUnknownRequests(bytes32 _requestId) external {
    checkNoReceipt(_requestId);
    checkNoReceipt(0);
    checkNoReceipt(bytes32(type(uint256).max));
    executor.execute(buildSimpleCall(address(target)), payee);
    checkNoReceipt(_requestId);
    checkNoReceipt(0);
  }

  function test_RevertWhen_TheDeploymentIsInvalid() external {
    address noCode = makeAddr("no code");
    vm.expectRevert(abi.encodeWithSelector(RelayExecutor.RelayExecutor__InvalidRollup.selector, noCode));
    new RelayExecutor(IAztecRollup(noCode), LEDGER, vault, 0);
    vm.expectRevert(RelayExecutor.RelayExecutor__InvalidVault.selector);
    new RelayExecutor(rollup, LEDGER, address(0), 0);
    vm.expectRevert(abi.encodeWithSelector(RelayExecutor.RelayExecutor__InvalidLedger.selector, bytes32(0)));
    new RelayExecutor(rollup, 0, vault, 0);
    bytes32 modulus = bytes32(Constants.P);
    vm.expectRevert(abi.encodeWithSelector(RelayExecutor.RelayExecutor__InvalidLedger.selector, modulus));
    new RelayExecutor(rollup, modulus, vault, 0);
  }

  function test_StoresAReceiptOfTheExecution() external {
    RelayCall memory relayCall = buildSimpleCall(address(target));
    assertNoReceipt(relayCall);
    address submitter = makeAddr("submitter");

    vm.recordLogs();
    vm.prank(submitter);
    executor.execute(relayCall, payee);

    (address storedPayee, uint96 gasPayment) = executor.getReceipt(requestId(relayCall));
    assertEq(storedPayee, payee);
    assertGt(gasPayment, 0);

    Vm.Log memory log = vm.getRecordedLogs()[1];
    assertEq(log.topics[0], IRelayExecutor.CallExecuted.selector);
    assertEq(log.topics[1], requestId(relayCall));
    assertEq(log.topics[2], APP);
    assertEq(log.topics[3], bytes32(uint256(uint160(payee))));
    (address loggedSubmitter, uint32 reimbursableGas, uint96 loggedPayment) =
      abi.decode(log.data, (address, uint32, uint96));
    assertEq(loggedSubmitter, submitter);
    assertEq(loggedPayment, gasPayment);
    // At 2 gwei per gas, with the caps out of the way.
    uint256 ethPerFeeAsset = rollup.getEthPerFeeAsset();
    assertEq(gasPayment, (uint256(reimbursableGas) * 2 gwei * 1e12 + ethPerFeeAsset - 1) / ethPerFeeAsset);
  }

  function test_StoresAReceiptEvenIfThePaymentIsZero() external {
    RelayCall memory relayCall = buildSimpleCall(address(target));
    vm.fee(0);
    vm.txGasPrice(0);
    executor.execute(relayCall, payee);
    (address storedPayee, uint96 gasPayment) = executor.getReceipt(requestId(relayCall));
    assertEq(storedPayee, payee);
    assertEq(gasPayment, 0);
    expectError(relayCall, alreadyExecuted(relayCall));
  }

  function test_RevertWhen_TheRequestWasExecuted() external {
    RelayCall memory relayCall = buildCall(address(target), 0x11223344, 3, 1, abi.encode(32));
    relayCall.packedWitnesses = packWitness(makeWitness(5));
    relayCall.relayerResolvedArgs = "first";
    executor.execute(relayCall, payee);
    (, uint96 gasPayment) = executor.getReceipt(requestId(relayCall));

    // Nothing that the relayer chooses makes another request of it.
    expectError(relayCall, alreadyExecuted(relayCall));
    relayCall.relayerResolvedArgs = "second, which is longer than the other one";
    expectError(relayCall, alreadyExecuted(relayCall));
    relayCall.packedWitnesses = packWitness(makeWitness(6));
    expectError(relayCall, alreadyExecuted(relayCall));
    vm.expectRevert(alreadyExecuted(relayCall));
    executor.execute(relayCall, makeAddr("another payee"));

    (address storedPayee, uint96 storedPayment) = executor.getReceipt(requestId(relayCall));
    assertEq(storedPayee, payee);
    assertEq(storedPayment, gasPayment);
  }

  /// @dev The hash functions take any word, so without checks a request could have more than one ID
  function test_RevertWhen_AValueOfTheRequestIsOutOfRange() external {
    bytes32 modulus = bytes32(Constants.P);
    bytes4 notAField = RelayExecutor.RelayExecutor__NonCanonicalField.selector;
    RelayCall memory relayCall = buildSimpleCall(address(target));
    relayCall.request.app = modulus;
    expectError(relayCall, abi.encodeWithSelector(notAField, modulus));
    relayCall.request.app = bytes32(type(uint256).max);
    expectError(relayCall, abi.encodeWithSelector(notAField, bytes32(type(uint256).max)));
    relayCall.request.app = bytes32(Constants.P - 1);
    executor.execute(relayCall, payee);

    relayCall = buildSimpleCall(address(target));
    relayCall.request.salt = modulus;
    expectError(relayCall, abi.encodeWithSelector(notAField, modulus));
    relayCall.request.salt = bytes32(Constants.P - 1);
    executor.execute(relayCall, payee);

    relayCall = buildSimpleCall(address(target));
    (uint256 a, uint256 b) = (relayCall.request.a, relayCall.request.b);
    for (uint256 bit = 208; bit < 256; bit++) {
      relayCall.request.a = a | 1 << bit;
      expectError(
        relayCall, abi.encodeWithSelector(RelayRequestLib.RelayRequest__UnusedBitsSet.selector, relayCall.request.a, b)
      );
    }
    relayCall.request.a = a;
    for (uint256 bit = 240; bit < 256; bit++) {
      relayCall.request.b = b | 1 << bit;
      expectError(
        relayCall, abi.encodeWithSelector(RelayRequestLib.RelayRequest__UnusedBitsSet.selector, a, relayCall.request.b)
      );
    }
  }

  function test_RevertWhen_ThePayloadHashIsWrong() external {
    RelayCall memory relayCall = buildSimpleCall(address(target));
    bytes32 right = relayCall.request.payloadHash;
    bytes4 invalid = RelayExecutor.RelayExecutor__InvalidPayloadHash.selector;
    // Zero is for requests that only reward a proof, so they never execute anything.
    relayCall.request.payloadHash = 0;
    expectError(relayCall, abi.encodeWithSelector(invalid, bytes32(0)));
    bytes32 tooHigh = right | bytes32(uint256(1) << 248);
    relayCall.request.payloadHash = tooHigh;
    expectError(relayCall, abi.encodeWithSelector(invalid, tooHigh));
    bytes32 other = right ^ bytes32(uint256(1));
    relayCall.request.payloadHash = other;
    expectError(relayCall, payloadMismatch(other, right));
  }

  /// @dev Every part of the payload that the executor gets is covered by the hash
  function test_RevertWhen_ThePayloadChanges() external {
    RelayCall memory relayCall = buildSimpleCall(address(target));
    bytes32 payloadHash = relayCall.request.payloadHash;
    bytes4 mismatch = RelayExecutor.RelayExecutor__PayloadHashMismatch.selector;

    bytes32 descriptor = relayCall.descriptor;
    address otherTarget = address(new RelayTargetMock());
    bytes32[4] memory descriptors = [
      packDescriptor(2, address(target), 0x11223344, 0, 0),
      packDescriptor(1, otherTarget, 0x11223344, 0, 0),
      packDescriptor(1, address(target), 0x11223345, 0, 0),
      packDescriptor(1, address(target), 0x11223344, 2, 0)
    ];
    for (uint256 i = 0; i < descriptors.length; i++) {
      relayCall.descriptor = descriptors[i];
      expectPartialError(relayCall, mismatch);
    }
    relayCall.descriptor = descriptor;

    relayCall.fixedArgs = abi.encode(8);
    expectPartialError(relayCall, mismatch);
    relayCall.fixedArgs = abi.encode(7);
    relayCall.messageDigest ^= bytes32(uint256(1));
    expectPartialError(relayCall, mismatch);
    relayCall.messageDigest ^= bytes32(uint256(1));
    relayCall.handlerDataHash ^= bytes32(uint256(1));
    expectPartialError(relayCall, mismatch);
    relayCall.handlerDataHash ^= bytes32(uint256(1));

    assertEq(relayCall.request.payloadHash, payloadHash);
    executor.execute(relayCall, payee);
  }

  function test_RevertWhen_TheDescriptorIsInvalid() external {
    RelayCall memory relayCall = buildSimpleCall(address(target));
    bytes32 descriptor = relayCall.descriptor;
    bytes32[3] memory wrong = [
      descriptor | bytes32(uint256(1) << 240),
      descriptor | bytes32(uint256(1) << 255),
      packDescriptor(0, address(target), 0x11223344, 0, 0)
    ];
    for (uint256 i = 0; i < wrong.length; i++) {
      relayCall.descriptor = wrong[i];
      seal(relayCall);
      expectError(relayCall, abi.encodeWithSelector(RelayCallLib.RelayCall__InvalidDescriptor.selector, wrong[i]));
    }
  }

  function test_IgnoresTheTypeOfThePayload() external {
    RelayCall memory relayCall = buildSimpleCall(address(target));
    relayCall.descriptor = packDescriptor(type(uint32).max, address(target), 0x11223344, 0, 0);
    seal(relayCall);
    executor.execute(relayCall, payee);
    assertReceipt(relayCall, payee);
  }

  /// @dev Executing them as if they had no flag would skip what the app asked for
  function test_RevertWhen_TheFlagsAreNotSupported() external {
    for (uint256 flags = 4; flags < 256; flags++) {
      uint8 count = uint8(flags & 1);
      RelayCall memory relayCall = buildSimpleCall(address(target));
      relayCall.descriptor = packDescriptor(1, address(target), 0x11223344, uint8(flags), count);
      relayCall.packedWitnesses = count == 1 ? packWitness(makeWitness(5)) : bytes("");
      seal(relayCall);
      bytes memory unsupported =
        abi.encodeWithSelector(RelayExecutor.RelayExecutor__UnsupportedFlags.selector, uint8(flags));
      expectError(relayCall, unsupported);
      vm.expectRevert(unsupported);
      executor.getMaxOverheadGas(4096, 32, uint8(flags), count);
    }
  }

  function test_RevertWhen_TheMessageCountDoesNotMatchTheFlags() external {
    RelayCall memory relayCall = buildSimpleCall(address(target));
    uint8[2][4] memory wrong = [[0, 1], [1, 0], [2, 1], [3, 0]];
    for (uint256 i = 0; i < wrong.length; i++) {
      relayCall.descriptor = packDescriptor(1, address(target), 0x11223344, wrong[i][0], wrong[i][1]);
      seal(relayCall);
      expectPartialError(relayCall, RelayGasLib.RelayGas__MessageFlagMismatch.selector);
    }
    relayCall.descriptor = packDescriptor(1, address(target), 0x11223344, 1, 9);
    seal(relayCall);
    expectPartialError(relayCall, RelayGasLib.RelayGas__TooManyMessages.selector);
  }

  function test_ExecutesUntilTheDeadline() external {
    RelayTerms memory terms = defaultTerms();
    terms.deadline = uint40(block.timestamp);
    RelayCall memory relayCall = buildSimpleCall(address(target));
    setTerms(relayCall, terms);
    RelayCall memory late = buildSimpleCall(address(target));
    setTerms(late, terms);

    executor.execute(relayCall, payee);
    assertReceipt(relayCall, payee);
    vm.warp(block.timestamp + 1);
    expectError(late, abi.encodeWithSelector(RelayExecutor.RelayExecutor__DeadlinePassed.selector, terms.deadline));
  }

  function test_RevertWhen_TheRequestIsForAnotherExecutor() external {
    RelayTerms memory terms = defaultTerms();
    terms.executionAuthorityId = 5;
    RelayCall memory relayCall = buildSimpleCall(address(target));
    setTerms(relayCall, terms);
    expectError(relayCall, abi.encodeWithSelector(RelayExecutor.RelayExecutor__WrongAuthority.selector, 5));

    executor = new RelayExecutor(rollup, LEDGER, vault, 5);
    executor.execute(relayCall, payee);
    assertReceipt(relayCall, payee);
  }

  function test_RevertWhen_ThePayeeIsZeroOrTheVault() external {
    RelayCall memory relayCall = buildSimpleCall(address(target));
    bytes4 invalid = RelayExecutor.RelayExecutor__InvalidPayee.selector;
    vm.expectRevert(abi.encodeWithSelector(invalid, address(0)));
    executor.execute(relayCall, address(0));
    vm.expectRevert(abi.encodeWithSelector(invalid, vault));
    executor.execute(relayCall, vault);
  }

  function test_RevertWhen_TheTargetHasNoCodeOrIsTheExecutor() external {
    address[4] memory wrong = [address(executor), makeAddr("no code"), address(0), address(2)];
    for (uint256 i = 0; i < wrong.length; i++) {
      RelayCall memory relayCall = buildSimpleCall(wrong[i]);
      expectError(relayCall, abi.encodeWithSelector(RelayExecutor.RelayExecutor__InvalidTarget.selector, wrong[i]));
      assertNoReceipt(relayCall);
    }
  }

  function test_RevertWhen_TheTotalGasDoesNotCoverTheOverhead() external {
    RelayCall memory relayCall = buildSimpleCall(address(target));
    RelayTerms memory terms = defaultTerms();
    uint32 overhead = executor.getMaxOverheadGas(terms.maxArgsLen, 32, 0, 0);
    terms.maxTotalGasLimit = overhead - 1;
    setTerms(relayCall, terms);
    expectError(
      relayCall, abi.encodeWithSelector(RelayGasLib.RelayGas__TotalGasLimitTooLow.selector, overhead - 1, overhead)
    );
  }

  function test_ConsumesTwoMessagesFromTheOutbox() external {
    Portal portal = new Portal(outbox, ROLLUP_VERSION, APP);
    OutboxWitness[] memory witnesses = insertMessages(portal, 20, 2);
    RelayCall memory relayCall = buildCall(address(portal), Portal.finalize.selector, 1, 2, abi.encode(20, 64));

    // The executor only checks the format. The order is the duty of the target.
    relayCall.packedWitnesses = bytes.concat(packWitness(witnesses[1]), packWitness(witnesses[0]));
    vm.expectPartialRevert(IRelayExecutor.TargetCallFailed.selector);
    executor.execute(relayCall, payee);
    assertNoReceipt(relayCall);
    assertEq(portal.finalized(), 0);

    relayCall.packedWitnesses = bytes.concat(packWitness(witnesses[0]), packWitness(witnesses[0]));
    vm.expectPartialRevert(IRelayExecutor.TargetCallFailed.selector);
    executor.execute(relayCall, payee);

    relayCall.packedWitnesses = packWitness(witnesses[0]);
    expectError(relayCall, abi.encodeWithSelector(RelayCallLib.RelayCall__InvalidWitness.selector, 1));

    relayCall.packedWitnesses = packWitnesses(witnesses);
    executor.execute(relayCall, payee);
    assertReceipt(relayCall, payee);
    assertEq(portal.finalized(), 2);

    // Another request cannot consume them again.
    relayCall = buildCall(address(portal), Portal.finalize.selector, 1, 2, abi.encode(20, 64));
    relayCall.packedWitnesses = packWitnesses(witnesses);
    vm.expectPartialRevert(IRelayExecutor.TargetCallFailed.selector);
    executor.execute(relayCall, payee);
    assertNoReceipt(relayCall);
  }

  /// @dev As in a deployment, the executor gets the address of a vault that does not exist yet
  function test_CallsTheVault() external {
    vault = vm.computeCreateAddress(address(this), vm.getNonce(address(this)) + 1);
    executor = new RelayExecutor(rollup, LEDGER, vault, 0);
    Portal portal = new Portal(outbox, ROLLUP_VERSION, APP);
    assertEq(address(portal), vault);

    RelayCall memory relayCall = buildCall(vault, Portal.finalize.selector, 1, 1, abi.encode(20, 64));
    relayCall.packedWitnesses = packWitness(makeWitness(5));
    vm.expectPartialRevert(IRelayExecutor.TargetCallFailed.selector);
    executor.execute(relayCall, payee);
    assertNoReceipt(relayCall);

    relayCall.packedWitnesses = packWitnesses(insertMessages(portal, 20, 1));
    executor.execute(relayCall, payee);
    assertReceipt(relayCall, payee);
    assertEq(portal.finalized(), 1);
  }

  function test_RevertWhen_TheTargetReverts() external {
    bytes memory reason = abi.encodeWithSelector(Errors.Outbox__InvalidChainId.selector);
    checkRevertData(reason, reason);
    checkRevertData("", "");
    bytes memory long = new bytes(1000);
    for (uint256 i = 0; i < long.length; i++) {
      long[i] = bytes1(uint8(i + 1));
    }
    bytes memory prefix = new bytes(256);
    for (uint256 i = 0; i < prefix.length; i++) {
      prefix[i] = long[i];
    }
    checkRevertData(long, prefix);
    checkRevertData(prefix, prefix);
  }

  /// @dev A target cannot pass its error off as one of the executor
  function test_WrapsErrorsOfTheTargetThatLookLikeOurs() external {
    RelayCall memory relayCall = buildSimpleCall(address(target));
    bytes memory fake = alreadyExecuted(relayCall);
    checkRevertData(fake, fake);
  }

  function test_CanRetryAfterAFailure() external {
    ReentrantTarget flaky = new ReentrantTarget();
    RelayCall memory relayCall = buildSimpleCall(address(flaky));
    bytes memory code = address(flaky).code;
    vm.etch(address(flaky), hex"fe");
    expectError(relayCall, abi.encodeWithSelector(IRelayExecutor.TargetCallFailed.selector, ""));
    assertNoReceipt(relayCall);
    vm.etch(address(flaky), code);
    executor.execute(relayCall, payee);
    assertReceipt(relayCall, payee);
  }

  function test_IgnoresTheResultOfTheTarget() external {
    RelayCall memory relayCall = buildSimpleCall(address(new FalseReturner()));
    executor.execute(relayCall, payee);
    assertReceipt(relayCall, payee);
  }

  function test_RevertWhen_TheTargetExecutesARequest() external {
    ReentrantTarget reentrant = new ReentrantTarget();
    RelayCall memory outer = buildSimpleCall(address(reentrant));
    RelayTerms memory terms = defaultTerms();
    setTerms(outer, terms);
    RelayCall memory other = buildSimpleCall(address(target));

    // Both for its own request and for another one, whether valid or not.
    bytes[3] memory nested = [
      abi.encodeCall(IRelayExecutor.execute, (outer, payee)),
      abi.encodeCall(IRelayExecutor.execute, (other, payee)),
      abi.encodeCall(IRelayExecutor.execute, (other, address(0)))
    ];
    for (uint256 i = 0; i < nested.length; i++) {
      uint256 snapshot = vm.snapshotState();
      reentrant.setNested(nested[i]);
      executor.execute(outer, payee);
      assertFalse(reentrant.nestedSuccess());
      assertEq(reentrant.nestedResult(), abi.encodeWithSelector(RelayExecutor.RelayExecutor__AlreadyExecuting.selector));
      assertReceipt(outer, payee);
      assertNoReceipt(other);
      vm.revertToState(snapshot);
    }
  }

  function test_ExecutesSeveralRequestsInATransaction() external {
    RelayCall memory first = buildSimpleCall(address(target));
    RelayCall memory second = buildSimpleCall(address(target));
    Multicaller multicaller = new Multicaller();
    bytes[] memory calls = new bytes[](2);
    calls[0] = abi.encodeCall(IRelayExecutor.execute, (first, payee));
    calls[1] = abi.encodeCall(IRelayExecutor.execute, (second, address(this)));
    multicaller.run(address(executor), calls);
    assertReceipt(first, payee);
    assertReceipt(second, address(this));
  }

  /// @dev The test is one transaction, so the code of the target goes away at the end of it
  function test_ExecutesATargetThatDestroysItself() external {
    // Deploys a contract that only does `selfdestruct(msg.sender)`.
    bytes memory initCode = hex"6133ff5f526002601ef3";
    address destroyed;
    assembly {
      destroyed := create(0, add(initCode, 32), mload(initCode))
    }
    assertEq(destroyed.code, hex"33ff");
    RelayCall memory relayCall = buildSimpleCall(destroyed);
    executor.execute(relayCall, payee);
    assertReceipt(relayCall, payee);
  }

  function checkRevertData(bytes memory _revertData, bytes memory _expected) private {
    RelayCall memory relayCall = buildSimpleCall(address(new Reverter(_revertData)));
    expectError(relayCall, abi.encodeWithSelector(IRelayExecutor.TargetCallFailed.selector, _expected));
    assertNoReceipt(relayCall);
  }

  function expectError(RelayCall memory _relayCall, bytes memory _error) private {
    vm.expectRevert(_error);
    executor.execute(_relayCall, payee);
  }

  function expectPartialError(RelayCall memory _relayCall, bytes4 _selector) private {
    vm.expectPartialRevert(_selector);
    executor.execute(_relayCall, payee);
  }

  /// @dev Inserts a root with messages for the portal, whose contents are consecutive, and returns their witnesses
  function insertMessages(Portal _portal, uint256 _firstContent, uint256 _count)
    private
    returns (OutboxWitness[] memory witnesses)
  {
    require(_count <= 2, "one pair of leaves");
    bytes32[] memory leaves = new bytes32[](2);
    for (uint256 i = 0; i < _count; i++) {
      leaves[i] = Hash.sha256ToField(_portal.message(bytes32(_firstContent + i)));
    }
    witnesses = new OutboxWitness[](_count);
    bytes32 root = hashPair(leaves[0], leaves[1]);
    for (uint256 i = 0; i < _count; i++) {
      witnesses[i] = OutboxWitness({epoch: EPOCH, numCheckpointsInEpoch: 1, leafIndex: i, path: new bytes32[](6)});
      witnesses[i].path[0] = leaves[1 - i];
    }
    for (uint256 level = 1; level < 6; level++) {
      bytes32 sibling = Hash.sha256ToField(abi.encode("sibling", level));
      for (uint256 i = 0; i < _count; i++) {
        witnesses[i].path[level] = sibling;
      }
      root = hashPair(root, sibling);
    }
    vm.prank(address(rollup));
    IOutbox(address(outbox)).insert(Epoch.wrap(EPOCH), 1, root);
  }

  function alreadyExecuted(RelayCall memory _relayCall) private view returns (bytes memory) {
    return abi.encodeWithSelector(RelayExecutor.RelayExecutor__AlreadyExecuted.selector, requestId(_relayCall));
  }

  function payloadMismatch(bytes32 _expected, bytes32 _actual) private pure returns (bytes memory) {
    return abi.encodeWithSelector(RelayExecutor.RelayExecutor__PayloadHashMismatch.selector, _expected, _actual);
  }

  function hashPair(bytes32 _left, bytes32 _right) private pure returns (bytes32) {
    return Hash.sha256ToField(bytes.concat(_left, _right));
  }

  function checkNoReceipt(bytes32 _requestId) private view {
    (address storedPayee, uint96 gasPayment) = executor.getReceipt(_requestId);
    assertEq(storedPayee, address(0));
    assertEq(gasPayment, 0);
  }
}
