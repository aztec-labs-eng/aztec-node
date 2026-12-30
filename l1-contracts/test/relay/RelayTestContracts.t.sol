// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IRelayExecutor, RelayCall} from "@aztec-node/relay/interfaces/IRelayExecutor.sol";
import {ExecutionPayload, RelayContext, ResolvedMessage} from "@aztec-node/relay/interfaces/IRelayResolver.sol";
import {RelayTestAnswerLib} from "@aztec-node/relay/testing/RelayTestAnswerLib.sol";
import {RelayTestAnswers} from "@aztec-node/relay/testing/RelayTestAnswers.sol";
import {RelayTestPortal} from "@aztec-node/relay/testing/RelayTestPortal.sol";
import {RelayTestResolver} from "@aztec-node/relay/testing/RelayTestResolver.sol";
import {RelayTestSweep} from "@aztec-node/relay/testing/RelayTestSweep.sol";
import {OutboxWitness, RESOLVED_ARGS_FLAG, WITNESSES_FLAG} from "@aztec-node/relay/RelayTypes.sol";
import {IInbox} from "@aztec/core/interfaces/messagebridge/IInbox.sol";
import {Constants} from "@aztec/core/libraries/ConstantsGen.sol";
import {DataStructures} from "@aztec/core/libraries/DataStructures.sol";
import {Errors} from "@aztec/core/libraries/Errors.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {console} from "forge-std/console.sol";
import {VaultFixture} from "./VaultFixture.sol";

contract RelayTestContractsTest is VaultFixture {
  bytes32 private constant BRIDGE = bytes32(uint256(0xb41d6e));
  bytes32 private constant RUN = "run";
  bytes32 private constant EXIT = bytes32(uint256(5));
  bytes32 private constant QUESTION = bytes32(uint256(7));
  bytes32 private constant SCENARIO = "ok?00000000000000000000000000000";
  /// @dev The one that the bridge consumes deposits with. Its tests have the same value.
  bytes32 private constant SECRET_HASH = 0x1f8eff65d91ed781c2e7a28a2ff99b7f7506b7293121b5ffcf3cd339c84d2250;
  uint256 private constant AMOUNT = 1000;
  /// @dev Of the exit above with that amount
  bytes32 private constant EXIT_CONTENT = 0x001a9bcaec971b7254244e5a18102bce56b7842b5cfc0193db93bd3da6c01e96;
  uint256 private constant PATH_LENGTH = 12;

  address private operator = makeAddr("operator");
  address private recipient = makeAddr("recipient");
  address private stranger = makeAddr("stranger");
  RelayTestSweep private sweep;
  RelayTestPortal private portal;
  RelayTestAnswers private answers = new RelayTestAnswers();
  RelayTestResolver private resolver = new RelayTestResolver("https://gateway.test/");

  function setUp() external {
    deployVault();
    sweep = new RelayTestSweep(token, operator, recipient);
    portal = new RelayTestPortal(token, recipient, operator, rollup);
    token.mint(operator, 100 * AMOUNT);
    token.mint(stranger, 100 * AMOUNT);
    address[2] memory owners = [operator, stranger];
    for (uint256 i = 0; i < owners.length; i++) {
      vm.startPrank(owners[i]);
      token.approve(address(sweep), type(uint256).max);
      token.approve(address(portal), type(uint256).max);
      vm.stopPrank();
    }
  }

  function test_Sweep_WaitsForTheDepositAndPaysOnce() external {
    RelayCall memory relayCall = buildSweep(RUN, AMOUNT);
    expectTargetError(relayCall, notFunded(RUN, 0, AMOUNT));

    depositToRun(RUN, AMOUNT - 1);
    expectTargetError(relayCall, notFunded(RUN, AMOUNT - 1, AMOUNT));
    assertEq(token.balanceOf(recipient), 0);

    depositToRun(RUN, 3);
    executor.execute(relayCall, payee);
    assertReceipt(relayCall, payee);
    assertEq(token.balanceOf(recipient), AMOUNT + 2, "all the tokens of the run");
    assertEq(token.balanceOf(address(sweep)), 0);

    expectTargetError(buildSweep(RUN, 0), alreadySwept(RUN));
    vm.prank(operator);
    vm.expectRevert(alreadySwept(RUN));
    sweep.deposit(RUN, AMOUNT);
    assertEq(token.balanceOf(operator), 99 * AMOUNT - 2, "nothing else was taken");
  }

  function test_Sweep_KeepsRunsApart() external {
    depositToRun(RUN, AMOUNT);
    expectTargetError(buildSweep("other", 1), notFunded("other", 0, 1));
    depositToRun("other", 7);
    executor.execute(buildSweep("other", 7), payee);
    assertEq(token.balanceOf(recipient), 7);
    (uint256 balance, bool isSwept) = sweep.getRun(RUN);
    assertEq(balance, AMOUNT);
    assertFalse(isSwept);
  }

  function test_Sweep_NobodyElseCanEndARun() external {
    vm.startPrank(stranger);
    vm.expectRevert(abi.encodeWithSelector(RelayTestSweep.RelayTestSweep__NotDepositor.selector, stranger));
    sweep.deposit(RUN, 1);
    vm.expectRevert(notFunded(RUN, 0, 0));
    sweep.sweep(RUN, 0);
    vm.stopPrank();

    depositToRun(RUN, AMOUNT);
    vm.prank(stranger);
    sweep.sweep(RUN, 1);
    assertEq(token.balanceOf(recipient), AMOUNT, "a stranger can only pay the recipient");
    assertEq(token.balanceOf(stranger), 100 * AMOUNT);
  }

  function test_Portal_OnlyTheInitializerSetsTheBridgeOnce() external {
    vm.prank(stranger);
    vm.expectRevert(abi.encodeWithSelector(RelayTestPortal.RelayTestPortal__NotInitializer.selector, stranger));
    portal.initialize(BRIDGE);

    vm.startPrank(operator);
    bytes32[2] memory invalid = [bytes32(0), bytes32(Constants.P)];
    for (uint256 i = 0; i < invalid.length; i++) {
      vm.expectRevert(abi.encodeWithSelector(RelayTestPortal.RelayTestPortal__InvalidBridge.selector, invalid[i]));
      portal.initialize(invalid[i]);
    }
    portal.initialize(BRIDGE);
    vm.expectRevert(RelayTestPortal.RelayTestPortal__AlreadyInitialized.selector);
    portal.initialize(BRIDGE);
    assertEq(portal.l2Bridge(), BRIDGE);
  }

  function test_Portal_DoesNothingBeforeItHasABridge() external {
    vm.expectRevert(RelayTestPortal.RelayTestPortal__NotInitialized.selector);
    vm.prank(operator);
    portal.deposit(AMOUNT);

    token.mint(address(portal), AMOUNT);
    // With an exit of the bridge that the zero address would be.
    OutboxWitness[] memory witnesses = proveExit(0, EXIT, AMOUNT);
    vm.expectRevert(RelayTestPortal.RelayTestPortal__NotInitialized.selector);
    portal.exit(EXIT, AMOUNT, witnesses);
  }

  function test_Portal_DepositsForTheBridge() external {
    initializePortal();
    DataStructures.L1ToL2Msg memory message = DataStructures.L1ToL2Msg({
      sender: DataStructures.L1Actor({actor: address(portal), chainId: block.chainid}),
      recipient: DataStructures.L2Actor({actor: BRIDGE, version: ROLLUP_VERSION}),
      content: portal.computeDepositContent(AMOUNT),
      secretHash: SECRET_HASH,
      index: 0
    });
    vm.expectEmit(true, false, false, false, address(inbox));
    emit IInbox.MessageSent(Hash.sha256ToField(message), 0, 0, message);
    vm.prank(operator);
    portal.deposit(AMOUNT);
    assertEq(token.balanceOf(address(portal)), AMOUNT);
    assertEq(token.balanceOf(operator), 99 * AMOUNT);

    uint256[2] memory invalid = [uint256(0), uint256(type(uint128).max) + 1];
    for (uint256 i = 0; i < invalid.length; i++) {
      vm.expectRevert(abi.encodeWithSelector(RelayTestPortal.RelayTestPortal__InvalidAmount.selector, invalid[i]));
      vm.prank(operator);
      portal.deposit(invalid[i]);
    }
  }

  /// @dev The tests of the bridge on L2 have the same values
  function test_Portal_ContentsMatchTheOnesOfTheBridge() external view {
    assertEq(portal.computeExitContent(EXIT, AMOUNT), EXIT_CONTENT);
  }

  function test_Portal_ReleasesAnExitOnceForARelayRequest() external {
    initializePortal();
    vm.prank(operator);
    portal.deposit(3 * AMOUNT);
    OutboxWitness[] memory witnesses = proveExit(BRIDGE, EXIT, AMOUNT);
    RelayCall memory first = buildExit(EXIT, AMOUNT, witnesses);
    RelayCall memory second = buildExit(EXIT, AMOUNT, witnesses);

    executor.execute(first, payee);
    assertReceipt(first, payee);
    assertEq(token.balanceOf(recipient), AMOUNT);
    assertEq(token.balanceOf(address(portal)), 2 * AMOUNT);

    uint256 leafId = (1 << PATH_LENGTH) + witnesses[0].leafIndex;
    bytes memory consumed = abi.encodeWithSelector(Errors.Outbox__AlreadyNullified.selector, witnesses[0].epoch, leafId);
    expectTargetError(second, consumed);
    vm.expectRevert(consumed);
    portal.exit(EXIT, AMOUNT, witnesses);
    assertEq(token.balanceOf(recipient), AMOUNT, "released once");
  }

  function test_Portal_AnyoneCanFinishAnExitForTheRecipient() external {
    initializePortal();
    token.mint(address(portal), AMOUNT);
    OutboxWitness[] memory witnesses = proveExit(BRIDGE, EXIT, AMOUNT);
    vm.prank(stranger);
    portal.exit(EXIT, AMOUNT, witnesses);
    assertEq(token.balanceOf(recipient), AMOUNT);
    assertEq(token.balanceOf(stranger), 100 * AMOUNT);
  }

  function test_Portal_RejectsWhatTheBridgeDidNotSend() external {
    initializePortal();
    token.mint(address(portal), 10 * AMOUNT);
    OutboxWitness[] memory witnesses = proveExit(BRIDGE, EXIT, AMOUNT);
    vm.expectPartialRevert(Errors.MerkleLib__InvalidRoot.selector);
    portal.exit(EXIT, AMOUNT + 1, witnesses);
    vm.expectPartialRevert(Errors.MerkleLib__InvalidRoot.selector);
    portal.exit(bytes32(uint256(EXIT) + 1), AMOUNT, witnesses);

    OutboxWitness[] memory ofAnother = proveExit(bytes32(uint256(BRIDGE) + 1), EXIT, AMOUNT);
    vm.expectPartialRevert(Errors.MerkleLib__InvalidRoot.selector);
    portal.exit(EXIT, AMOUNT, ofAnother);

    vm.expectRevert(abi.encodeWithSelector(RelayTestPortal.RelayTestPortal__ExpectedOneWitness.selector, 0));
    portal.exit(EXIT, AMOUNT, new OutboxWitness[](0));
    assertEq(token.balanceOf(recipient), 0);
  }

  function test_Answers_TakeOnlyTheRightOne() external {
    RelayCall memory relayCall = buildAnswer();
    relayCall.relayerResolvedArgs = abi.encode(RelayTestAnswerLib.computeAnswer(QUESTION));
    vm.expectEmit(address(answers));
    emit RelayTestAnswers.Answered(QUESTION, address(executor), SCENARIO);
    executor.execute(relayCall, payee);
    assertReceipt(relayCall, payee);

    bytes[4] memory wrong = [
      bytes(""),
      abi.encode(QUESTION),
      abi.encode(RelayTestAnswerLib.computeAnswer(SCENARIO)),
      abi.encode(RelayTestAnswerLib.computeAnswer(QUESTION), 0)
    ];
    for (uint256 i = 0; i < wrong.length; i++) {
      RelayCall memory other = buildAnswer();
      other.relayerResolvedArgs = wrong[i];
      expectPartialError(other, IRelayExecutor.TargetCallFailed.selector);
    }
  }

  function test_Answers_StayAvailableAfterAStrangerAnswers() external {
    bytes memory answer = abi.encode(RelayTestAnswerLib.computeAnswer(QUESTION));
    vm.prank(stranger);
    answers.answer(QUESTION, SCENARIO, answer);
    RelayCall memory relayCall = buildAnswer();
    relayCall.relayerResolvedArgs = answer;
    executor.execute(relayCall, payee);
    assertReceipt(relayCall, payee);
  }

  function test_Resolver_AsksItsGatewayAndChecksTheAnswer() external {
    ExecutionPayload memory payload;
    payload.fixedArgs = answerArgs();
    RelayContext memory context;
    bytes memory query =
      abi.encodeCall(resolver.resolveRelayRequestExtraArgs, (payload, context, new ResolvedMessage[](0)));
    string[] memory urls = new string[](1);
    urls[0] = "https://gateway.test/ok?00000000000000000000000000000";
    vm.expectRevert(
      abi.encodeWithSelector(
        RelayTestResolver.OffchainLookup.selector,
        address(resolver),
        urls,
        query,
        RelayTestResolver.resolveCallback.selector,
        abi.encode(QUESTION)
      )
    );
    resolver.resolveRelayRequestExtraArgs(payload, context, new ResolvedMessage[](0));

    bytes memory answer = abi.encode(RelayTestAnswerLib.computeAnswer(QUESTION));
    assertEq(resolver.resolveCallback(answer, abi.encode(QUESTION)), answer);
    vm.expectPartialRevert(RelayTestAnswerLib.RelayTestAnswer__WrongAnswer.selector);
    resolver.resolveCallback(answer, abi.encode(SCENARIO));
  }

  function test_Resolver_NeedsAUrlThatRequestsCannotExtend() external {
    string[2] memory invalid = ["", "https://gateway.test"];
    for (uint256 i = 0; i < invalid.length; i++) {
      vm.expectRevert(abi.encodeWithSelector(RelayTestResolver.RelayTestResolver__InvalidGateway.selector, invalid[i]));
      new RelayTestResolver(invalid[i]);
    }
  }

  /// @dev Run it with -vv. These are the amounts that requests give to the calls, for the costs of both Osaka and
  /// Amsterdam, with a recipient that has no tokens and the longest path of a message.
  /// forge-config: default.isolate = true
  /// forge-config: amsterdam.isolate = true
  function test_Calls_FitInTheGasThatRequestsGiveThem() external {
    initializePortal();
    token.mint(address(portal), 2 * AMOUNT);
    depositToRun(RUN, AMOUNT);
    OutboxWitness[] memory witnesses = proveExit(BRIDGE, EXIT, AMOUNT, 28);
    bytes memory answer = abi.encode(RelayTestAnswerLib.computeAnswer(QUESTION));

    checkGas("sweep", address(sweep), abi.encodeCall(sweep.sweep, (RUN, AMOUNT)), 350_000);
    checkGas("exit", address(portal), abi.encodeCall(portal.exit, (EXIT, AMOUNT, witnesses)), 400_000);
    checkGas("answer", address(answers), abi.encodeCall(answers.answer, (QUESTION, SCENARIO, answer)), 50_000);
  }

  function initializePortal() private {
    vm.prank(operator);
    portal.initialize(BRIDGE);
  }

  function depositToRun(bytes32 _runId, uint256 _amount) private {
    vm.prank(operator);
    sweep.deposit(_runId, _amount);
  }

  function proveExit(bytes32 _bridge, bytes32 _exitId, uint256 _amount) private returns (OutboxWitness[] memory) {
    return proveExit(_bridge, _exitId, _amount, PATH_LENGTH);
  }

  function proveExit(bytes32 _bridge, bytes32 _exitId, uint256 _amount, uint256 _pathLength)
    private
    returns (OutboxWitness[] memory witnesses)
  {
    DataStructures.L2ToL1Msg memory message = DataStructures.L2ToL1Msg({
      sender: DataStructures.L2Actor({actor: _bridge, version: ROLLUP_VERSION}),
      recipient: DataStructures.L1Actor({actor: address(portal), chainId: block.chainid}),
      content: portal.computeExitContent(_exitId, _amount)
    });
    witnesses = new OutboxWitness[](1);
    witnesses[0] = proveMessage(Hash.sha256ToField(message), _pathLength);
  }

  function buildSweep(bytes32 _runId, uint256 _minimum) private returns (RelayCall memory) {
    return buildCall(address(sweep), RelayTestSweep.sweep.selector, 0, 0, abi.encode(_runId, _minimum));
  }

  function buildExit(bytes32 _exitId, uint256 _amount, OutboxWitness[] memory _witnesses)
    private
    returns (RelayCall memory relayCall)
  {
    // The last word is the offset of the witnesses, which the executor appends.
    bytes memory fixedArgs = abi.encode(_exitId, _amount, 96);
    relayCall = buildCall(address(portal), RelayTestPortal.exit.selector, WITNESSES_FLAG, 1, fixedArgs);
    relayCall.packedWitnesses = packWitnesses(_witnesses);
  }

  function buildAnswer() private returns (RelayCall memory) {
    return buildCall(address(answers), RelayTestAnswers.answer.selector, RESOLVED_ARGS_FLAG, 0, answerArgs());
  }

  /// @dev Makes the call in a transaction of its own, the cost of which is part of the measure, and undoes it
  function checkGas(string memory _name, address _target, bytes memory _data, uint256 _maxGas) private {
    uint256 snapshot = vm.snapshotState();
    uint256 gasUsed = gasleft();
    (bool success,) = _target.call(_data);
    gasUsed -= gasleft();
    assertTrue(success, _name);
    console.log("%s: %d of gas", _name, gasUsed);
    assertLt(gasUsed, _maxGas, _name);
    vm.revertToState(snapshot);
  }

  function expectTargetError(RelayCall memory _relayCall, bytes memory _reason) private {
    expectError(_relayCall, abi.encodeWithSelector(IRelayExecutor.TargetCallFailed.selector, _reason));
    assertNoReceipt(_relayCall);
  }

  function answerArgs() private pure returns (bytes memory) {
    return abi.encode(QUESTION, SCENARIO, 96);
  }

  function notFunded(bytes32 _runId, uint256 _balance, uint256 _minimum) private pure returns (bytes memory) {
    return abi.encodeWithSelector(RelayTestSweep.RelayTestSweep__NotFunded.selector, _runId, _balance, _minimum);
  }

  function alreadySwept(bytes32 _runId) private pure returns (bytes memory) {
    return abi.encodeWithSelector(RelayTestSweep.RelayTestSweep__AlreadySwept.selector, _runId);
  }
}
