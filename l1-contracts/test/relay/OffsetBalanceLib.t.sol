// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {OffsetBalance, OffsetBalanceLib} from "@aztec-node/relay/libraries/OffsetBalanceLib.sol";
import {stdError} from "forge-std/StdError.sol";
import {Test} from "forge-std/Test.sol";

contract OffsetBalanceHarness {
  using OffsetBalanceLib for OffsetBalance;

  OffsetBalance public balance;

  function add(uint256 _amount) external {
    balance.add(_amount);
  }

  function sub(uint256 _amount) external {
    balance.sub(_amount);
  }

  function get() external view returns (uint256) {
    return balance.get();
  }
}

contract OffsetBalanceLibTest is Test {
  uint256 private constant MOST = type(uint256).max - 1;

  OffsetBalanceHarness private harness = new OffsetBalanceHarness();

  function test_KeepsTheSlotInUseOnceItHadSomething() external {
    check(0, 0);
    harness.add(1);
    check(1, 2);
    harness.sub(1);
    check(0, 1);
    harness.add(5);
    harness.sub(3);
    check(2, 3);
    harness.sub(2);
    check(0, 1);
  }

  function test_ZeroDoesNotStartToUseTheSlot() external {
    harness.add(0);
    harness.sub(0);
    check(0, 0);
    harness.add(1);
    harness.sub(1);
    harness.add(0);
    harness.sub(0);
    check(0, 1);
  }

  function test_HoldsUpToOneLessThanTheMaximum() external {
    vm.expectRevert(stdError.arithmeticError);
    harness.add(type(uint256).max);
    check(0, 0);

    harness.add(MOST);
    check(MOST, type(uint256).max);
    vm.expectRevert(stdError.arithmeticError);
    harness.add(1);
    check(MOST, type(uint256).max);
    harness.sub(MOST);
    check(0, 1);

    vm.expectRevert(stdError.arithmeticError);
    harness.add(type(uint256).max);
    check(0, 1);
  }

  function test_CannotTakeMoreThanItHas() external {
    vm.expectRevert(stdError.arithmeticError);
    harness.sub(1);
    harness.add(7);
    vm.expectRevert(stdError.arithmeticError);
    harness.sub(8);
    check(7, 8);
    harness.sub(7);
    vm.expectRevert(stdError.arithmeticError);
    harness.sub(1);
    check(0, 1);
  }

  /// @dev Behaves like a plain number, whatever the amounts
  function testFuzz_ActsLikeAPlainBalance(uint256[8] memory _amounts, uint8 _signs) external {
    uint256 expected = 0;
    bool wasUsed = false;
    for (uint256 i = 0; i < _amounts.length; i++) {
      if ((_signs >> i) & 1 == 0) {
        uint256 amount = bound(_amounts[i], 0, MOST - expected);
        harness.add(amount);
        expected += amount;
        wasUsed = wasUsed || amount > 0;
      } else {
        uint256 amount = bound(_amounts[i], 0, expected);
        harness.sub(amount);
        expected -= amount;
      }
      check(expected, wasUsed ? expected + 1 : 0);
    }
  }

  function check(uint256 _amount, uint256 _raw) private view {
    assertEq(harness.get(), _amount, "amount");
    assertEq(harness.balance(), _raw, "raw value");
  }
}
