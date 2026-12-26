// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {ProofObservationHarness} from "@aztec-node/mock/ProofObservationHarness.sol";
import {IAztecOutbox} from "@aztec-node/relay/interfaces/IAztecOutbox.sol";
import {IAztecRollup} from "@aztec-node/relay/interfaces/IAztecRollup.sol";
import {IRelayVault} from "@aztec-node/relay/interfaces/IRelayVault.sol";
import {ProofObservationLib} from "@aztec-node/relay/libraries/ProofObservationLib.sol";
import {OutboxWitness} from "@aztec-node/relay/RelayTypes.sol";
import {DataStructures} from "@aztec/core/libraries/DataStructures.sol";
import {Errors} from "@aztec/core/libraries/Errors.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {RollupFixture} from "./RollupFixture.sol";

/// @dev Epoch 0 has checkpoints 1 to 31, since slot 0 cannot have one. They are proven and not observed. Epoch 1 has 32
/// to 63.
contract ProofObservationLibTest is RollupFixture {
  uint256 private constant FIRST = 32;
  uint256 private constant LAST = 63;

  address private alice = makeAddr("alice");
  address private bob = makeAddr("bob");
  address private recorder = makeAddr("recorder");

  ProofObservationHarness private harness;

  function setUp() external {
    vm.warp(1_800_000_000);
    deployRollup();
    harness = new ProofObservationHarness(rollup, outbox);
    propose(0, 1, 31);
    prove(1, 31, alice);
    propose(1, 0, 32);
  }

  function test_RecordsTheSameWithAnyCount() external {
    prove(FIRST, FIRST + 3, alice);
    prove(FIRST, FIRST + 7, bob);
    checkEveryCount(1, FIRST, 8);
  }

  function test_RecordsTheSameWithAnyCountInTheFirstEpoch() external {
    deployFreshRollup();
    propose(0, 1, 10);
    prove(1, 3, alice);
    prove(1, 9, bob);
    checkEveryCount(0, 1, 9);
  }

  function test_RecordsTheSameWithAnyCountAfterEpochsWithoutCheckpoints() external {
    prove(FIRST, LAST, alice);
    propose(4, 5, 3);
    prove(LAST + 1, LAST + 2, alice);
    checkEveryCount(4, LAST + 1, 2);
  }

  function test_RecordsAFullEpoch() external {
    prove(FIRST, LAST, alice);
    checkEveryCount(1, FIRST, 32);
  }

  function test_IgnoresTheCountWhenItsChecksFail() external {
    prove(FIRST, FIRST + 7, alice);
    bytes memory getRootData = abi.encodeCall(IAztecOutbox.getRootData, (1, 8));
    bytes memory getEpoch = abi.encodeCall(IAztecRollup.getEpochForCheckpoint, (FIRST - 1));

    uint256 snapshot = vm.snapshotState();
    vm.mockCallRevert(address(outbox), getRootData, "failed");
    checkRecord(8, 1, FIRST, 8);

    vm.revertToState(snapshot);
    vm.mockCallRevert(address(rollup), getEpoch, "failed");
    checkRecord(8, 1, FIRST, 8);

    vm.revertToState(snapshot);
    vm.mockCall(address(outbox), getRootData, "");
    checkRecord(8, 1, FIRST, 8);

    vm.revertToState(snapshot);
    vm.mockCall(address(rollup), getEpoch, "");
    checkRecord(8, 1, FIRST, 8);
  }

  /// @dev The rollup forgets old checkpoints, and after a prune it returns newer data for some of them
  function test_IgnoresTheCountWhenTheRollupForgotThePreviousEpoch() external {
    prove(FIRST, LAST, alice);
    propose(2, 0, 32);
    propose(3, 0, 32);
    vm.expectPartialRevert(Errors.Rollup__UnavailableTempCheckpointLog.selector);
    rollup.getEpochForCheckpoint(FIRST - 1);
    uint256 snapshot = vm.snapshotState();
    checkRecord(32, 1, FIRST, 32);

    vm.revertToState(snapshot);
    vm.warp(slotTime(4, 0));
    prune();
    assertEq(rollup.getEpochForCheckpoint(FIRST - 1), 3);
    checkRecord(32, 1, FIRST, 32);
  }

  function test_RecordsPartialProofsAsTheyGrow() external {
    uint256[6] memory counts = [uint256(1), 4, 5, 9, 20, 32];
    uint256[6] memory times;
    for (uint256 i = 0; i < counts.length; i++) {
      skip(100);
      times[i] = block.timestamp;
      uint256 previousCount = i == 0 ? 0 : counts[i - 1];
      prove(FIRST, FIRST + counts[i] - 1, alice);
      expectObserved(1, FIRST + previousCount, FIRST + counts[i] - 1);
      harness.recordProvenCheckpoint(uint8(counts[i]));
    }

    uint256 observation = 0;
    for (uint256 i = 0; i < 32; i++) {
      if (i == counts[observation]) {
        observation++;
      }
      checkObservation(1, i, FIRST + i, times[observation]);
    }
  }

  function test_HasRoomForAProofPerCheckpoint() external {
    uint256 start = block.timestamp;
    for (uint256 i = 0; i < 32; i++) {
      vm.warp(start + i);
      prove(FIRST, FIRST + i, alice);
      expectObserved(1, FIRST + i, FIRST + i);
      harness.recordProvenCheckpoint();
    }
    for (uint256 i = 0; i < 32; i++) {
      checkObservation(1, i, FIRST + i, start + i);
    }
  }

  function test_EachWordCanBeReadOnItsOwn() external {
    uint256 start = block.timestamp;
    for (uint256 i = 0; i < 32; i++) {
      vm.warp(start + i);
      prove(FIRST, FIRST + i, alice);
      harness.recordProvenCheckpoint();
    }
    // The observations are the only storage of the harness.
    uint256 slot = uint256(keccak256(abi.encode(1, 0)));
    for (uint256 i = 0; i < 8; i++) {
      uint256 word = uint256(vm.load(address(harness), bytes32(slot + i)));
      assertEq(uint56(word), FIRST);
      assertEq(uint8(word >> 56), 4 * i);
      for (uint256 j = 0; j < 4; j++) {
        uint256 observation = word >> (64 + 48 * j);
        assertEq(uint8(observation), 4 * i + j + 1);
        assertEq(uint40(observation >> 8), start + 4 * i + j);
      }
    }
  }

  function test_KeepsTheFirstObservation() external {
    prove(FIRST, FIRST + 7, alice);
    harness.recordProvenCheckpoint(8);
    uint256 observedAt = block.timestamp;

    skip(1000);
    vm.recordLogs();
    harness.recordProvenCheckpoint(8);
    harness.recordProvenCheckpoint(3);
    harness.recordProvenCheckpoint();
    assertEq(vm.getRecordedLogs().length, 0);
    checkObservation(1, 7, FIRST + 7, observedAt);
    checkObservation(1, 8, 0, 0);
  }

  function test_RecordsNothingAtGenesis() external {
    deployFreshRollup();
    checkRecordsNothing(0);
    propose(0, 1, 1);
    checkRecordsNothing(0);
  }

  function test_RecordsNothingWithoutMessages() external {
    prove(FIRST, FIRST + 3, alice, EMPTY_OUT_HASH);
    checkRecordsNothing(1);
    skip(100);
    prove(FIRST, FIRST + 7, bob);
    checkRecord(8, 1, FIRST, 8);
  }

  function test_CannotRecordAnEpochThatTheTipLeft() external {
    prove(FIRST, LAST, alice);
    propose(2, 0, 4);
    // One checkpoint of the next epoch is enough.
    prove(LAST + 1, LAST + 1, bob);
    uint256 snapshot = vm.snapshotState();
    for (uint256 count = 0; count <= type(uint8).max; count++) {
      harness.recordProvenCheckpoint(uint8(count));
      checkObservation(1, 0, 0, 0);
      vm.revertToState(snapshot);
    }
    checkRecord(1, 2, LAST + 1, 1);
    checkObservation(1, 0, 0, 0);
  }

  function test_NobodyEarnsTheTipOfAnEpochThatTheTipLeftWithoutObservations() external {
    prove(FIRST, LAST, alice);
    OutboxWitness memory witness = createWitness(1, 32, 3);
    uint40 deadline = uint40(slotTime(3, 0));
    uint256 snapshot = vm.snapshotState();
    // The tip is the last checkpoint of the epoch, or the first one of the next.
    assertEq(harness.resolveProver(witness, deadline), alice);
    vm.revertToState(snapshot);

    propose(2, 0, 1);
    prove(LAST + 1, LAST + 1, bob);
    vm.recordLogs();
    assertEq(harness.resolveProver(witness, deadline), address(0));
    assertEq(harness.resolveProver(witness, uint40(block.timestamp)), address(0));
    assertEq(harness.resolveProver(witness, uint40(block.timestamp - 1)), address(0));
    assertEq(vm.getRecordedLogs().length, 0);
    checkObservation(1, 3, 0, 0);
    checkObservation(2, 0, 0, 0);
  }

  /// @dev The epoch of a message that was consumed has a proof, so the tip cannot be before it
  function test_RevertWhen_TheTipIsBeforeTheEpochOfTheMessage() external {
    prove(FIRST, FIRST + 3, alice);
    bytes memory getProven = abi.encodeCall(IAztecRollup.getProvenCheckpointNumber, ());
    bytes memory unresolved = abi.encodeWithSelector(ProofObservationLib.ProofObservation__Unresolved.selector, 1, 3);
    OutboxWitness memory witness = createWitness(1, 4, 3);
    for (uint256 i = 0; i < 2; i++) {
      vm.mockCall(address(rollup), getProven, abi.encode(i == 0 ? 0 : FIRST - 1));
      vm.expectRevert(unresolved);
      harness.resolveProver(witness, uint40(block.timestamp));
    }
    vm.clearMockedCalls();
    assertEq(harness.resolveProver(witness, uint40(block.timestamp)), alice);
  }

  /// @dev Also if the next epoch with a proof has no messages, or is not the one right after
  function test_NobodyEarnsTheTipIfTheNextProofHasNoMessages() external {
    prove(FIRST, LAST, alice);
    propose(4, 0, 1);
    prove(LAST + 1, LAST + 1, bob, EMPTY_OUT_HASH);
    assertEq(harness.resolveProver(createWitness(1, 32, 3), uint40(block.timestamp)), address(0));
  }

  function test_TheTipOfAnEpochIsNotLostWhileOnlyItsNextOneIsPending() external {
    prove(FIRST, LAST, alice);
    propose(2, 0, 4);
    assertEq(harness.resolveProver(createWitness(1, 32, 3), uint40(block.timestamp)), alice);
  }

  function test_ResolvingExtendsAnEpochThatTheTipLeft() external {
    prove(FIRST, FIRST + 3, alice);
    harness.recordProvenCheckpoint(4);
    uint256 observedAt = block.timestamp;
    prove(FIRST, FIRST + 15, bob);
    prove(FIRST, LAST, alice);
    propose(2, 0, 4);
    prove(LAST + 1, LAST + 4, alice);
    harness.recordProvenCheckpoint(4);

    // It observes the whole epoch, and not only what the root of the witness covers.
    OutboxWitness memory witness = createWitness(1, 16, 10);
    expectObserved(1, FIRST + 4, LAST);
    assertEq(harness.resolveProver(witness, uint40(block.timestamp)), bob);
    checkObservation(1, 3, FIRST + 3, observedAt);
    checkObservation(1, 10, FIRST + 10, block.timestamp);
    checkObservation(1, 31, LAST, block.timestamp);
  }

  function test_ResolvingRecordsTheEpochOfTheTip() external {
    prove(FIRST, FIRST + 3, alice);
    prove(FIRST, FIRST + 7, bob);
    // The root of the witness is not the last one.
    expectObserved(1, FIRST, FIRST + 7);
    assertEq(harness.resolveProver(createWitness(1, 4, 3), uint40(block.timestamp)), alice);
  }

  function test_ResolvingRecordsNothingAfterTheDeadline() external {
    prove(FIRST, FIRST + 3, alice);
    vm.recordLogs();
    assertEq(harness.resolveProver(createWitness(1, 4, 3), uint40(block.timestamp - 1)), address(0));
    assertEq(vm.getRecordedLogs().length, 0);
    checkObservation(1, 3, 0, 0);
  }

  function test_PruningKeepsTheObservations() external {
    prove(FIRST, FIRST + 3, alice);
    harness.recordProvenCheckpoint(4);
    uint256 observedAt = block.timestamp;

    vm.warp(slotTime(3, 0));
    prune();
    skip(100);
    harness.recordProvenCheckpoint(4);
    // Reuses the numbers of the checkpoints that were pruned.
    assertEq(propose(3, 2, 5), FIRST + 8);
    invalidate(FIRST + 8);
    assertEq(propose(3, 10, 1), FIRST + 8);
    prove(FIRST + 4, FIRST + 7, bob);
    checkRecord(4, 3, FIRST + 4, 4);

    checkObservation(1, 3, FIRST + 3, observedAt);
    checkObservation(1, 4, 0, 0);
    assertEq(harness.resolveProver(createWitness(1, 4, 0), uint40(observedAt)), alice);
    assertEq(harness.resolveProver(createWitness(3, 4, 0), uint40(block.timestamp)), bob);
  }

  function test_TheDeadlineIsInclusive() external {
    prove(FIRST, FIRST + 3, alice);
    skip(500);
    harness.recordProvenCheckpoint(4);
    uint40 observedAt = uint40(block.timestamp);
    skip(500);

    OutboxWitness memory witness = createWitness(1, 4, 0);
    assertEq(harness.resolveProver(witness, observedAt), alice);
    assertEq(harness.resolveProver(witness, observedAt + 1), alice);
    // The proof was in time, but nobody observed it.
    assertEq(harness.resolveProver(witness, observedAt - 1), address(0));
  }

  function test_PaysTheFirstProverOfEachCheckpoint() external {
    prove(FIRST, FIRST + 3, alice);
    prove(FIRST, FIRST + 7, bob);
    vm.prank(recorder);
    harness.recordProvenCheckpoint(8);

    // The witness can be for any root that covers the message.
    uint40 deadline = uint40(block.timestamp);
    assertEq(harness.resolveProver(createWitness(1, 4, 3), deadline), alice);
    assertEq(harness.resolveProver(createWitness(1, 8, 3), deadline), alice);
    assertEq(harness.resolveProver(createWitness(1, 8, 4), deadline), bob);
    assertEq(harness.resolveProver(createWitness(1, 8, 7), deadline), bob);
  }

  function test_EachPartHasItsOwnTime() external {
    prove(FIRST, FIRST + 3, alice);
    harness.recordProvenCheckpoint(4);
    uint40 deadline = uint40(block.timestamp);
    skip(1);
    prove(FIRST, FIRST + 7, bob);
    harness.recordProvenCheckpoint(8);

    assertEq(harness.resolveProver(createWitness(1, 8, 3), deadline), alice);
    assertEq(harness.resolveProver(createWitness(1, 8, 4), deadline), address(0));
  }

  function test_NobodyEarnsTheTipOfAProofWithoutProver() external {
    prove(FIRST, FIRST + 3, address(0));
    harness.recordProvenCheckpoint(4);
    assertEq(harness.resolveProver(createWitness(1, 4, 0), uint40(block.timestamp)), address(0));
  }

  function test_RevertWhen_TheRollupOrTheOutboxCannotBeRead() external {
    prove(FIRST, FIRST + 3, alice);
    checkRecordReverts(address(rollup), abi.encodeCall(IAztecRollup.getProvenCheckpointNumber, ()));
    checkRecordReverts(address(rollup), abi.encodeCall(IAztecRollup.getEpochForCheckpoint, (FIRST + 3)));
    checkRecordReverts(address(outbox), abi.encodeCall(IAztecOutbox.getRoots, (1)));

    harness.recordProvenCheckpoint();
    vm.mockCallRevert(address(rollup), abi.encodeCall(IAztecRollup.getFirstProvenBy, (FIRST)), "failed");
    OutboxWitness memory witness = createWitness(1, 4, 0);
    vm.expectRevert("failed");
    harness.resolveProver(witness, uint40(block.timestamp));
  }

  function test_RevertWhen_TheIndexIsOutOfBounds() external {
    vm.expectRevert(abi.encodeWithSelector(ProofObservationLib.ProofObservation__IndexOutOfBounds.selector, 32));
    harness.getProofObservation(1, 32);
  }

  function test_RevertWhen_TheWitnessIsInvalid() external {
    prove(FIRST, FIRST + 3, alice);
    harness.recordProvenCheckpoint();
    // In order: path too short, path too long, leaf outside of the tree, checkpoint not covered by the root, no
    // checkpoints, and too many checkpoints.
    checkInvalidWitness(4, 0, 4);
    checkInvalidWitness(256, 0, 4);
    checkInvalidWitness(5, 32, 4);
    checkInvalidWitness(5, 4, 4);
    checkInvalidWitness(5, 0, 0);
    checkInvalidWitness(5, 0, 33);
  }

  /// @dev Uses a message that the Outbox accepts, at any depth in the tree of its checkpoint
  function testFuzz_FindsTheCheckpointOfAMessage(uint256 _index, uint256 _count, uint256 _leaf, uint256 _depth)
    external
  {
    uint256 count = bound(_count, 1, 32);
    uint256 index = bound(_index, 0, count - 1);
    uint256 depth = bound(_depth, 0, 250);
    uint256 leafIndex = (index << depth) | (_leaf & ((1 << depth) - 1));
    DataStructures.L2ToL1Msg memory message = DataStructures.L2ToL1Msg({
      sender: DataStructures.L2Actor({actor: bytes32(uint256(1)), version: ROLLUP_VERSION}),
      recipient: DataStructures.L1Actor({actor: address(this), chainId: block.chainid}),
      content: bytes32(uint256(2))
    });
    OutboxWitness memory witness =
      OutboxWitness({epoch: 1, numCheckpointsInEpoch: count, leafIndex: leafIndex, path: new bytes32[](depth + 5)});
    bytes32 root = Hash.sha256ToField(message);
    for (uint256 i = 0; i < witness.path.length; i++) {
      bytes32 sibling = Hash.sha256ToField(abi.encode("sibling", i));
      witness.path[i] = sibling;
      bool isRight = (leafIndex >> i) & 1 == 1;
      root = Hash.sha256ToField(isRight ? bytes.concat(sibling, root) : bytes.concat(root, sibling));
    }

    // A proof up to the checkpoint before, from another prover.
    if (index > 0) {
      prove(FIRST, FIRST + index - 1, alice);
    }
    prove(FIRST, FIRST + count - 1, bob, root);
    outbox.consume(message, witness.epoch, witness.numCheckpointsInEpoch, witness.leafIndex, witness.path);
    assertEq(harness.resolveProver(witness, uint40(block.timestamp)), bob);
    if (index > 0) {
      witness.leafIndex -= 1 << depth;
      assertEq(harness.resolveProver(witness, uint40(block.timestamp)), alice);
    }
  }

  /// @dev Replaces the rollup with one that has no checkpoints
  function deployFreshRollup() private {
    rollup = IAztecRollup(makeAddr("fresh rollup"));
    deployRollup();
    harness = new ProofObservationHarness(rollup, outbox);
  }

  function checkEveryCount(uint256 _epoch, uint256 _first, uint256 _provenCount) private {
    uint256 snapshot = vm.snapshotState();
    for (uint256 count = 0; count <= type(uint8).max; count++) {
      checkRecord(uint8(count), _epoch, _first, _provenCount);
      vm.revertToState(snapshot);
    }
    expectObserved(_epoch, _first, _first + _provenCount - 1);
    harness.recordProvenCheckpoint();
    vm.revertToState(snapshot);
  }

  function checkRecord(uint8 _count, uint256 _epoch, uint256 _first, uint256 _provenCount) private {
    expectObserved(_epoch, _first, _first + _provenCount - 1);
    harness.recordProvenCheckpoint(_count);
    vm.clearMockedCalls();
    checkObservation(_epoch, 0, _first, block.timestamp);
    checkObservation(_epoch, _provenCount - 1, _first + _provenCount - 1, block.timestamp);
    if (_provenCount < 32) {
      checkObservation(_epoch, _provenCount, 0, 0);
    }
  }

  function checkRecordsNothing(uint256 _epoch) private {
    vm.recordLogs();
    harness.recordProvenCheckpoint();
    harness.recordProvenCheckpoint(1);
    harness.recordProvenCheckpoint(4);
    assertEq(vm.getRecordedLogs().length, 0);
    checkObservation(_epoch, 0, 0, 0);
  }

  function checkRecordReverts(address _target, bytes memory _call) private {
    vm.mockCallRevert(_target, _call, "failed");
    vm.expectRevert("failed");
    harness.recordProvenCheckpoint();

    // There is no root for one checkpoint, so it has to read them all.
    OutboxWitness memory witness = createWitness(1, 1, 0);
    vm.expectRevert("failed");
    harness.resolveProver(witness, uint40(block.timestamp));
    vm.clearMockedCalls();
  }

  function checkInvalidWitness(uint256 _pathLength, uint256 _leafIndex, uint256 _numCheckpoints) private {
    OutboxWitness memory witness = OutboxWitness({
      epoch: 1, numCheckpointsInEpoch: _numCheckpoints, leafIndex: _leafIndex, path: new bytes32[](_pathLength)
    });
    vm.expectRevert(ProofObservationLib.ProofObservation__InvalidWitness.selector);
    harness.resolveProver(witness, uint40(block.timestamp));
  }

  function checkObservation(uint256 _epoch, uint256 _index, uint256 _checkpoint, uint256 _observedAt) private view {
    (uint256 checkpoint, uint256 observedAt) = harness.getProofObservation(_epoch, _index);
    assertEq(checkpoint, _checkpoint, "checkpoint");
    assertEq(observedAt, _observedAt, "time");
  }

  function expectObserved(uint256 _epoch, uint256 _first, uint256 _last) private {
    vm.expectEmit(address(harness));
    emit IRelayVault.ProofObserved(_epoch, _first, _last, uint40(block.timestamp));
  }

  function createWitness(uint256 _epoch, uint256 _numCheckpoints, uint256 _index)
    private
    pure
    returns (OutboxWitness memory)
  {
    return OutboxWitness({
      epoch: _epoch, numCheckpointsInEpoch: _numCheckpoints, leafIndex: _index << 2, path: new bytes32[](7)
    });
  }
}
