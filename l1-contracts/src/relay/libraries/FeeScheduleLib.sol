// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Math} from "@oz/utils/math/Math.sol";

/**
 * @notice A protocol fee, and the deadlines that it applies to
 * @param effectiveAt - The first deadline that it applies to. It applies until the one of the next entry.
 * @param bps - The share of each earned tip, in basis points
 * @param recipient - The account that can collect the fees
 */
struct FeePolicy {
  uint40 effectiveAt;
  uint16 bps;
  address recipient;
}

/**
 * @notice All the fees that were ever set, ordered by when they take effect
 */
struct FeeSchedule {
  FeePolicy[] policies;
}

/**
 * @title FeeScheduleLib
 * @author Aztec Labs
 * @notice Keeps the protocol fees of a vault. Entries can only be appended, and not changed or removed.
 * @dev The fee of a tip depends on the deadline of the tip, and not on when it is settled. With the notice that new
 * entries need, a request keeps the fees that it was made with, unless its deadlines are further away than that.
 */
library FeeScheduleLib {
  uint256 internal constant MIN_NOTICE = 7 days;
  uint256 internal constant MAX_BPS = 10_000;

  error FeeSchedule__NoticeTooShort(uint40 effectiveAt, uint256 earliest);
  error FeeSchedule__NotAfterLastEntry(uint40 effectiveAt, uint40 lastEffectiveAt);
  error FeeSchedule__InvalidShare(uint16 bps);
  error FeeSchedule__InvalidRecipient(address recipient);

  /**
   * @notice Appends an entry
   * @dev The contract that keeps the schedule cannot be the recipient, since it could never collect the fees
   * @param _self - The schedule
   * @param _policy - The entry to append
   */
  function append(FeeSchedule storage _self, FeePolicy memory _policy) internal {
    // forge-lint: disable-next-line(block-timestamp)
    uint256 earliest = block.timestamp + MIN_NOTICE + 1;
    require(_policy.effectiveAt >= earliest, FeeSchedule__NoticeTooShort(_policy.effectiveAt, earliest));
    require(_policy.bps <= MAX_BPS, FeeSchedule__InvalidShare(_policy.bps));
    require(
      _policy.recipient != address(0) && _policy.recipient != address(this),
      FeeSchedule__InvalidRecipient(_policy.recipient)
    );

    uint256 count = _self.policies.length;
    if (count > 0) {
      uint40 last = _self.policies[count - 1].effectiveAt;
      require(_policy.effectiveAt > last, FeeSchedule__NotAfterLastEntry(_policy.effectiveAt, last));
    }
    _self.policies.push(_policy);
  }

  /**
   * @notice Returns the last entry that is effective at a deadline
   * @param _self - The schedule
   * @param _deadline - The deadline of a tip
   * @return The entry, or an empty one if none is effective yet
   */
  function getPolicy(FeeSchedule storage _self, uint40 _deadline) internal view returns (FeePolicy memory) {
    // All entries below `low` are effective, and the ones from `high` on are not.
    uint256 low = 0;
    uint256 high = _self.policies.length;
    while (low < high) {
      uint256 middle = Math.average(low, high);
      if (_self.policies[middle].effectiveAt <= _deadline) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    return low == 0 ? FeePolicy({effectiveAt: 0, bps: 0, recipient: address(0)}) : _self.policies[low - 1];
  }
}
