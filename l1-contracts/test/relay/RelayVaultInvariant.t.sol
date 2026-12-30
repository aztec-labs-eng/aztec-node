// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {RelayVault} from "@aztec-node/relay/RelayVault.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {Test} from "forge-std/Test.sol";
import {RelayVaultHandler} from "./RelayVaultHandler.sol";

/// forge-config: default.invariant.runs = 64
/// forge-config: default.invariant.depth = 100
/// forge-config: default.invariant.fail-on-revert = true
contract RelayVaultInvariantTest is Test {
  RelayVaultHandler private handler;
  RelayVault private vault;
  IERC20 private token;
  bytes4[] private selectors;

  function setUp() external {
    handler = new RelayVaultHandler();
    (vault, token) = handler.getContracts();
    addSelector(handler.deposit.selector, 1);
    addSelector(handler.request.selector, 5);
    addSelector(handler.withdraw.selector, 1);
    addSelector(handler.execute.selector, 3);
    addSelector(handler.proveEpoch.selector, 2);
    addSelector(handler.recordProof.selector, 1);
    addSelector(handler.settle.selector, 4);
    addSelector(handler.finalizeWithdrawal.selector, 2);
    addSelector(handler.pushCredits.selector, 1);
    addSelector(handler.collect.selector, 1);
    addSelector(handler.donate.selector, 1);
    addSelector(handler.advance.selector, 2);
    addSelector(handler.scheduleFee.selector, 1);
    addSelector(handler.registerLateExecutor.selector, 1);
    targetSelector(FuzzSelector({addr: address(handler), selectors: selectors}));
    targetContract(address(handler));
  }

  /// @dev The vault has the tokens for all that it owes, and no operation takes or leaves any other
  function invariant_TokensCoverAllBalances() external {
    uint256 owed = handler.available() + handler.reserved() + handler.withdrawing();
    for (uint256 i = 0; i < handler.ACTORS(); i++) {
      owed += vault.pendingCredits(handler.appOf(i)) + vault.claimable(handler.actorOf(i));
    }
    assertEq(token.balanceOf(address(vault)), owed + handler.donated());
  }

  function invariant_EachAccountGetsItsShare() external {
    for (uint256 i = 0; i < handler.ACTORS(); i++) {
      bytes32 app = handler.appOf(i);
      address actor = handler.actorOf(i);
      assertEq(vault.pendingCredits(app), handler.pendingCredits(app), "pending credits");
      assertEq(vault.claimable(actor), handler.claimable(actor), "claimable");
      assertEq(token.balanceOf(actor), handler.received(actor), "received");
    }
  }

  /// @dev Nobody could collect these
  function invariant_NothingAccruesToZeroOrToTheVault() external view {
    assertEq(vault.claimable(address(0)), 0);
    assertEq(vault.claimable(address(vault)), 0);
  }

  /// @dev Otherwise a prover could have earned the tip by waiting
  function invariant_NobodyObservesALostTip() external view {
    assertFalse(handler.hasObservedALostTip());
  }

  function addSelector(bytes4 _selector, uint256 _weight) private {
    for (uint256 i = 0; i < _weight; i++) {
      selectors.push(_selector);
    }
  }
}
