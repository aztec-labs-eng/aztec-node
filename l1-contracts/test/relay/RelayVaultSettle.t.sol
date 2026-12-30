// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {RelayVault} from "@aztec-node/relay/RelayVault.sol";
import {RelayCall} from "@aztec-node/relay/interfaces/IRelayExecutor.sol";
import {IRelayVault, Settlement} from "@aztec-node/relay/interfaces/IRelayVault.sol";
import {RelayTerms} from "@aztec-node/relay/libraries/RelayRequestLib.sol";
import {Errors} from "@aztec/core/libraries/Errors.sol";
import {IERC20Errors} from "@oz/interfaces/draft-IERC6093.sol";
import {ERC20} from "@oz/token/ERC20/ERC20.sol";
import {FakeExecutor, SettlementFixture} from "./SettlementFixture.sol";

/// @notice A token that fails if a transfer happens before an app has all of its credits
contract WatchfulToken is ERC20("", "") {
  bytes32 private immutable APP;
  uint256 private immutable CREDITS;

  constructor(bytes32 _app, uint256 _credits) {
    APP = _app;
    CREDITS = _credits;
  }

  function _update(address _from, address _to, uint256 _amount) internal override(ERC20) {
    require(RelayVault(_from).pendingCredits(APP) == CREDITS, "too early");
    super._update(_from, _to, _amount);
  }
}

/// @notice A target that settles requests while it is called, and finishes even if that fails
contract SettlingTarget {
  address private immutable VAULT;
  bytes private settleCall;

  event Settled(bool success, bytes result);

  constructor(address _vault) {
    VAULT = _vault;
  }

  function setItems(Settlement[] calldata _items) external {
    settleCall = abi.encodeCall(IRelayVault.settle, (_items));
  }

  fallback() external {
    (bool success, bytes memory result) = VAULT.call(settleCall);
    emit Settled(success, result);
  }
}

abstract contract RelayVaultSettleBase is SettlementFixture {
  bytes32 internal constant OTHER_APP = bytes32(uint256(APP) + 1);

  address internal alice = makeAddr("alice");
  address internal bob = makeAddr("bob");

  function setUp() external {
    deploySettlement();
  }

  function expectSettled(Settlement memory _item, address _payee, uint96 _gas, uint80 _tip, uint128 _credit) internal {
    RelayCall memory relayCall;
    relayCall.request = _item.request;
    vm.expectEmit(vault);
    emit IRelayVault.RequestSettled(requestId(relayCall), _item.request.app, _payee, _gas, _tip, _credit);
  }

  function expectPending(RelayCall memory _relayCall, Settlement memory _item, uint40 _deadline) internal {
    expectSettleError(
      _item, abi.encodeWithSelector(RelayVault.RelayVault__OutcomePending.selector, requestId(_relayCall), _deadline)
    );
  }

  function alreadySettled(Settlement memory _item) internal pure returns (bytes memory) {
    return alreadyConsumed(_item.paymentWitness);
  }

  function isConsumed(Settlement memory _item) internal view returns (bool) {
    return isConsumed(_item.paymentWitness);
  }
}

/// @notice What each outcome of the execution pays
contract RelayVaultOutcomeTest is RelayVaultSettleBase {
  function test_PaysWhatTheRealExecutorCharged() external {
    RelayCall memory relayCall = buildSimpleCall(address(target));
    RelayTerms memory terms = defaultTerms();
    terms.maxTotalGasLimit = 1_000_000;
    terms.maxAztecPerGas = 1e12;
    terms.relayTip = 500;
    setTerms(relayCall, terms);
    executor.execute(relayCall, payee);
    (, uint96 gasPayment) = executor.getReceipt(requestId(relayCall));
    assertGt(gasPayment, 0);

    Settlement memory item = prove(relayCall);
    uint256 budget = uint256(terms.maxTotalGasLimit) * terms.maxAztecPerGas;
    expectSettled(item, payee, gasPayment, 500, uint128(budget - gasPayment));
    vm.prank(alice);
    settle(item);
    assertEq(token.balanceOf(payee), uint256(gasPayment) + 500);
    assertEq(relayVault.pendingCredits(APP), budget - gasPayment);
  }

  function test_ReceiptWinsAfterTheDeadline() external {
    Settlement memory item = makeExecuted(APP, alice, 700);
    vm.warp(block.timestamp + 365 days);
    expectSettled(item, alice, 700, 100, 300);
    settle(item);
    assertEq(token.balanceOf(alice), 800);
    assertEq(relayVault.pendingCredits(APP), 300);
  }

  function test_AReceiptCanChargeNothingOrAllOfTheBudget() external {
    settle(makeExecuted(APP, alice, 0));
    assertEq(token.balanceOf(alice), 100);
    assertEq(relayVault.pendingCredits(APP), 1000);
    settle(makeExecuted(APP, alice, 1000));
    assertEq(token.balanceOf(alice), 1200);
    assertEq(relayVault.pendingCredits(APP), 1000);
  }

  function test_ReturnsTheFundsOnlyAfterTheDeadline() external {
    checkRefund(fakeTerms());
  }

  function test_ReturnsTheFundsOfAnUnregisteredAuthorityOnlyAfterTheDeadline() external {
    RelayTerms memory terms = fakeTerms();
    terms.executionAuthorityId = 77;
    checkRefund(terms);
  }

  function test_UsesAnAuthorityRegisteredBetweenTwoAttempts() external {
    RelayTerms memory terms = fakeTerms();
    terms.executionAuthorityId = 77;
    RelayCall memory relayCall = makeRequest(APP, terms);
    Settlement memory item = prove(relayCall);
    expectPending(relayCall, item, terms.deadline);

    registerFakeExecutor(77).setReceipt(requestId(relayCall), alice, 700);
    settle(item);
    assertEq(token.balanceOf(alice), 800);
  }

  function test_ARegistrationDoesNotReopenARefund() external {
    RelayTerms memory terms = fakeTerms();
    terms.executionAuthorityId = 77;
    RelayCall memory relayCall = makeRequest(APP, terms);
    Settlement memory item = prove(relayCall);
    vm.warp(terms.deadline + 1);
    settle(item);

    registerFakeExecutor(77).setReceipt(requestId(relayCall), alice, 700);
    expectSettleError(item, alreadySettled(item));
  }

  /// @dev Neither before nor after the deadline. Once the executor works again, so does the settlement.
  function test_AFailedLookupIsNotAMissingReceipt() external {
    RelayTerms memory terms = fakeTerms();
    RelayCall memory relayCall = makeRequest(APP, terms);
    Settlement memory item = prove(relayCall);
    for (uint256 i = 0; i < 2; i++) {
      checkBadMode(item, FakeExecutor.Mode.Revert);
      checkBadMode(item, FakeExecutor.Mode.TakeAllGas);
      checkBadResponse(relayCall, item, hex"00");
      checkBadResponse(relayCall, item, abi.encode(0));
      checkBadResponse(relayCall, item, new bytes(63));
      checkBadResponse(relayCall, item, abi.encode(1 << 160, 0));
      checkBadResponse(relayCall, item, abi.encode(0, 1 << 96));
      vm.warp(terms.deadline + 1);
    }
    vm.etch(address(fakeExecutor), "");
    expectSettleError(item, "");
    assertFalse(isConsumed(item));
  }

  function test_SettlesOnceTheExecutorWorksAgain() external {
    RelayTerms memory terms = fakeTerms();
    Settlement memory item = prove(makeRequest(APP, terms));
    vm.warp(terms.deadline + 1);
    checkBadMode(item, FakeExecutor.Mode.Revert);
    settle(item);
    assertEq(relayVault.pendingCredits(APP), 1100);
  }

  /// @dev The caller chooses the gas. Too little can only make it fail, and never return the funds to the app.
  function test_ALookupWithoutEnoughGasIsNotAMissingReceipt() external {
    Settlement memory item = makeExecuted(APP, alice, 700);
    Settlement[] memory items = listOf(item);
    fakeExecutor.setGasToTake(300_000);
    vm.warp(block.timestamp + 1 days);
    uint256 snapshot = vm.snapshotState();
    uint256 failures = 0;
    uint256 successes = 0;
    for (uint256 gasLimit = 20_000; gasLimit <= 700_000; gasLimit += 2500) {
      try relayVault.settle{gas: gasLimit}(items) {
        assertEq(token.balanceOf(alice), 800);
        successes++;
      } catch {
        assertFalse(isConsumed(item));
        failures++;
      }
      assertEq(vm.revertToState(snapshot), true);
    }
    assertGt(failures, 0);
    assertGt(successes, 0);
  }

  function test_RejectsReceiptsThatMakeNoSense() external {
    checkInvalidReceipt(alice, 1001);
    checkInvalidReceipt(alice, type(uint96).max);
    checkInvalidReceipt(vault, 700);
    checkInvalidReceipt(vault, 0);
    checkInvalidReceipt(address(0), 1);
  }

  function checkRefund(RelayTerms memory _terms) private {
    RelayCall memory relayCall = makeRequest(APP, _terms);
    Settlement memory item = prove(relayCall);
    expectPending(relayCall, item, _terms.deadline);
    vm.warp(_terms.deadline);
    expectPending(relayCall, item, _terms.deadline);
    assertFalse(isConsumed(item));

    vm.warp(_terms.deadline + 1);
    vm.recordLogs();
    settle(item);
    (address[] memory recipients,) = getTransfers();
    assertEq(recipients.length, 0);
    assertEq(relayVault.pendingCredits(APP), 1100);
    expectSettleError(item, alreadySettled(item));
  }

  function checkBadMode(Settlement memory _item, FakeExecutor.Mode _mode) private {
    fakeExecutor.setMode(_mode);
    Settlement[] memory items = listOf(_item);
    vm.expectRevert();
    relayVault.settle{gas: 2_000_000}(items);
    assertFalse(isConsumed(_item));
    fakeExecutor.setMode(FakeExecutor.Mode.Return);
  }

  function checkBadResponse(RelayCall memory _relayCall, Settlement memory _item, bytes memory _response) private {
    fakeExecutor.setResponse(requestId(_relayCall), _response);
    expectSettleError(_item, "");
    assertFalse(isConsumed(_item));
  }

  function checkInvalidReceipt(address _payee, uint96 _gasPayment) private {
    RelayCall memory relayCall = makeRequest(APP, fakeTerms());
    setReceipt(relayCall, _payee, _gasPayment);
    bytes32 id = requestId(relayCall);
    expectSettleError(
      prove(relayCall), abi.encodeWithSelector(RelayVault.RelayVault__InvalidReceipt.selector, id, _payee, _gasPayment)
    );
  }
}

/// @notice Settlements that the target of a request makes, while the real executor calls it
contract RelayVaultNestedTest is RelayVaultSettleBase {
  /// @dev In the last second before its app could get the funds back
  function test_ATargetCannotSettleItsOwnRequest() external {
    SettlingTarget settlingTarget = new SettlingTarget(vault);
    (RelayCall memory relayCall, RelayTerms memory terms) = buildSettlingCall(settlingTarget);
    Settlement memory item = prove(relayCall);
    // The executor only takes the witness if the request asks for it.
    relayCall.requestWitness = "";
    settlingTarget.setItems(listOf(item));
    vm.warp(terms.deadline);

    bytes memory pending =
      abi.encodeWithSelector(RelayVault.RelayVault__OutcomePending.selector, requestId(relayCall), terms.deadline);
    vm.expectEmit(address(settlingTarget));
    emit SettlingTarget.Settled(false, pending);
    executor.execute(relayCall, payee);
    assertFalse(isConsumed(item));
    assertEq(relayVault.pendingCredits(APP), 0);

    (, uint96 gasPayment) = executor.getReceipt(requestId(relayCall));
    assertGt(gasPayment, 0);
    settle(item);
    assertEq(token.balanceOf(payee), uint256(gasPayment) + terms.relayTip);
    assertEq(relayVault.pendingCredits(APP), uint256(terms.maxTotalGasLimit) * terms.maxAztecPerGas - gasPayment);
  }

  function test_ATargetCanSettleAnotherRequest() external {
    SettlingTarget settlingTarget = new SettlingTarget(vault);
    (RelayCall memory relayCall,) = buildSettlingCall(settlingTarget);
    Settlement memory other = makeExecuted(OTHER_APP, alice, 700);
    settlingTarget.setItems(listOf(other));

    vm.expectEmit(address(settlingTarget));
    emit SettlingTarget.Settled(true, "");
    executor.execute(relayCall, payee);
    assertReceipt(relayCall, payee);
    assertTrue(isConsumed(other));
    assertEq(token.balanceOf(alice), 800);
    assertEq(relayVault.pendingCredits(OTHER_APP), 300);
  }

  function buildSettlingCall(SettlingTarget _target)
    private
    returns (RelayCall memory relayCall, RelayTerms memory terms)
  {
    relayCall = buildSimpleCall(address(_target));
    terms = defaultTerms();
    terms.maxAztecPerGas = 1e12;
    terms.relayTip = 500;
    setTerms(relayCall, terms);
  }
}

/// @notice Several requests in one settlement
contract RelayVaultBatchTest is RelayVaultSettleBase {
  function test_SettlesEachMessageOnce() external {
    Settlement memory item = makeExecuted(APP, alice, 700);
    Settlement[] memory twice = new Settlement[](2);
    twice[0] = item;
    twice[1] = item;
    vm.expectRevert(alreadySettled(item));
    relayVault.settle(twice);
    assertEq(token.balanceOf(alice), 0);

    settle(item);
    expectSettleError(item, alreadySettled(item));

    Settlement[] memory mixed = new Settlement[](2);
    mixed[0] = makeExecuted(OTHER_APP, bob, 700);
    mixed[1] = item;
    vm.expectRevert(alreadySettled(item));
    relayVault.settle(mixed);
    assertEq(token.balanceOf(bob), 0);
    assertEq(relayVault.pendingCredits(OTHER_APP), 0);
    assertFalse(isConsumed(mixed[0]));

    settle(mixed[0]);
    assertEq(token.balanceOf(bob), 800);
  }

  /// @dev The ID covers all the values, so a change to any of them needs another message
  function test_RejectsRequestsThatTheLedgerDidNotMake() external {
    for (uint256 i = 0; i < 6; i++) {
      Settlement memory item = makeExecuted(APP, alice, 700);
      if (i == 0) item.request.app = OTHER_APP;
      if (i == 1) item.request.salt = 0;
      if (i == 2) item.request.payloadHash = 0;
      if (i == 3) item.request.a += 1;
      if (i == 4) item.request.b += 1;
      if (i == 5) item.paymentWitness.leafIndex ^= 1;
      Settlement[] memory items = listOf(item);
      vm.expectPartialRevert(Errors.MerkleLib__InvalidRoot.selector);
      relayVault.settle(items);
    }
  }

  function test_CombinesConsecutivePaymentsToTheSamePayee() external {
    Settlement[] memory items = new Settlement[](7);
    items[0] = makeExecuted(APP, alice, 100);
    items[1] = makeExecuted(OTHER_APP, alice, 200);
    items[2] = makeExecuted(APP, bob, 300);
    // It pays nobody, so it does not separate the payments around it.
    items[3] = prove(makeRequest(OTHER_APP, fakeTerms()));
    items[4] = makeExecuted(APP, bob, 400);
    items[5] = makeExecuted(APP, alice, 500);
    items[6] = makeExecuted(APP, alice, 600);
    vm.warp(block.timestamp + 2 hours);

    vm.recordLogs();
    relayVault.settle(items);
    (address[] memory recipients, uint256[] memory amounts) = getTransfers();
    assertEq(recipients.length, 3);
    assertEq(recipients[0], alice);
    assertEq(amounts[0], 100 + 200 + 2 * 100);
    assertEq(recipients[1], bob);
    assertEq(amounts[1], 300 + 400 + 2 * 100);
    assertEq(recipients[2], alice);
    assertEq(amounts[2], 500 + 600 + 2 * 100);
    assertEq(relayVault.pendingCredits(APP), 900 + 700 + 600 + 500 + 400);
    assertEq(relayVault.pendingCredits(OTHER_APP), 800 + 1100);
  }

  /// @dev A relayer that charged nothing for a request without a tip
  function test_MakesNoTransferForAPaymentOfZero() external {
    RelayTerms memory terms = fakeTerms();
    terms.relayTip = 0;
    RelayCall memory relayCall = makeRequest(APP, terms);
    setReceipt(relayCall, bob, 0);
    Settlement[] memory items = new Settlement[](3);
    items[0] = makeExecuted(APP, alice, 100);
    items[1] = prove(relayCall);
    items[2] = makeExecuted(APP, alice, 200);

    vm.recordLogs();
    relayVault.settle(items);
    (address[] memory recipients, uint256[] memory amounts) = getTransfers();
    assertEq(recipients.length, 1);
    assertEq(recipients[0], alice);
    assertEq(amounts[0], 100 + 200 + 2 * 100);
    assertEq(relayVault.pendingCredits(APP), 900 + 1000 + 800);

    RelayCall memory singleZero = makeRequest(APP, terms);
    setReceipt(singleZero, bob, 0);
    vm.recordLogs();
    settle(prove(singleZero));
    (recipients,) = getTransfers();
    assertEq(recipients.length, 0);
    assertEq(relayVault.pendingCredits(APP), 900 + 1000 + 800 + 1000);
  }

  function test_SettlesNothing() external {
    vm.recordLogs();
    relayVault.settle(new Settlement[](0));
    assertEq(vm.getRecordedLogs().length, 0);
  }

  function test_SettlesWhileTheInboxFails() external {
    vm.mockCallRevert(address(inbox), bytes(""), "full");
    settle(makeExecuted(APP, alice, 700));
    assertEq(token.balanceOf(alice), 800);
    assertEq(relayVault.pendingCredits(APP), 300);
  }

  function test_PaysOnceAllTheRequestsAreSettled() external {
    Settlement[] memory items = new Settlement[](2);
    items[0] = makeExecuted(APP, alice, 700);
    items[1] = makeExecuted(OTHER_APP, bob, 700);
    vm.etch(address(token), address(new WatchfulToken(OTHER_APP, 300)).code);
    relayVault.settle(items);
    assertEq(token.balanceOf(alice), 800);
    assertEq(token.balanceOf(bob), 800);
  }

  function test_SingleItemPaysAfterAccounting() external {
    Settlement memory item = makeExecuted(APP, alice, 700);
    vm.etch(address(token), address(new WatchfulToken(APP, 300)).code);
    settle(item);
    assertEq(token.balanceOf(alice), 800);
    assertEq(relayVault.pendingCredits(APP), 300);
  }

  function test_RevertsAllIfAPaymentFails() external {
    Settlement[] memory items = new Settlement[](2);
    items[0] = makeExecuted(APP, alice, 700);
    items[1] = makeExecuted(APP, bob, 700);
    uint256 excess = token.balanceOf(vault) - 800;
    vm.prank(vault);
    token.transfer(address(1), excess);
    vm.expectPartialRevert(IERC20Errors.ERC20InsufficientBalance.selector);
    relayVault.settle(items);
    assertEq(token.balanceOf(alice), 0);
    assertFalse(isConsumed(items[0]));
    assertFalse(isConsumed(items[1]));
  }
}
