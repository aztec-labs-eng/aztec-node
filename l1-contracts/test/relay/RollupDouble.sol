// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";
import {RollupStore} from "@aztec/core/interfaces/IRollup.sol";
import {ChainTipsLib, CompressedChainTips} from "@aztec/core/libraries/compressed-data/Tips.sol";
import {TempCheckpointLog} from "@aztec/core/libraries/compressed-data/CheckpointLog.sol";
import {Constants} from "@aztec/core/libraries/ConstantsGen.sol";
import {STFLib} from "@aztec/core/libraries/rollup/STFLib.sol";
import {Epoch, Slot, TimeLib, Timestamp} from "@aztec/core/libraries/TimeLib.sol";

/**
 * @notice Moves the chain of a rollup as proposals, proofs, prunes and invalidations do, without verifying them
 * @dev It writes the storage of the rollup through the libraries of the pinned release. Tests swap it in for the code
 * of the real rollup only while they write, so all reads go to the real code.
 * What it assumes is what `propose`, `prove` and `invalidate` copy from ProposeLib, EpochProofLib and InvalidateLib:
 * the ranges that a proof can have, when it advances the tip, and when and where it inserts a root.
 */
contract RollupDouble {
  using ChainTipsLib for CompressedChainTips;
  using TimeLib for Epoch;
  using TimeLib for Slot;
  using TimeLib for Timestamp;

  IOutbox public immutable OUTBOX;

  constructor(IOutbox _outbox) {
    OUTBOX = _outbox;
  }

  function initialize(uint256 _slotDuration, uint256 _epochDuration, uint256 _proofSubmissionEpochs) external {
    TimeLib.initialize(block.timestamp, _slotDuration, _epochDuration, _proofSubmissionEpochs, 12);
    STFLib.writeGenesisFeeHeader(1e12);
  }

  /// @dev Proposes a checkpoint in the current slot
  function propose() external returns (uint256 checkpoint) {
    if (STFLib.canPruneAtTime(Timestamp.wrap(block.timestamp))) {
      STFLib.prune();
    }
    RollupStore storage store = STFLib.getStorage();
    uint256 pending = store.tips.getPending();
    Slot slot = Timestamp.wrap(block.timestamp).slotFromTimestamp();
    require(pending == 0 || slot > STFLib.getSlotNumber(pending), "slot already used");

    checkpoint = pending + 1;
    store.tips = store.tips.updatePending(checkpoint);
    TempCheckpointLog memory log;
    log.slotNumber = slot;
    STFLib.addTempCheckpointLog(log);
  }

  function prove(uint256 _start, uint256 _end, address _proverId, bytes32 _outHash) external {
    if (STFLib.canPruneAtTime(Timestamp.wrap(block.timestamp))) {
      STFLib.prune();
    }
    RollupStore storage store = STFLib.getStorage();
    Epoch epoch = STFLib.getEpochForCheckpoint(_start);
    require(epoch == STFLib.getEpochForCheckpoint(_end), "start and end in different epochs");
    require(epoch.isAcceptingProofsAtEpoch(Timestamp.wrap(block.timestamp).epochFromTimestamp()), "past deadline");
    require(epoch > Epoch.wrap(0) || _start == 1, "invalid proof of the first epoch");
    require(_start == 1 || STFLib.getEpochForCheckpoint(_start - 1) < epoch, "start is not the first of its epoch");
    require(_start - 1 <= store.tips.getProven(), "start does not build on the proven chain");
    require(_end - _start + 1 <= Constants.MAX_CHECKPOINTS_PER_EPOCH, "too many checkpoints");

    if (_end > store.tips.getProven()) {
      store.tips = store.tips.updateProven(_end);
      STFLib.recordFirstProvenBy(_end, _proverId);
      if (_outHash != bytes32(Constants.EMPTY_EPOCH_OUT_HASH)) {
        OUTBOX.insert(epoch, _end - _start + 1, _outHash);
      }
    }
  }

  function prune() external {
    require(STFLib.canPruneAtTime(Timestamp.wrap(block.timestamp)), "nothing to prune");
    STFLib.prune();
  }

  function invalidate(uint256 _checkpoint) external {
    RollupStore storage store = STFLib.getStorage();
    require(_checkpoint <= store.tips.getPending(), "not pending");
    require(_checkpoint > store.tips.getProven(), "already proven");
    store.tips = store.tips.updatePending(_checkpoint - 1);
  }
}
