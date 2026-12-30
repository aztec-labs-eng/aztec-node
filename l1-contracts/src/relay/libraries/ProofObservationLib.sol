// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IAztecOutbox} from "@aztec-node/relay/interfaces/IAztecOutbox.sol";
import {IAztecRollup} from "@aztec-node/relay/interfaces/IAztecRollup.sol";
import {IRelayVault} from "@aztec-node/relay/interfaces/IRelayVault.sol";
import {EPOCH_TREE_HEIGHT, OutboxWitness} from "@aztec-node/relay/RelayTypes.sol";
import {Constants} from "@aztec/core/libraries/ConstantsGen.sol";
import {SafeCast} from "@oz/utils/math/SafeCast.sol";

/**
 * @notice When the checkpoints of each epoch were first observed to be proven
 * @dev Each word holds up to four observations, and can be read on its own. Words and observations fill up in order.
 * From the least significant bit, a word has:
 * - 56 bits: number of the first checkpoint of the epoch
 * - 8 bits: how many checkpoints of the epoch the previous words cover
 * - 4 times 48 bits: an observation, which is how many checkpoints of the epoch were proven (8 bits, zero if unused),
 *   and the time in seconds (40 bits)
 * Each observation covers more checkpoints than the one before, so an epoch cannot have more than 32.
 */
struct ProofObservations {
  mapping(uint256 epoch => uint256[8] words) epochs;
}

/**
 * @title ProofObservationLib
 * @author Aztec Labs
 * @notice Records when checkpoints are first observed to be proven, and tells who earned the tip for a timely proof
 * @dev It relies on these properties of the rollup:
 * - The proven tip never moves back, not even when the rollup prunes or invalidates checkpoints. The epochs of
 *   checkpoints never decrease, so once the tip leaves an epoch, it never returns to it.
 * - A proof starts at the first checkpoint of its epoch. If it advances the proven tip, its root goes to the Outbox,
 *   under the number of checkpoints that it covers, unless the epoch has no messages up to there.
 * So the greatest count with a root in the epoch of the proven tip is the position of the tip in that epoch. Only that
 * epoch can get its first observation, since the position of the tip tells the number of its first checkpoint.
 */
// The casts in this library take fields out of the words, so they truncate on purpose.
// forge-lint: disable-next-item(unsafe-typecast)
library ProofObservationLib {
  using SafeCast for uint256;

  uint256 private constant MAX_CHECKPOINTS = Constants.MAX_CHECKPOINTS_PER_EPOCH;

  uint256 private constant FIRST_CHECKPOINT_BITS = 56;
  uint256 private constant COUNT_BITS = 8;
  uint256 private constant OBSERVATIONS_OFFSET = 64;
  uint256 private constant OBSERVATION_BITS = 48;

  /// @dev Limit for each of the two calls that check a count
  uint256 private constant PROBE_GAS = 30_000;
  /// @dev Enough gas to record without a count after both calls that check it take all of theirs. With less than this
  /// the count is not even checked, so that no count can make a call fail that would succeed without it. It also makes
  /// gas estimates safe: one below this amount already pays for the lookup that a stale count needs.
  uint256 private constant MIN_GAS_TO_CHECK_COUNT = 300_000;

  error ProofObservation__IndexOutOfBounds(uint256 index);
  error ProofObservation__InvalidWitness();
  error ProofObservation__TooManyCheckpoints(uint256 epoch, uint256 count);
  error ProofObservation__Unresolved(uint256 epoch, uint256 index);

  /**
   * @notice Records that the checkpoints up to the proven tip, in the epoch of the tip, are proven now
   * @dev Does nothing if they were already observed, or if the epoch has no messages up to the tip. Reverts if it
   * cannot read the rollup or the Outbox.
   * @param _self - The observations
   * @param _rollup - The rollup
   * @param _outbox - The Outbox of the rollup
   * @param _checkpointCount - The position of the tip in its epoch, from one, or any other value if unknown. It is only
   * used if it proves to be right, and only saves gas.
   */
  function recordProvenCheckpoint(
    ProofObservations storage _self,
    IAztecRollup _rollup,
    IAztecOutbox _outbox,
    uint256 _checkpointCount
  ) internal {
    (uint256 proven, uint256 epoch) = getProvenTip(_rollup);
    if (proven == 0) {
      return;
    }
    uint256 firstCheckpoint = getFirstCheckpoint(_self, epoch);
    if (firstCheckpoint != 0) {
      append(_self, epoch, firstCheckpoint, proven - firstCheckpoint + 1);
    } else {
      recordFirst(_self, _rollup, _outbox, epoch, proven, _checkpointCount);
    }
  }

  /**
   * @notice Returns who earned the tip for proving a message in time
   * @dev The caller must have consumed the message with this same witness, since only the Outbox authenticates it. It
   * must also refuse to pay itself, since a proof can name any address as its prover.
   * If there is no observation and the deadline has not passed, this records one now. If the epoch is behind the proven
   * tip and has no observation at all, it can never have one, so nobody can earn the tip any more.
   * A read that fails is never an answer, since the caller chooses the gas. This also reverts if recording does not
   * cover the checkpoint, which should not happen.
   * @param _self - The observations
   * @param _rollup - The rollup
   * @param _outbox - The Outbox of the rollup
   * @param _witness - The location of the message
   * @param _deadline - The last second at which an observation earns the tip
   * @return The first prover of the checkpoint of the message, as the rollup reports it. Zero if nobody earned the tip.
   */
  function resolveProver(
    ProofObservations storage _self,
    IAztecRollup _rollup,
    IAztecOutbox _outbox,
    OutboxWitness calldata _witness,
    uint256 _deadline
  ) internal returns (address) {
    uint256 epoch = _witness.epoch;
    uint256 index = computeCheckpointIndex(_witness);
    (uint256 checkpoint, uint256 observedAt) = getObservation(_self, epoch, index);

    // forge-lint: disable-next-line(block-timestamp)
    if (checkpoint == 0 && block.timestamp <= _deadline) {
      uint256 firstCheckpoint = getFirstCheckpoint(_self, epoch);
      if (firstCheckpoint == 0) {
        (uint256 proven, uint256 provenEpoch) = getProvenTip(_rollup);
        if (provenEpoch > epoch) {
          return address(0);
        }
        if (proven != 0 && provenEpoch == epoch) {
          recordFirst(_self, _rollup, _outbox, epoch, proven, _witness.numCheckpointsInEpoch);
        }
      } else {
        append(_self, epoch, firstCheckpoint, getGreatestRootCount(_outbox, epoch));
      }
      (checkpoint, observedAt) = getObservation(_self, epoch, index);
      require(checkpoint != 0, ProofObservation__Unresolved(epoch, index));
    }

    if (checkpoint == 0 || observedAt > _deadline) {
      return address(0);
    }
    return _rollup.getFirstProvenBy(checkpoint);
  }

  /**
   * @notice Returns when a checkpoint was first observed to be proven
   * @param _self - The observations
   * @param _epoch - The epoch of the checkpoint
   * @param _index - The position of the checkpoint in the epoch, from zero
   * @return checkpointNumber - The number of the checkpoint, or zero if it was not observed
   * @return observedAt - The time of the observation, or zero if it was not observed
   */
  function getObservation(ProofObservations storage _self, uint256 _epoch, uint256 _index)
    internal
    view
    returns (uint256 checkpointNumber, uint40 observedAt)
  {
    require(_index < MAX_CHECKPOINTS, ProofObservation__IndexOutOfBounds(_index));
    uint256[8] storage words = _self.epochs[_epoch];
    for (uint256 i = 0; i < words.length; i++) {
      uint256 word = words[i];
      for (uint256 offset = OBSERVATIONS_OFFSET; offset < 256; offset += OBSERVATION_BITS) {
        uint256 count = uint8(word >> offset);
        if (count == 0) {
          return (0, 0);
        }
        if (_index < count) {
          return (uint56(word) + _index, uint40(word >> (offset + COUNT_BITS)));
        }
      }
    }
    return (0, 0);
  }

  /**
   * @notice Returns the position in its epoch, from zero, of the checkpoint that contains a message
   * @dev The top levels of an epoch tree are a tree of its checkpoints, which always has room for 32
   * @param _witness - The location of the message
   */
  function computeCheckpointIndex(OutboxWitness calldata _witness) internal pure returns (uint256) {
    uint256 pathLength = _witness.path.length;
    require(
      pathLength >= EPOCH_TREE_HEIGHT && pathLength < 256 && _witness.leafIndex >> pathLength == 0
        && _witness.numCheckpointsInEpoch <= MAX_CHECKPOINTS,
      ProofObservation__InvalidWitness()
    );
    uint256 index = _witness.leafIndex >> (pathLength - EPOCH_TREE_HEIGHT);
    require(index < _witness.numCheckpointsInEpoch, ProofObservation__InvalidWitness());
    return index;
  }

  /// @dev Adds the first observation of the epoch of the proven tip, unless it has no messages up to the tip
  function recordFirst(
    ProofObservations storage _self,
    IAztecRollup _rollup,
    IAztecOutbox _outbox,
    uint256 _epoch,
    uint256 _proven,
    uint256 _checkpointCount
  ) private {
    uint256 count = isPositionOfTip(_rollup, _outbox, _epoch, _proven, _checkpointCount)
      ? _checkpointCount
      : getGreatestRootCount(_outbox, _epoch);
    if (count != 0) {
      append(_self, _epoch, _proven - count + 1, count);
    }
  }

  /// @dev Adds an observation at the current time, unless there is already one that covers as much
  function append(ProofObservations storage _self, uint256 _epoch, uint256 _firstCheckpoint, uint256 _count) private {
    require(_count <= MAX_CHECKPOINTS, ProofObservation__TooManyCheckpoints(_epoch, _count));
    uint256[8] storage words = _self.epochs[_epoch];
    uint256 previousCount = 0;
    for (uint256 i = 0; i < words.length; i++) {
      uint256 word = words[i];
      if (word == 0) {
        word = _firstCheckpoint.toUint56() | (previousCount << FIRST_CHECKPOINT_BITS);
      }
      for (uint256 offset = OBSERVATIONS_OFFSET; offset < 256; offset += OBSERVATION_BITS) {
        uint256 count = uint8(word >> offset);
        if (count == 0) {
          uint40 observedAt = block.timestamp.toUint40();
          words[i] = word | (((uint256(observedAt) << COUNT_BITS) | _count) << offset);
          emit IRelayVault.ProofObserved(
            _epoch, _firstCheckpoint + previousCount, _firstCheckpoint + _count - 1, observedAt
          );
          return;
        }
        if (_count <= count) {
          return;
        }
        previousCount = count;
      }
    }
  }

  /// @dev Returns the last proven checkpoint and its epoch, or zeros if there is none. Reverts if it cannot read them.
  function getProvenTip(IAztecRollup _rollup) private view returns (uint256 proven, uint256 epoch) {
    proven = _rollup.getProvenCheckpointNumber();
    if (proven != 0) {
      epoch = _rollup.getEpochForCheckpoint(proven);
    }
  }

  /// @dev Returns the number of the first checkpoint of an epoch, or zero if the epoch has no observations
  function getFirstCheckpoint(ProofObservations storage _self, uint256 _epoch) private view returns (uint256) {
    return uint56(_self.epochs[_epoch][0]);
  }

  /// @dev Returns the most checkpoints of an epoch that a root in the Outbox covers, or zero if there is no root
  function getGreatestRootCount(IAztecOutbox _outbox, uint256 _epoch) private view returns (uint256 count) {
    bytes32[32] memory roots = _outbox.getRoots(_epoch);
    count = roots.length;
    while (count > 0 && roots[count - 1] == 0) {
      count--;
    }
  }

  /**
   * @dev Checks whether a count is the position of the proven tip in its epoch, from one. The root tells that the epoch
   * has at least that many proven checkpoints. The checkpoint before them being of another epoch tells that it has no
   * more. Any failure means that the count is not usable, and nothing else.
   */
  function isPositionOfTip(IAztecRollup _rollup, IAztecOutbox _outbox, uint256 _epoch, uint256 _proven, uint256 _count)
    private
    view
    returns (bool)
  {
    if (_count == 0 || _count > MAX_CHECKPOINTS || _count > _proven || gasleft() < MIN_GAS_TO_CHECK_COUNT) {
      return false;
    }
    (bool success, uint256 root) = probe(address(_outbox), abi.encodeCall(IAztecOutbox.getRootData, (_epoch, _count)));
    if (!success || root == 0) {
      return false;
    }
    if (_count == _proven) {
      return true;
    }
    uint256 previousEpoch;
    (success, previousEpoch) =
      probe(address(_rollup), abi.encodeCall(IAztecRollup.getEpochForCheckpoint, (_proven - _count)));
    return success && previousEpoch < _epoch;
  }

  function probe(address _target, bytes memory _data) private view returns (bool success, uint256 value) {
    // The rollup and its Outbox are trusted not to return huge data.
    // forge-lint: disable-next-line(return-bomb)
    (bool returned, bytes memory result) = _target.staticcall{gas: PROBE_GAS}(_data);
    success = returned && result.length == 32;
    if (success) {
      value = abi.decode(result, (uint256));
    }
  }
}
