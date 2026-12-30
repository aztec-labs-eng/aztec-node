// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IAztecRollup} from "@aztec-node/relay/interfaces/IAztecRollup.sol";
import {RelayExecutor} from "@aztec-node/relay/RelayExecutor.sol";
import {RelayVault} from "@aztec-node/relay/RelayVault.sol";
import {IRelayExecutor, RelayCall} from "@aztec-node/relay/interfaces/IRelayExecutor.sol";
import {RelayCallLib} from "@aztec-node/relay/libraries/RelayCallLib.sol";
import {Errors} from "@aztec/core/libraries/Errors.sol";
import {IRelayVault, Settlement} from "@aztec-node/relay/interfaces/IRelayVault.sol";
import {RelayTerms} from "@aztec-node/relay/libraries/RelayRequestLib.sol";
import {REQUIRE_PROVEN_FLAG} from "@aztec-node/relay/RelayTypes.sol";
import {IERC20Errors} from "@oz/interfaces/draft-IERC6093.sol";
import {SettlingTarget} from "./RelayVaultSettle.t.sol";
import {RelayVaultTipsBase} from "./RelayVaultTips.t.sol";

contract RelayAtomicSettlementTest is RelayVaultTipsBase {
  uint256 private executions;

  function runTarget() external {
    executions++;
  }

  function test_PaysAndConsumesWithoutKeepingAReceipt() external {
    RelayCall memory relayCall = provenCall();
    RelayTerms memory terms = defaultTerms();
    terms.relayTip = 500;
    setTerms(relayCall, terms);
    Settlement memory item = prove(relayCall);
    bytes32 id = requestId(relayCall);
    vm.expectEmit(true, true, true, false, address(executor));
    emit IRelayExecutor.CallExecuted(id, APP, address(this), payee, 0, 0);
    vm.expectEmit(true, true, true, false, vault);
    emit IRelayVault.RequestSettled(id, APP, payee, 0, 0, 0);
    executor.executeAndSettle(relayCall, payee);
    assertEq(executions, 1);
    assertTrue(isConsumed(item));
    assertNoReceipt(relayCall);
    uint256 paid = token.balanceOf(payee);
    assertGt(paid, terms.relayTip);
    assertEq(
      paid + relayVault.pendingCredits(APP), uint256(terms.maxTotalGasLimit) * terms.maxAztecPerGas + terms.relayTip
    );
    expectSettleError(item, alreadySettled(item));
    checkReplay(relayCall, true);
  }

  function test_TheTargetCannotSettleBeforeItReturns() external {
    SettlingTarget settlingTarget = new SettlingTarget(vault);
    RelayCall memory relayCall = buildCall(address(settlingTarget), 0x11223344, REQUIRE_PROVEN_FLAG, 0, "");
    Settlement memory item = prove(relayCall);
    settlingTarget.setItems(listOf(item));
    uint40 deadline = defaultTerms().deadline;
    vm.warp(deadline);
    vm.expectEmit(address(settlingTarget));
    emit SettlingTarget.Settled(
      false, abi.encodeWithSelector(RelayVault.RelayVault__OutcomePending.selector, requestId(relayCall), deadline)
    );
    executor.executeAndSettle(relayCall, payee);
    assertTrue(isConsumed(item));
    assertGt(token.balanceOf(payee), 0);
    assertNoReceipt(relayCall);
  }

  function test_RegularExecutionStillRequiresSeparateSettlement() external {
    RelayCall memory relayCall = provenCall();
    Settlement memory item = prove(relayCall);
    executor.execute(relayCall, payee);
    assertFalse(isConsumed(item));
    checkReplay(relayCall, false);
    settle(item);
    assertReceipt(relayCall, payee);
    assertTrue(isConsumed(item));
  }

  function test_AProofExtensionCannotExecuteTheRequestAgain() external {
    RelayCall memory relayCall = provenCall();
    RelayTerms memory terms = defaultTerms();
    terms.latencyTip = 1000;
    terms.latencyDeadline = terms.deadline;
    setTerms(relayCall, terms);
    // The rollup double only prices the genesis checkpoint.
    vm.mockCall(
      address(rollup), abi.encodeCall(IAztecRollup.getEthPerFeeAsset, ()), abi.encode(rollup.getEthPerFeeAsset())
    );
    include(relayCall);
    proveAll(prover);
    Settlement memory item = itemAt(relayCall, 0);
    relayCall.requestWitness = packWitness(item.paymentWitness);
    executor.executeAndSettle(relayCall, payee);
    assertEq(relayVault.claimable(prover), 1000);
    include(provenCall());
    proveAll(bob);
    Settlement memory extended = itemAt(relayCall, 0);
    relayCall.requestWitness = packWitness(extended.paymentWitness);
    assertTrue(isConsumed(extended));
    checkReplay(relayCall, true);
  }

  function test_FailedPaymentRollsBackTheTargetAndAllowsRetry() external {
    RelayCall memory relayCall = provenCall();
    Settlement memory item = prove(relayCall);
    uint256 funds = token.balanceOf(vault);
    vm.prank(vault);
    token.transfer(alice, funds);
    vm.expectPartialRevert(IERC20Errors.ERC20InsufficientBalance.selector);
    executor.executeAndSettle(relayCall, payee);
    assertEq(executions, 0);
    assertNoReceipt(relayCall);
    assertFalse(isConsumed(item));
    assertEq(relayVault.pendingCredits(APP), 0);
    vm.prank(alice);
    token.transfer(vault, funds);
    executor.executeAndSettle(relayCall, payee);
    assertEq(executions, 1);
    assertTrue(isConsumed(item));
  }

  function test_RevertWhen_TheRequestCanBeExecutedWithoutItsWitness() external {
    RelayCall memory relayCall = buildCall(address(this), this.runTarget.selector, 0, 0, "");
    vm.expectRevert(RelayExecutor.RelayExecutor__SettleRequiresProven.selector);
    executor.executeAndSettle(relayCall, payee);
    assertEq(executions, 0);
    executor.execute(relayCall, payee);
    assertReceipt(relayCall, payee);
  }

  function test_RequiresTheWitnessOfThePayment() external {
    RelayCall memory relayCall = provenCall();
    vm.expectRevert(RelayCallLib.RelayCall__InvalidRequestWitness.selector);
    executor.executeAndSettle(relayCall, payee);
    Settlement memory item = prove(relayCall);
    RelayCall memory other = provenCall();
    other.requestWitness = relayCall.requestWitness;
    vm.expectPartialRevert(Errors.MerkleLib__InvalidRoot.selector);
    executor.executeAndSettle(other, payee);
    assertFalse(isConsumed(item));
    assertEq(executions, 0);
  }

  function test_AtomicExecutionsInOneTransactionKeepOtherReceipts() external {
    RelayCall memory deferred = provenCall();
    prove(deferred);
    executor.execute(deferred, alice);
    for (uint256 length = 5; length <= 28; length += 23) {
      RelayCall memory relayCall = provenCall();
      proveRequest(relayCall, length);
      executor.executeAndSettle(relayCall, payee);
      assertNoReceipt(relayCall);
      assertReceipt(deferred, alice);
    }
    assertEq(executions, 3);
  }

  function test_ReservesGasForSettlementBeforeCallingTheTarget() external {
    RelayCall memory relayCall = provenCall();
    Settlement memory item = prove(relayCall);
    vm.expectPartialRevert(RelayExecutor.RelayExecutor__InsufficientGas.selector);
    executor.executeAndSettle{gas: TARGET_GAS + 260_000}(relayCall, payee);
    assertFalse(isConsumed(item));
    assertEq(executions, 0);
  }

  function checkReplay(RelayCall memory _relayCall, bool _settled) private {
    bytes4 reason = _settled
      ? RelayCallLib.RelayCall__MessageAlreadyConsumed.selector
      : RelayExecutor.RelayExecutor__AlreadyExecuted.selector;
    vm.expectPartialRevert(reason);
    executor.execute(_relayCall, bob);
    vm.expectPartialRevert(reason);
    executor.executeAndSettle(_relayCall, bob);
    assertEq(executions, 1);
  }

  function provenCall() private returns (RelayCall memory) {
    return buildCall(address(this), this.runTarget.selector, REQUIRE_PROVEN_FLAG, 0, "");
  }
}
