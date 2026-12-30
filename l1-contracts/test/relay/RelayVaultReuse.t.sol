// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {RelayVault} from "@aztec-node/relay/RelayVault.sol";
import {RelayCall} from "@aztec-node/relay/interfaces/IRelayExecutor.sol";
import {IRelayVault, Settlement} from "@aztec-node/relay/interfaces/IRelayVault.sol";
import {RelayTerms} from "@aztec-node/relay/libraries/RelayRequestLib.sol";
import {IInbox} from "@aztec/core/interfaces/messagebridge/IInbox.sol";
import {RelayVaultTipsBase} from "./RelayVaultTips.t.sol";

/**
 * @notice Balances that are paid out in full and then grow again
 * @dev Isolation makes each call a transaction of its own.
 */
/// forge-config: default.isolate = true
/// forge-config: amsterdam.isolate = true
contract RelayVaultReuseTest is RelayVaultTipsBase {
  address private feeRecipient = makeAddr("feeRecipient");
  uint256 private count;

  function test_CreditsCanBePushedInFullAgainAndAgain() external {
    assertEq(rawCredits(APP), 0);
    settleReturning(APP, 0);
    assertEq(rawCredits(APP), 0);
    expectNoCredits(APP);

    uint256[4] memory amounts = [uint256(1), 1000, 1, 7];
    for (uint256 i = 0; i < amounts.length; i++) {
      settleReturning(APP, amounts[i]);
      assertEq(relayVault.pendingCredits(APP), amounts[i]);
      expectPushed(APP, amounts[i], i);
      assertEq(relayVault.pendingCredits(APP), 0);
      assertEq(rawCredits(APP), 1);
      expectNoCredits(APP);
      settleReturning(APP, 0);
      assertEq(rawCredits(APP), 1);
      expectNoCredits(APP);
    }
    settleReturning(APP, 3);
    settleReturning(APP, 4);
    assertEq(relayVault.pendingCredits(APP), 7);
  }

  function test_BalancesCanBeCollectedInFullAgainAndAgain() external {
    relayVault.collect(prover);
    assertEq(rawClaims(prover), 0);

    uint80[4] memory amounts = [uint80(1), 1000, 1, 7];
    uint40 deadline = uint40(block.timestamp + 1 days);
    uint256 collected = 0;
    for (uint256 i = 0; i < amounts.length; i++) {
      settleTip(amounts[i], deadline);
      assertEq(relayVault.claimable(prover), amounts[i]);
      vm.expectEmit(vault);
      emit IRelayVault.Collected(prover, amounts[i]);
      relayVault.collect(prover);
      collected += amounts[i];
      assertEq(token.balanceOf(prover), collected);
      assertEq(relayVault.claimable(prover), 0);
      assertEq(rawClaims(prover), 1);

      vm.recordLogs();
      relayVault.collect(prover);
      assertEq(vm.getRecordedLogs().length, 0);
      assertEq(token.balanceOf(prover), collected);
      assertEq(rawClaims(prover), 1);
    }
  }

  /// @dev With a fee of the whole tip, the prover accrues nothing
  function test_AProverWhoseTipsAllGoToTheProtocolUsesNoSlot() external {
    uint40 change = uint40(block.timestamp + 8 days);
    schedule(change, 10_000, feeRecipient);
    settleTip(1000, change);
    assertEq(rawClaims(prover), 0);
    assertEq(relayVault.claimable(feeRecipient), 1000);
    relayVault.collect(feeRecipient);
    assertEq(rawClaims(feeRecipient), 1);
    assertEq(token.balanceOf(feeRecipient), 1000);
  }

  function test_PushesTheMostThatAMessageCanCarryAtOnce() external {
    uint256 most = type(uint128).max;
    uint256[4] memory amounts = [most, most + 1, 2 * most, most - 1];
    uint256 index = 0;
    for (uint256 i = 0; i < amounts.length; i++) {
      accrue(APP, amounts[i], alice, 0);
      for (uint256 left = amounts[i]; left > 0;) {
        uint256 amount = left < most ? left : most;
        expectPushed(APP, amount, index++);
        left -= amount;
        assertEq(relayVault.pendingCredits(APP), left);
      }
      assertEq(rawCredits(APP), 1);
      expectNoCredits(APP);
    }
  }

  function test_AFailedPayoutChangesNothing() external {
    settleReturning(APP, 5);
    settleTip(5, uint40(block.timestamp + 1 days));
    vm.mockCallRevert(address(inbox), abi.encodePacked(IInbox.sendL2Message.selector), "full");
    vm.expectRevert(bytes("full"));
    relayVault.pushCredits(APP);
    vm.clearMockedCalls();
    vm.mockCallRevert(address(token), abi.encodeCall(token.transfer, (prover, 5)), "no transfer");
    vm.expectRevert(bytes("no transfer"));
    relayVault.collect(prover);
    vm.clearMockedCalls();
    assertEq(relayVault.pendingCredits(APP), 5);
    assertEq(relayVault.claimable(prover), 5);

    expectPushed(APP, 5, 0);
    relayVault.collect(prover);
    assertEq(token.balanceOf(prover), 5);
  }

  /// @dev Everyone leaves twice, and the vault never owes more or less than what it has
  function test_NothingStaysBehindWhenEveryoneLeaves() external {
    uint40 change = uint40(block.timestamp + 8 days);
    schedule(change, 1000, feeRecipient);
    uint256 unrelated = token.balanceOf(vault);
    vm.prank(vault);
    token.transfer(address(this), unrelated);

    uint256 deposited = 0;
    uint256 pushed = 0;
    for (uint256 round = 0; round < 2; round++) {
      for (uint256 i = 0; i < 4; i++) {
        RelayTerms memory terms = fakeTerms();
        terms.deadline = change;
        terms.latencyTip = uint80(1000 + i);
        terms.latencyDeadline = change;
        RelayCall memory relayCall = makeRequest(i % 2 == 0 ? APP : OTHER_APP, terms);
        setReceipt(relayCall, i < 2 ? alice : bob, 700 + i);
        uint256 reservation = 1000 + 100 + terms.latencyTip;
        token.mint(vault, reservation);
        deposited += reservation;
        settle(proveNext(relayCall));
        assertEq(token.balanceOf(vault), owed() + pushed, "after a settlement");
      }

      pushed += push(APP) + push(OTHER_APP);
      relayVault.collect(prover);
      relayVault.collect(feeRecipient);
      assertEq(owed(), 0, "owed");
      // The ledger on L2 has them now.
      assertEq(token.balanceOf(vault), pushed, "tokens of the pushed credits");
    }
    uint256 paid =
      token.balanceOf(alice) + token.balanceOf(bob) + token.balanceOf(prover) + token.balanceOf(feeRecipient);
    assertEq(paid + pushed, deposited, "all that was reserved");
    assertGt(token.balanceOf(feeRecipient), 0);
  }

  function owed() private view returns (uint256) {
    return relayVault.pendingCredits(APP) + relayVault.pendingCredits(OTHER_APP) + relayVault.claimable(prover)
      + relayVault.claimable(feeRecipient);
  }

  /// @dev Settles a request of which an app gets an amount back
  function settleReturning(bytes32 _app, uint256 _amount) private {
    RelayTerms memory terms = fakeTerms();
    terms.maxTotalGasLimit = 1;
    terms.maxAztecPerGas = uint64(_amount);
    terms.relayTip = 0;
    RelayCall memory relayCall = makeRequest(_app, terms);
    setReceipt(relayCall, alice, 0);
    settle(prove(relayCall));
  }

  function settleTip(uint80 _amount, uint40 _deadline) private {
    RelayTerms memory terms;
    terms.latencyTip = _amount;
    terms.latencyDeadline = _deadline;
    settle(proveNext(makeProofOnly(terms)));
  }

  /// @dev Puts a request in the next checkpoint, which is proven at once
  function proveNext(RelayCall memory _relayCall) private returns (Settlement memory) {
    include(_relayCall);
    proveAll(prover);
    relayVault.recordProvenCheckpoint();
    return itemAt(_relayCall, count++);
  }

  function push(bytes32 _app) private returns (uint256 amount) {
    amount = relayVault.pendingCredits(_app);
    relayVault.pushCredits(_app);
  }

  function expectPushed(bytes32 _app, uint256 _amount, uint256 _index) private {
    vm.recordLogs();
    relayVault.pushCredits(_app);
    assertCreditSent(_app, address(0), _amount, _index);
  }

  function expectNoCredits(bytes32 _app) private {
    vm.expectRevert(abi.encodeWithSelector(RelayVault.RelayVault__NoPendingCredits.selector, _app));
    relayVault.pushCredits(_app);
  }

  function rawCredits(bytes32 _app) private view returns (uint256) {
    return uint256(vm.load(vault, creditsSlot(_app)));
  }

  function rawClaims(address _beneficiary) private view returns (uint256) {
    return uint256(vm.load(vault, claimsSlot(_beneficiary)));
  }
}
