// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/**
 * @notice A balance whose storage slot stays in use once it had something
 * @param raw - Zero if the balance never had anything. Otherwise the amount plus one, so one if it is empty now.
 */
struct OffsetBalance {
  uint256 raw;
}

/**
 * @title OffsetBalanceLib
 * @author Aztec Labs
 * @notice Reads and writes the balances of a vault
 * @dev Writing to a slot with a zero costs much more than changing another value. Balances are paid out in full and
 * then grow again, so with the offset only the first use of each one pays for a new slot. The offset is only in the
 * storage: all amounts here are the actual ones, and nothing is held back. The most that a balance can have is one less
 * than the maximum of its type, and more than that reverts.
 */
library OffsetBalanceLib {
  /**
   * @notice Adds to a balance. Adding zero writes nothing, so it does not start to use a slot.
   * @param _self - The balance
   * @param _amount - The amount to add
   */
  function add(OffsetBalance storage _self, uint256 _amount) internal {
    if (_amount > 0) {
      uint256 raw = _self.raw;
      _self.raw = (raw == 0 ? 1 : raw) + _amount;
    }
  }

  /**
   * @notice Takes a part of a balance, or all of it
   * @param _self - The balance
   * @param _amount - The amount to take. Reverts if it is more than the balance.
   */
  function sub(OffsetBalance storage _self, uint256 _amount) internal {
    if (_amount > 0) {
      _self.raw = encode(get(_self) - _amount);
    }
  }

  /**
   * @notice Returns the amount of a balance
   * @param _self - The balance
   * @return The amount, without the offset
   */
  function get(OffsetBalance storage _self) internal view returns (uint256) {
    uint256 raw = _self.raw;
    return raw == 0 ? 0 : raw - 1;
  }

  function encode(uint256 _amount) private pure returns (uint256) {
    return _amount + 1;
  }
}
