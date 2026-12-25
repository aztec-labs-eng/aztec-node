// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {ProofObservationHarness} from "@aztec-node/mock/ProofObservationHarness.sol";
import {ProofObservationLib} from "@aztec-node/relay/libraries/ProofObservationLib.sol";
import {OutboxWitness} from "@aztec-node/relay/RelayTypes.sol";
import {RollupFixture} from "./RollupFixture.sol";

/// @notice Runs random chains against a model that keeps a record for each checkpoint, with no packing or shortcuts
contract ProofObservationModelTest is RollupFixture {
  struct Checkpoint {
    uint256 epoch;
    address prover;
    uint256 observedAt;
  }

  uint256 private constant STEPS = 40;

  ProofObservationHarness private harness;

  mapping(uint256 number => Checkpoint checkpoint) private checkpoints;
  /// @dev The number of checkpoints that the last root of each epoch covers
  mapping(uint256 epoch => uint256 count) private rootCounts;
  uint256 private pending;
  uint256 private proven;
  uint256 private slot;
  uint256 private randomState;

  function setUp() external {
    vm.warp(1_800_000_000);
    deployRollup();
    harness = new ProofObservationHarness(rollup, outbox);
  }

  function testFuzz_MatchesTheModel(uint256 _seed) external {
    randomState = _seed;
    for (uint256 i = 0; i < STEPS; i++) {
      uint256 action = random(20);
      if (action < 7) {
        proposeSome();
      } else if (action < 12) {
        proveSome();
      } else if (action < 16) {
        recordTip();
      } else if (action < 18) {
        resolveOne(1 + random(proven + 1), random(type(uint256).max));
      } else if (action < 19) {
        invalidateSome();
      } else {
        advance(random(40));
      }
    }
    assertEq(rollup.getProvenCheckpointNumber(), proven);
    checkObservations();
    checkProvers();
  }

  function advance(uint256 _slots) private {
    slot += _slots;
    vm.warp(slotTime(0, slot));
  }

  function proposeSome() private {
    uint256 count = 1 + random(12);
    for (uint256 i = 0; i < count; i++) {
      advance(1 + random(2));
      pruneModel();
      pending++;
      assertEq(propose(0, slot, 1), pending);
      delete checkpoints[pending];
      checkpoints[pending].epoch = currentEpoch();
    }
  }

  function proveSome() private {
    pruneModel();
    if (pending == proven) {
      return;
    }
    uint256 epoch = checkpoints[proven + 1].epoch;
    uint256 first = firstOfEpoch(proven + 1);
    uint256 last = proven + 1;
    while (last < pending && checkpoints[last + 1].epoch == epoch) {
      last++;
    }
    // One in four proofs does not go past the ones before, so it changes nothing.
    uint256 end = proven + 1 + random(last - proven);
    if (first <= proven && random(4) == 0) {
      prove(first, first + random(proven - first + 1), address(6));
      return;
    }
    address prover = address(uint160(1 + random(5)));
    bool isEmpty = rootCounts[epoch] == 0 && random(3) == 0;
    prove(first, end, prover, isEmpty ? EMPTY_OUT_HASH : bytes32(1 + random(1000)));

    for (uint256 i = proven + 1; i <= end; i++) {
      checkpoints[i].prover = prover;
    }
    proven = end;
    if (!isEmpty) {
      rootCounts[epoch] = end - first + 1;
    }
  }

  function recordTip() private {
    uint256 count = random(4) == 0 ? random(256) : rootCounts[checkpoints[proven].epoch];
    harness.recordProvenCheckpoint(uint8(count));
    if (proven > 0 && rootCounts[checkpoints[proven].epoch] > 0) {
      observeModel(proven);
    }
  }

  function invalidateSome() private {
    if (pending > proven) {
      uint256 number = proven + 1 + random(pending - proven);
      invalidate(number);
      pending = number - 1;
    }
  }

  /// @dev Observes a checkpoint and the ones before it in its epoch
  function observeModel(uint256 _last) private {
    uint256 first = firstOfEpoch(_last);
    for (uint256 i = first; i <= _last; i++) {
      if (checkpoints[i].observedAt == 0) {
        checkpoints[i].observedAt = block.timestamp;
      }
    }
  }

  function pruneModel() private {
    if (pending > proven && currentEpoch() > checkpoints[proven + 1].epoch + PROOF_SUBMISSION_EPOCHS) {
      pending = proven;
    }
  }

  function checkObservations() private view {
    for (uint256 i = 1; i <= proven; i++) {
      uint256 first = firstOfEpoch(i);
      (uint256 number, uint256 observedAt) = harness.getProofObservation(checkpoints[i].epoch, i - first);
      assertEq(observedAt, checkpoints[i].observedAt);
      assertEq(number, observedAt == 0 ? 0 : i);
    }
  }

  function checkProvers() private {
    uint256 snapshot = vm.snapshotState();
    for (uint256 i = 1; i <= proven; i++) {
      // Not `random`, since restoring the snapshot would make it repeat itself.
      resolveOne(i, uint256(keccak256(abi.encode(randomState, i))));
      vm.revertToState(snapshot);
    }
  }

  /// @dev Resolves a checkpoint with a deadline close to now or to its observation
  function resolveOne(uint256 _number, uint256 _choice) private {
    Checkpoint memory checkpoint = checkpoints[_number];
    uint256 rootCount = rootCounts[checkpoint.epoch];
    uint256 first = firstOfEpoch(_number);
    // Without a root that covers it, there is no witness.
    if (_number > proven || _number - first >= rootCount) {
      return;
    }
    OutboxWitness memory witness = OutboxWitness({
      epoch: checkpoint.epoch, numCheckpointsInEpoch: rootCount, leafIndex: _number - first, path: new bytes32[](5)
    });
    uint256 time = checkpoint.observedAt == 0 || _choice % 4 == 0 ? block.timestamp : checkpoint.observedAt;
    uint40 deadline = uint40(time + (_choice >> 128) % 3 - 1);

    if (checkpoint.observedAt != 0) {
      address earner = checkpoint.observedAt <= deadline ? checkpoint.prover : address(0);
      assertEq(harness.resolveProver(witness, deadline), earner);
    } else if (block.timestamp > deadline) {
      assertEq(harness.resolveProver(witness, deadline), address(0));
    } else if (checkpoints[first].observedAt != 0 || checkpoints[proven].epoch == checkpoint.epoch) {
      assertEq(harness.resolveProver(witness, deadline), checkpoint.prover);
      observeModel(first + rootCount - 1);
    } else {
      vm.expectRevert(
        abi.encodeWithSelector(
          ProofObservationLib.ProofObservation__Unresolved.selector, checkpoint.epoch, _number - first
        )
      );
      harness.resolveProver(witness, deadline);
    }
  }

  function firstOfEpoch(uint256 _checkpoint) private view returns (uint256 first) {
    first = _checkpoint;
    while (first > 1 && checkpoints[first - 1].epoch == checkpoints[_checkpoint].epoch) {
      first--;
    }
  }

  function currentEpoch() private view returns (uint256) {
    return slot / EPOCH_DURATION;
  }

  function random(uint256 _bound) private returns (uint256) {
    randomState = uint256(keccak256(abi.encode(randomState)));
    return randomState % _bound;
  }
}
