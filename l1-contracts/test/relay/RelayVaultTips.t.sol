// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {RelayVault} from "@aztec-node/relay/RelayVault.sol";
import {IAztecOutbox} from "@aztec-node/relay/interfaces/IAztecOutbox.sol";
import {IAztecRollup} from "@aztec-node/relay/interfaces/IAztecRollup.sol";
import {IRelayExecutor, RelayCall} from "@aztec-node/relay/interfaces/IRelayExecutor.sol";
import {IRelayVault, RelayTipKind, Settlement} from "@aztec-node/relay/interfaces/IRelayVault.sol";
import {ProofObservationLib} from "@aztec-node/relay/libraries/ProofObservationLib.sol";
import {RelayTerms} from "@aztec-node/relay/libraries/RelayRequestLib.sol";
import {OutboxWitness} from "@aztec-node/relay/RelayTypes.sol";
import {Vm} from "forge-std/Vm.sol";
import {RelayFixtures} from "./RelayFixtures.sol";
import {FailingTarget} from "./RelayVaultHandler.sol";
import {RelayVaultSettleBase} from "./RelayVaultSettle.t.sol";

/// @notice Runs the code of the rollup, and takes gas in one of its functions first
contract SlowRollup {
  address private immutable IMPLEMENTATION;
  bytes4 private immutable SLOW_FUNCTION;
  uint256 private immutable GAS_TO_TAKE;

  constructor(address _implementation, bytes4 _slowFunction, uint256 _gasToTake) {
    IMPLEMENTATION = _implementation;
    SLOW_FUNCTION = _slowFunction;
    GAS_TO_TAKE = _gasToTake;
  }

  fallback(bytes calldata _data) external returns (bytes memory) {
    uint256 gasAtStart = gasleft();
    while (msg.sig == SLOW_FUNCTION && gasAtStart - gasleft() < GAS_TO_TAKE) {}
    (bool success, bytes memory result) = IMPLEMENTATION.delegatecall(_data);
    require(success, "failed");
    return result;
  }
}

/// @notice Puts requests in checkpoints of the first epoch of the rollup, whose numbers start at one
abstract contract RelayVaultTipsBase is RelayVaultSettleBase {
  address internal prover = makeAddr("prover");

  bytes32[32] private leaves;
  uint256 private checkpoints;

  /// @dev Terms with a relay tip of 100 and a latency tip of 1000
  function tippedTerms() internal view returns (RelayTerms memory terms) {
    terms = fakeTerms();
    terms.deadline = uint40(block.timestamp + 1 days);
    terms.latencyTip = 1000;
    terms.latencyDeadline = uint40(block.timestamp + 6 hours);
  }

  function proofOnlyTerms() internal view returns (RelayTerms memory terms) {
    terms.latencyTip = 1000;
    terms.latencyDeadline = uint40(block.timestamp + 6 hours);
  }

  function makeProofOnly(RelayTerms memory _terms) internal returns (RelayCall memory relayCall) {
    relayCall = makeRequest(APP, _terms);
    relayCall.request.payloadHash = 0;
  }

  /// @dev Adds a checkpoint with the message of a request
  function include(RelayCall memory _relayCall) internal {
    leaves[checkpoints] = requestMessageHash(_relayCall);
    propose(0, checkpoints + 1, 1);
    checkpoints++;
  }

  /// @dev Proves the checkpoints up to the last one
  function proveAll(address _prover) internal {
    proveFirst(checkpoints, _prover);
  }

  function proveFirst(uint256 _count, address _prover) internal {
    (bytes32 root,) = buildEpoch(0, leaves, _count);
    prove(1, _count, _prover, root);
  }

  /// @dev The settlement of the request in a checkpoint, given its position
  function itemAt(RelayCall memory _relayCall, uint256 _index) internal view returns (Settlement memory) {
    (, OutboxWitness[] memory witnesses) = buildEpoch(0, leaves, checkpoints);
    return Settlement({request: _relayCall.request, paymentWitness: witnesses[_index]});
  }

  /// @dev Makes the proven tip leave the epoch of the requests
  function proveNextEpoch() internal returns (uint256 last) {
    last = propose(1, 0, 1);
    prove(last, last, address(99));
  }

  function countEvents(bytes32 _topic) internal returns (uint256 count) {
    Vm.Log[] memory logs = vm.getRecordedLogs();
    for (uint256 i = 0; i < logs.length; i++) {
      if (logs[i].topics[0] == _topic) count++;
    }
  }

  function schedule(uint40 _effectiveAt, uint16 _bps, address _recipient) internal {
    vm.prank(governance);
    relayVault.scheduleFeePolicy(_effectiveAt, _bps, _recipient);
  }
}

contract RelayVaultLatencyTest is RelayVaultTipsBase {
  function test_PaysTheProverAndTheRelayer() external {
    RelayTerms memory terms = tippedTerms();
    RelayCall memory relayCall = makeRequest(APP, terms);
    setReceipt(relayCall, alice, 700);
    include(relayCall);
    proveAll(prover);
    relayVault.recordProvenCheckpoint();
    vm.warp(block.timestamp + 30 days);

    Settlement memory item = itemAt(relayCall, 0);
    vm.expectEmit(vault);
    emit IRelayVault.LatencyTipAccrued(requestId(relayCall), prover, 1000);
    expectSettled(item, alice, 700, 100, 300);
    settle(item);
    assertEq(token.balanceOf(alice), 800);
    assertEq(token.balanceOf(prover), 0);
    assertEq(relayVault.claimable(prover), 1000);
    assertEq(relayVault.pendingCredits(APP), 300);

    relayVault.collect(prover);
    assertEq(token.balanceOf(prover), 1000);
  }

  function test_PaysTheProverIfTheExecutionNeverHappened() external {
    RelayTerms memory terms = tippedTerms();
    RelayCall memory relayCall = makeRequest(APP, terms);
    include(relayCall);
    proveAll(prover);
    relayVault.recordProvenCheckpoint();
    Settlement memory item = itemAt(relayCall, 0);
    expectPending(relayCall, item, terms.deadline);

    vm.warp(terms.deadline + 1);
    expectSettled(item, address(0), 0, 0, 1100);
    settle(item);
    assertEq(relayVault.claimable(prover), 1000);
    assertEq(relayVault.pendingCredits(APP), 1100);
  }

  /// @dev At once, and without the executor, which here fails
  function test_SettlesARequestForAProofOnly() external {
    RelayCall memory relayCall = makeProofOnly(proofOnlyTerms());
    include(relayCall);
    proveAll(prover);
    vm.mockCallRevert(address(executor), abi.encodePacked(IRelayExecutor.getReceipt.selector), "broken");
    Settlement memory item = itemAt(relayCall, 0);
    expectSettled(item, address(0), 0, 0, 0);
    settle(item);
    assertEq(relayVault.claimable(prover), 1000);
    assertEq(relayVault.pendingCredits(APP), 0);
  }

  function test_RecordsTheProofItselfUntilTheDeadline() external {
    RelayTerms memory terms = proofOnlyTerms();
    RelayCall memory relayCall = makeProofOnly(terms);
    include(relayCall);
    proveAll(prover);
    vm.warp(terms.latencyDeadline);
    settle(itemAt(relayCall, 0));
    assertEq(relayVault.claimable(prover), 1000);
    (uint256 checkpoint, uint256 time) = relayVault.getProofObservation(0, 0);
    assertEq(checkpoint, 1);
    assertEq(time, terms.latencyDeadline);
  }

  function test_ReturnsTheTipOfAProofObservedLate() external {
    RelayTerms memory terms = proofOnlyTerms();
    RelayCall memory relayCall = makeProofOnly(terms);
    include(relayCall);
    proveAll(prover);
    vm.warp(terms.latencyDeadline + 1);
    relayVault.recordProvenCheckpoint();
    settle(itemAt(relayCall, 0));
    assertEq(relayVault.claimable(prover), 0);
    assertEq(relayVault.pendingCredits(APP), 1000);
  }

  function test_AFailedBatchKeepsNoObservation() external {
    RelayCall memory relayCall = makeProofOnly(proofOnlyTerms());
    include(relayCall);
    proveAll(prover);
    Settlement[] memory items = new Settlement[](2);
    items[0] = itemAt(relayCall, 0);
    items[1] = prove(makeRequest(APP, fakeTerms()));
    vm.expectPartialRevert(RelayVault.RelayVault__OutcomePending.selector);
    relayVault.settle(items);
    (uint256 checkpoint,) = relayVault.getProofObservation(0, 0);
    assertEq(checkpoint, 0);
    assertFalse(isConsumed(items[0]));
  }

  function test_PaysTheFirstProverOfEachCheckpoint() external {
    RelayCall memory first = makeProofOnly(proofOnlyTerms());
    include(first);
    proveAll(prover);
    RelayCall memory second = makeProofOnly(proofOnlyTerms());
    include(second);
    proveAll(bob);

    Settlement[] memory items = new Settlement[](2);
    items[0] = itemAt(first, 0);
    items[1] = itemAt(second, 1);
    relayVault.settle(items);
    assertEq(relayVault.claimable(prover), 1000);
    assertEq(relayVault.claimable(bob), 1000);
  }

  /// @dev Then the index of a message is not the index of its checkpoint
  function test_PaysTheFirstProverOfCheckpointsWithTwoMessages() external {
    bytes32[32] memory roots;
    RelayCall[] memory calls = new RelayCall[](4);
    for (uint256 i = 0; i < 2; i++) {
      calls[2 * i] = makeProofOnly(proofOnlyTerms());
      calls[2 * i + 1] = makeProofOnly(proofOnlyTerms());
      roots[i] = hashPair(requestMessageHash(calls[2 * i]), requestMessageHash(calls[2 * i + 1]));
      propose(0, i + 1, 1);
      (bytes32 root,) = buildEpoch(0, roots, i + 1);
      prove(1, i + 1, i == 0 ? prover : bob, root);
    }

    (, OutboxWitness[] memory witnesses) = buildEpoch(0, roots, 2);
    Settlement[] memory items = new Settlement[](4);
    for (uint256 i = 0; i < 4; i++) {
      OutboxWitness memory witness = witnesses[i / 2];
      bytes32[] memory path = new bytes32[](6);
      path[0] = requestMessageHash(calls[i ^ 1]);
      for (uint256 j = 0; j < 5; j++) {
        path[j + 1] = witness.path[j];
      }
      items[i] = Settlement({
        request: calls[i].request,
        paymentWitness: OutboxWitness({epoch: 0, numCheckpointsInEpoch: 2, leafIndex: i, path: path})
      });
    }
    relayVault.settle(items);
    assertEq(relayVault.claimable(prover), 2000);
    assertEq(relayVault.claimable(bob), 2000);
  }

  function test_ReturnsTheTipWithoutAFeeIfTheProverIsZero() external {
    checkProverWithoutTip(address(0));
  }

  function test_ReturnsTheTipWithoutAFeeIfTheProverIsTheVault() external {
    checkProverWithoutTip(vault);
  }

  function checkProverWithoutTip(address _prover) private {
    schedule(uint40(block.timestamp + 8 days), 1000, bob);
    RelayTerms memory terms = proofOnlyTerms();
    terms.latencyDeadline = uint40(block.timestamp + 9 days);
    RelayCall memory relayCall = makeProofOnly(terms);
    include(relayCall);
    proveAll(_prover);
    vm.recordLogs();
    settle(itemAt(relayCall, 0));
    assertEq(countEvents(IRelayVault.LatencyTipAccrued.selector), 0);
    assertEq(relayVault.claimable(_prover), 0);
    assertEq(relayVault.claimable(bob), 0);
    assertEq(relayVault.pendingCredits(APP), 1000);
  }
}

/// @notice Tips of proofs that nobody recorded in time, and of those next to them that can still be recorded
contract RelayVaultLostTipsTest is RelayVaultTipsBase {
  function test_ReturnsALostTipAtOnce() external {
    RelayCall memory relayCall = makeExecutedWithTip();
    include(relayCall);
    proveAll(prover);
    proveNextEpoch();
    checkLost(itemAt(relayCall, 0));
  }

  function test_ReturnsALostTipAtItsDeadline() external {
    RelayCall memory relayCall = makeExecutedWithTip();
    uint40 deadline = tippedTerms().latencyDeadline;
    include(relayCall);
    proveAll(prover);
    proveNextEpoch();
    vm.warp(deadline);
    checkLost(itemAt(relayCall, 0));
  }

  function test_ReturnsALostTipOfARequestForAProofOnly() external {
    RelayCall memory relayCall = makeProofOnly(proofOnlyTerms());
    include(relayCall);
    proveAll(prover);
    proveNextEpoch();
    vm.recordLogs();
    settle(itemAt(relayCall, 0));
    assertEq(countEvents(IRelayVault.LatencyTipAccrued.selector), 0);
    assertEq(relayVault.claimable(prover), 0);
    assertEq(relayVault.pendingCredits(APP), 1000);
  }

  function test_ALostTipPaysNoFee() external {
    schedule(uint40(block.timestamp + 8 days), 1000, bob);
    RelayTerms memory terms = tippedTerms();
    terms.deadline = uint40(block.timestamp + 9 days);
    terms.latencyDeadline = terms.deadline;
    RelayCall memory relayCall = makeRequest(APP, terms);
    setReceipt(relayCall, alice, 700);
    include(relayCall);
    proveAll(prover);
    proveNextEpoch();
    settle(itemAt(relayCall, 0));
    assertEq(token.balanceOf(alice), 790);
    assertEq(relayVault.claimable(bob), 10, "only the fee of the relay tip");
    assertEq(relayVault.pendingCredits(APP), 300 + 1000);
  }

  /// @dev What makes it right to return the tip: from then on, no call can observe the proof
  function test_NobodyCanObserveTheProofOfALostTip() external {
    RelayCall memory first = makeProofOnly(proofOnlyTerms());
    include(first);
    RelayCall memory second = makeProofOnly(proofOnlyTerms());
    include(second);
    proveAll(prover);
    proveNextEpoch();
    settle(itemAt(first, 0));

    relayVault.recordProvenCheckpoint();
    for (uint256 count = 0; count <= type(uint8).max; count++) {
      // forge-lint: disable-next-line(unsafe-typecast)
      relayVault.recordProvenCheckpoint(uint8(count));
    }
    settle(itemAt(second, 1));
    for (uint256 i = 0; i < 32; i++) {
      (uint256 checkpoint,) = relayVault.getProofObservation(0, i);
      assertEq(checkpoint, 0);
    }
    assertEq(relayVault.claimable(prover), 0);
    assertEq(relayVault.pendingCredits(APP), 2000);
  }

  function test_PaysATimelyObservationAfterTheTipLeavesItsEpoch() external {
    RelayCall memory relayCall = makeProofOnly(proofOnlyTerms());
    include(relayCall);
    proveAll(prover);
    relayVault.recordProvenCheckpoint();
    proveNextEpoch();
    settle(itemAt(relayCall, 0));
    assertEq(relayVault.claimable(prover), 1000);
  }

  /// @dev One observation of any part of an epoch is enough to observe the rest of it later
  function test_PaysTheRestOfAnEpochWithAnObservation() external {
    RelayCall memory second = preparePartialEpoch();
    vm.expectEmit(vault);
    emit IRelayVault.ProofObserved(0, 2, 2, uint40(block.timestamp));
    settle(itemAt(second, 1));
    assertEq(relayVault.claimable(bob), 1000);
    assertEq(relayVault.claimable(prover), 0);
    assertEq(relayVault.pendingCredits(APP), 0);
  }

  function test_SettlesLostAndEarnedTipsTogether() external {
    RelayCall memory lost = makeProofOnly(proofOnlyTerms());
    include(lost);
    proveAll(prover);
    RelayCall memory current = makeProofOnly(proofOnlyTerms());
    bytes32[32] memory nextLeaves;
    nextLeaves[0] = requestMessageHash(current);
    uint256 checkpoint = propose(1, 0, 1);
    (bytes32 root, OutboxWitness[] memory witnesses) = buildEpoch(1, nextLeaves, 1);
    prove(checkpoint, checkpoint, bob, root);

    Settlement[] memory items = new Settlement[](2);
    items[0] = Settlement({request: current.request, paymentWitness: witnesses[0]});
    items[1] = itemAt(lost, 0);
    relayVault.settle(items);
    assertEq(relayVault.claimable(bob), 1000);
    assertEq(relayVault.claimable(prover), 0);
    assertEq(relayVault.pendingCredits(APP), 1000);
  }

  function test_AFailedBatchSettlesNoLostTip() external {
    RelayCall memory relayCall = makeProofOnly(proofOnlyTerms());
    include(relayCall);
    proveAll(prover);
    proveNextEpoch();
    Settlement[] memory items = new Settlement[](2);
    items[0] = itemAt(relayCall, 0);
    items[1] = prove(makeRequest(APP, fakeTerms()));
    vm.expectPartialRevert(RelayVault.RelayVault__OutcomePending.selector);
    relayVault.settle(items);
    assertFalse(isConsumed(items[0]));
    assertEq(relayVault.pendingCredits(APP), 0);
  }

  function test_AFailedReadSettlesNothing() external {
    RelayCall memory relayCall = makeProofOnly(proofOnlyTerms());
    include(relayCall);
    proveAll(prover);
    uint256 snapshot = vm.snapshotState();
    // There is no root for this count, so it has to read all the roots.
    Settlement memory item = itemAt(relayCall, 0);
    checkFailedRead(item, address(rollup), abi.encodeCall(IAztecRollup.getProvenCheckpointNumber, ()));
    checkFailedRead(item, address(rollup), abi.encodeCall(IAztecRollup.getEpochForCheckpoint, (1)));
    checkFailedRead(item, address(rollup), abi.encodeCall(IAztecRollup.getFirstProvenBy, (1)));
    settle(item);
    assertEq(relayVault.claimable(prover), 1000);

    vm.revertToState(snapshot);
    uint256 last = proveNextEpoch();
    checkFailedRead(item, address(rollup), abi.encodeCall(IAztecRollup.getProvenCheckpointNumber, ()));
    checkFailedRead(item, address(rollup), abi.encodeCall(IAztecRollup.getEpochForCheckpoint, (last)));

    vm.revertToState(snapshot);
    RelayCall memory second = preparePartialEpoch();
    item = itemAt(second, 1);
    checkFailedRead(item, address(outbox), abi.encodeCall(IAztecOutbox.getRoots, (0)));
    checkFailedRead(item, address(rollup), abi.encodeCall(IAztecRollup.getFirstProvenBy, (2)));
  }

  /// @dev None of these can happen, so none may cost a prover its tip
  function test_AStateThatMakesNoSenseSettlesNothing() external {
    RelayCall memory relayCall = makeProofOnly(proofOnlyTerms());
    include(relayCall);
    proveAll(prover);
    proveNextEpoch();
    Settlement memory item = itemAt(relayCall, 0);
    bytes memory unresolved = abi.encodeWithSelector(ProofObservationLib.ProofObservation__Unresolved.selector, 0, 0);

    vm.mockCall(address(rollup), abi.encodeCall(IAztecRollup.getProvenCheckpointNumber, ()), abi.encode(0));
    expectSettleError(item, unresolved);
    vm.clearMockedCalls();

    // The proven tip is in the epoch of the request, which has no roots.
    bytes32[32] memory noRoots;
    vm.mockCall(address(rollup), abi.encodePacked(IAztecRollup.getEpochForCheckpoint.selector), abi.encode(0));
    vm.mockCall(address(outbox), abi.encodePacked(IAztecOutbox.getRootData.selector), abi.encode(0));
    vm.mockCall(address(outbox), abi.encodeCall(IAztecOutbox.getRoots, (0)), abi.encode(noRoots));
    expectSettleError(item, unresolved);
    vm.clearMockedCalls();
    assertFalse(isConsumed(item));
  }

  /// @dev The caller chooses the gas, and with it which of the reads fail
  function test_NoGasLimitReturnsATipThatCanBeEarned() external {
    RelayCall memory relayCall = makeProofOnly(proofOnlyTerms());
    include(relayCall);
    proveAll(prover);
    uint256 snapshot = vm.snapshotState();
    sweepGas(itemAt(relayCall, 0), prover, 20_000, 700_000, 2000);

    vm.revertToState(snapshot);
    RelayCall memory second = preparePartialEpoch();
    sweepGas(itemAt(second, 1), bob, 20_000, 700_000, 2000);
  }

  /// @dev A read that takes most of the gas fails with some left, with which the settlement could go on
  function test_NoGasLimitReturnsATipThatCanBeEarnedIfTheRollupIsSlow() external {
    RelayCall memory relayCall = makeProofOnly(proofOnlyTerms());
    include(relayCall);
    proveAll(prover);
    bytes4[3] memory slowReads = [
      IAztecRollup.getProvenCheckpointNumber.selector,
      IAztecRollup.getEpochForCheckpoint.selector,
      IAztecRollup.getFirstProvenBy.selector
    ];
    bytes memory code = address(rollup).code;
    for (uint256 i = 0; i < slowReads.length; i++) {
      address implementation = makeAddr("implementation");
      vm.etch(implementation, code);
      vm.etch(address(rollup), address(new SlowRollup(implementation, slowReads[i], 8_000_000)).code);
      sweepGas(itemAt(relayCall, 0), prover, 7_600_000, 9_000_000, 100_000);
    }
  }

  function checkFailedRead(Settlement memory _item, address _target, bytes memory _call) private {
    vm.mockCallRevert(_target, _call, "failed");
    expectSettleError(_item, "failed");
    vm.mockCall(_target, _call, "");
    Settlement[] memory items = listOf(_item);
    vm.expectRevert();
    relayVault.settle(items);
    vm.clearMockedCalls();
    assertFalse(isConsumed(_item));
    assertEq(relayVault.pendingCredits(APP), 0);
  }

  /// @dev Each settlement has to pay the prover, or fail and leave the request as it was
  function sweepGas(Settlement memory _item, address _prover, uint256 _minGas, uint256 _maxGas, uint256 _step) private {
    Settlement[] memory items = listOf(_item);
    uint256 snapshot = vm.snapshotState();
    uint256 successes = 0;
    uint256 failures = 0;
    for (uint256 gasLimit = _minGas; gasLimit <= _maxGas; gasLimit += _step) {
      try relayVault.settle{gas: gasLimit}(items) {
        successes++;
        assertEq(relayVault.claimable(_prover), 1000, vm.toString(gasLimit));
        assertEq(relayVault.pendingCredits(APP), 0, vm.toString(gasLimit));
      } catch {
        failures++;
        assertFalse(isConsumed(_item), vm.toString(gasLimit));
      }
      vm.revertToState(snapshot);
    }
    assertGt(successes, 0, "successes");
    assertGt(failures, 0, "failures");
  }

  /// @dev The first checkpoint has an observation. The second one has none, and the tip left their epoch.
  function preparePartialEpoch() private returns (RelayCall memory second) {
    if (rollup.getProvenCheckpointNumber() == 0) {
      include(makeProofOnly(proofOnlyTerms()));
      proveAll(prover);
    }
    relayVault.recordProvenCheckpoint();
    second = makeProofOnly(proofOnlyTerms());
    include(second);
    proveAll(bob);
    proveNextEpoch();
  }

  function makeExecutedWithTip() private returns (RelayCall memory relayCall) {
    relayCall = makeRequest(APP, tippedTerms());
    setReceipt(relayCall, alice, 700);
  }

  /// @dev The relayer gets paid now, and the app gets the whole latency tip
  function checkLost(Settlement memory _item) private {
    uint256 snapshot = vm.snapshotState();
    expectSettled(_item, alice, 700, 100, 300 + 1000);
    settle(_item);
    vm.revertToState(snapshot);

    vm.recordLogs();
    settle(_item);
    Vm.Log[] memory logs = vm.getRecordedLogs();
    for (uint256 i = 0; i < logs.length; i++) {
      assertNotEq(logs[i].topics[0], IRelayVault.LatencyTipAccrued.selector);
      assertNotEq(logs[i].topics[0], IRelayVault.ProofObserved.selector);
    }
    assertEq(token.balanceOf(alice), 800);
    assertEq(relayVault.claimable(prover), 0);
    assertEq(relayVault.pendingCredits(APP), 300 + 1000);
    assertTrue(isConsumed(_item));
    expectSettleError(_item, alreadySettled(_item));
  }
}

/// @notice Offers of several apps for a fast proof, alone or next to a call, that the same proofs cover
contract RelayVaultProofOffersTest is RelayVaultTipsBase {
  bytes32 private constant THIRD_APP = bytes32(uint256(APP) + 2);
  uint256 private constant OFFERS = 7;

  Settlement[] private offers;

  /// @dev What each offer pays depends neither on who settles it nor on what else is settled, before it or with it
  function testFuzz_SettlesTheOffersOfAProofInAnyOrder(uint256 _seed) external {
    uint40 observedAt = uint40(slotTime(0, OFFERS + 1));
    RelayCall[] memory calls = new RelayCall[](OFFERS);
    // The first proof covers these five, and is observed in the last second of all but one.
    calls[0] = makeOffer(APP, 1000, observedAt);
    calls[1] = makeOffer(OTHER_APP, 2000, observedAt);
    calls[2] = makeRequest(APP, bundledTerms(fakeTerms(), 4000, observedAt));
    setReceipt(calls[2], alice, 700);
    calls[3] = makeFailingCall(OTHER_APP, 8000, observedAt);
    calls[4] = makeOffer(THIRD_APP, 16_000, observedAt - 1);
    // The second proof comes one second later, which is too late for one of these. Only a settlement observes it.
    calls[5] = makeOffer(APP, 32_000, observedAt);
    calls[6] = makeOffer(THIRD_APP, 64_000, observedAt + 1);
    for (uint256 i = 0; i < OFFERS; i++) {
      include(calls[i]);
    }
    vm.warp(observedAt);
    proveFirst(5, prover);
    relayVault.recordProvenCheckpoint();
    vm.warp(observedAt + 1);
    proveAll(bob);
    for (uint256 i = 0; i < OFFERS; i++) {
      offers.push(itemAt(calls[i], i));
    }

    uint256 funds = token.balanceOf(vault);
    shuffleOffers(_seed);
    settleInBatches(_seed);
    assertEq(relayVault.claimable(prover), 1000 + 2000 + 4000 + 8000, "first prover");
    assertEq(relayVault.claimable(bob), 64_000, "second prover");
    assertEq(token.balanceOf(alice), 800, "relayer");
    assertEq(relayVault.pendingCredits(APP), 300 + 32_000, "first app");
    assertEq(relayVault.pendingCredits(OTHER_APP), 1100, "second app");
    assertEq(relayVault.pendingCredits(THIRD_APP), 16_000, "third app");
    assertEq(token.balanceOf(vault), funds - 800, "vault");
  }

  /// @dev A later proof of the same epoch has another root, with which the message has another witness. Both are valid.
  function test_PaysAnOfferOnceIfProofsOverlap() external {
    uint40 deadline = uint40(block.timestamp + 6 hours);
    RelayCall memory offer = makeOffer(APP, 1000, deadline);
    Settlement[2] memory items;
    include(offer);
    proveAll(prover);
    items[0] = itemAt(offer, 0);
    include(makeOffer(OTHER_APP, 1000, deadline));
    proveAll(bob);
    items[1] = itemAt(offer, 0);
    assertNotEq(items[0].paymentWitness.numCheckpointsInEpoch, items[1].paymentWitness.numCheckpointsInEpoch);

    uint256 snapshot = vm.snapshotState();
    for (uint256 i = 0; i < items.length; i++) {
      settle(items[i]);
      expectSettleError(items[1 - i], alreadySettled(items[1 - i]));
      assertEq(relayVault.claimable(prover), 1000);
      assertEq(relayVault.claimable(bob), 0);
      assertEq(relayVault.pendingCredits(APP), 0);
      assertTrue(vm.revertToState(snapshot));
    }
  }

  function makeOffer(bytes32 _app, uint80 _tip, uint40 _deadline) private returns (RelayCall memory offer) {
    RelayTerms memory terms;
    offer = makeRequest(_app, bundledTerms(terms, _tip, _deadline));
    offer.request.payloadHash = 0;
  }

  /// @dev A request whose call failed in the real executor
  function makeFailingCall(bytes32 _app, uint80 _tip, uint40 _deadline) private returns (RelayCall memory relayCall) {
    relayCall = buildSimpleCall(address(new FailingTarget()));
    relayCall.request.app = _app;
    RelayTerms memory terms = defaultTerms();
    terms.maxAztecPerGas = 0;
    terms.relayTip = 1100;
    terms.deadline = _deadline;
    setTerms(relayCall, bundledTerms(terms, _tip, _deadline));
    expectPartialError(relayCall, IRelayExecutor.TargetCallFailed.selector);
  }

  function bundledTerms(RelayTerms memory _terms, uint80 _tip, uint40 _deadline)
    private
    pure
    returns (RelayTerms memory)
  {
    _terms.latencyTip = _tip;
    _terms.latencyDeadline = _deadline;
    return _terms;
  }

  function shuffleOffers(uint256 _seed) private {
    for (uint256 i = OFFERS - 1; i > 0; i--) {
      uint256 j = uint256(keccak256(abi.encode(_seed, "swap", i))) % (i + 1);
      Settlement memory offer = offers[i];
      offers[i] = offers[j];
      offers[j] = offer;
    }
  }

  /// @dev Each batch has another caller, and ends with an attempt to settle its offers again in the same block
  function settleInBatches(uint256 _seed) private {
    uint256 settled = 0;
    while (settled < OFFERS) {
      Settlement[] memory batch =
        new Settlement[](1 + uint256(keccak256(abi.encode(_seed, "size", settled))) % (OFFERS - settled));
      for (uint256 i = 0; i < batch.length; i++) {
        batch[i] = offers[settled++];
      }
      address caller = makeAddr(string.concat("caller", vm.toString(settled)));
      vm.prank(caller);
      relayVault.settle(batch);
      assertEq(relayVault.claimable(caller), 0, "caller");
      for (uint256 i = 0; i < batch.length; i++) {
        expectSettleError(batch[i], alreadySettled(batch[i]));
      }
    }
  }
}

contract RelayVaultTipFeesTest is RelayVaultTipsBase, RelayFixtures {
  struct Shares {
    uint32 gasLimit;
    uint64 price;
    uint80 relayTip;
    uint80 latencyTip;
    uint96 gasPayment;
    uint16 bps;
    bool isExecuted;
    bool isObserved;
  }

  address private feeRecipient = makeAddr("feeRecipient");
  address private nextRecipient = makeAddr("nextRecipient");
  uint256 private count;

  function test_EachTipPaysTheFeeOfItsOwnDeadline() external {
    uint40 change = uint40(block.timestamp + 20 days);
    schedule(change - 10 days, 1000, feeRecipient);
    schedule(change, 2500, nextRecipient);

    settleEarned(100, change - 1, 1000, change);
    assertEq(relayVault.claimable(feeRecipient), 10);
    assertEq(relayVault.claimable(nextRecipient), 250);
    assertEq(token.balanceOf(alice), 700 + 90);
    assertEq(relayVault.claimable(prover), 750);

    settleEarned(100, change, 1000, change - 1);
    assertEq(relayVault.claimable(feeRecipient), 10 + 100);
    assertEq(relayVault.claimable(nextRecipient), 250 + 25);
    assertEq(relayVault.pendingCredits(APP), 2 * 300);
  }

  /// @dev A settlement after the change still uses the old fee
  function test_TheTimeOfTheSettlementDoesNotMatter() external {
    uint40 change = uint40(block.timestamp + 8 days);
    schedule(change, 10_000, feeRecipient);
    Settlement memory item = earned(100, change - 1, 1000, change - 1);
    relayVault.recordProvenCheckpoint();
    vm.warp(change + 30 days);
    vm.recordLogs();
    settle(item);
    assertEq(countEvents(IRelayVault.ProtocolFeeAccrued.selector), 0);
    assertEq(relayVault.claimable(feeRecipient), 0);
    assertEq(token.balanceOf(alice), 800);
    assertEq(relayVault.claimable(prover), 1000);
  }

  function test_AFeeCanTakeAllOfTheTips() external {
    uint40 change = uint40(block.timestamp + 8 days);
    schedule(change, 10_000, feeRecipient);
    Settlement memory item = earned(100, change, 1000, change);
    RelayCall memory relayCall;
    relayCall.request = item.request;
    bytes32 id = requestId(relayCall);
    vm.expectEmit(vault);
    emit IRelayVault.ProtocolFeeAccrued(id, RelayTipKind.Relay, feeRecipient, 100);
    vm.expectEmit(vault);
    emit IRelayVault.ProtocolFeeAccrued(id, RelayTipKind.Latency, feeRecipient, 1000);
    vm.expectEmit(vault);
    emit IRelayVault.LatencyTipAccrued(id, prover, 0);
    expectSettled(item, alice, 700, 0, 300);
    settle(item);
    assertEq(token.balanceOf(alice), 700);
    assertEq(relayVault.claimable(prover), 0);
    assertEq(relayVault.claimable(feeRecipient), 1100);
  }

  /// @dev 10% of 19 is 1 for each tip. Of the four tips together it would be 7.
  function test_RoundsTheFeeOfEachTipDown() external {
    uint40 change = uint40(block.timestamp + 8 days);
    schedule(change, 1000, feeRecipient);
    settleEarned(19, change, 19, change);
    settleEarned(19, change, 19, change);
    assertEq(relayVault.claimable(feeRecipient), 4);
    assertEq(relayVault.claimable(prover), 2 * 18);
    assertEq(token.balanceOf(alice), 2 * (700 + 18));
  }

  function test_ReturnedFundsPayNoFee() external {
    uint40 change = uint40(block.timestamp + 8 days);
    schedule(change, 1000, feeRecipient);
    RelayTerms memory terms = tippedTerms();
    terms.deadline = change;
    terms.latencyDeadline = change;
    RelayCall memory relayCall = makeRequest(APP, terms);
    include(relayCall);
    proveAll(prover);
    vm.warp(change + 1);
    settle(itemAt(relayCall, 0));
    assertEq(relayVault.pendingCredits(APP), 2100);
    assertEq(relayVault.claimable(feeRecipient), 0);
  }

  /// @dev What the events say adds up to the reservation, and is what the balances have
  function testFuzz_SharesAddUpToTheReservation(Shares memory _shares) external {
    uint40 change = uint40(block.timestamp + 8 days);
    schedule(change, uint16(bound(_shares.bps, 0, 10_000)), feeRecipient);
    uint256 budget = uint256(_shares.gasLimit) * _shares.price;
    uint256 gasPayment = _shares.isExecuted ? bound(_shares.gasPayment, 0, budget) : 0;

    RelayTerms memory terms = fakeTerms();
    terms.maxTotalGasLimit = _shares.gasLimit;
    terms.maxAztecPerGas = _shares.price;
    terms.relayTip = _shares.relayTip;
    terms.latencyTip = _shares.latencyTip;
    terms.deadline = change;
    terms.latencyDeadline = change;
    RelayCall memory relayCall = makeRequest(APP, terms);
    include(relayCall);
    proveAll(prover);
    if (_shares.isExecuted) setReceipt(relayCall, alice, gasPayment);
    if (_shares.isObserved) relayVault.recordProvenCheckpoint();
    vm.warp(change + 1);

    uint256 balance = token.balanceOf(vault);
    vm.recordLogs();
    settle(itemAt(relayCall, 0));
    uint256 reservation = budget + _shares.relayTip + _shares.latencyTip;
    assertEq(sumOfEvents(), reservation, "sum of the events");
    uint256 paid = token.balanceOf(alice);
    assertEq(balance - token.balanceOf(vault), paid, "tokens that left");
    uint256 accrued = relayVault.claimable(prover) + relayVault.claimable(feeRecipient);
    assertEq(accrued + relayVault.pendingCredits(APP) + paid, reservation, "sum of the balances");
    uint256 earnedTips =
      uint256(_shares.isExecuted ? _shares.relayTip : 0) + uint256(_shares.isObserved ? _shares.latencyTip : 0);
    assertEq(relayVault.pendingCredits(APP), reservation - gasPayment - earnedTips, "returned");
  }

  /// @dev The library that quotes the cost of a request splits it in the same way
  function test_MatchesTheSharedOutcomes() external {
    string memory json = readFixture("gas");
    uint256 count = countItems(json, ".outcomes");
    for (uint256 i = 0; i < count; i++) {
      string memory key = at(".outcomes", i);
      RelayTerms memory terms = tippedTerms();
      // forge-lint: disable-next-item(unsafe-typecast)
      {
        terms.maxTotalGasLimit = uint32(parseUint(json, key, ".maxTotalGasLimit"));
        terms.maxAztecPerGas = uint64(parseUint(json, key, ".maxAztecPerGas"));
        terms.relayTip = uint80(parseUint(json, key, ".relayTip"));
        terms.latencyTip = uint80(parseUint(json, key, ".latencyTip"));
      }
      if (terms.latencyTip == 0) terms.latencyDeadline = 0;
      bytes32 app = bytes32(1 + i);
      RelayCall memory relayCall = makeRequest(app, terms);
      if (vm.keyExistsJson(json, string.concat(key, ".gasPayment"))) {
        setReceipt(relayCall, alice, parseUint(json, key, ".gasPayment"));
      }
      include(relayCall);
      proveAll(prover);
      if (vm.parseJsonBool(json, string.concat(key, ".isLatencyTipEarned"))) relayVault.recordProvenCheckpoint();

      vm.warp(terms.deadline + 1);
      (uint256 paid, uint256 accrued) = (token.balanceOf(alice), relayVault.claimable(prover));
      settle(itemAt(relayCall, i));
      string memory name = vm.parseJsonString(json, string.concat(key, ".name"));
      paid = token.balanceOf(alice) - paid;
      accrued = relayVault.claimable(prover) - accrued;
      uint256 executionCost = parseUint(json, key, ".expected.gasPayment") + parseUint(json, key, ".expected.relayTip");
      assertEq(paid, executionCost, name);
      assertEq(accrued, parseUint(json, key, ".expected.latencyTip"), name);
      assertEq(paid + accrued, parseUint(json, key, ".expected.total"), name);
      assertEq(relayVault.pendingCredits(app), parseUint(json, key, ".expected.credit"), name);
    }
  }

  function parseUint(string memory _json, string memory _key, string memory _name) private pure returns (uint256) {
    return vm.parseJsonUint(_json, string.concat(_key, _name));
  }

  function sumOfEvents() private returns (uint256 total) {
    Vm.Log[] memory logs = vm.getRecordedLogs();
    for (uint256 i = 0; i < logs.length; i++) {
      bytes32 topic = logs[i].topics[0];
      if (topic == IRelayVault.RequestSettled.selector) {
        (uint256 gasPayment, uint256 tip, uint256 credit) = abi.decode(logs[i].data, (uint256, uint256, uint256));
        total += gasPayment + tip + credit;
      } else if (topic == IRelayVault.LatencyTipAccrued.selector || topic == IRelayVault.ProtocolFeeAccrued.selector) {
        total += abi.decode(logs[i].data, (uint256));
      }
    }
  }

  function settleEarned(uint80 _relayTip, uint40 _deadline, uint80 _latencyTip, uint40 _latencyDeadline) private {
    settle(earned(_relayTip, _deadline, _latencyTip, _latencyDeadline));
  }

  /// @dev A request whose tips were both earned, with a gas payment of 700
  function earned(uint80 _relayTip, uint40 _deadline, uint80 _latencyTip, uint40 _latencyDeadline)
    private
    returns (Settlement memory)
  {
    RelayTerms memory terms = fakeTerms();
    terms.relayTip = _relayTip;
    terms.deadline = _deadline;
    terms.latencyTip = _latencyTip;
    terms.latencyDeadline = _latencyDeadline;
    RelayCall memory relayCall = makeRequest(APP, terms);
    setReceipt(relayCall, alice, 700);
    include(relayCall);
    proveAll(prover);
    return itemAt(relayCall, count++);
  }
}
