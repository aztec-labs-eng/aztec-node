// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {RelayCall} from "@aztec-node/relay/interfaces/IRelayExecutor.sol";
import {Settlement} from "@aztec-node/relay/interfaces/IRelayVault.sol";
import {RelayTerms} from "@aztec-node/relay/libraries/RelayRequestLib.sol";
import {MAX_WITNESS_PATH_LENGTH, OutboxWitness} from "@aztec-node/relay/RelayTypes.sol";
import {SettlementFixture, Withdrawal} from "./SettlementFixture.sol";

/**
 * @notice Prints the gas of a settlement of 1, 5 and 20 requests of the real executor, without a latency tip, and the
 * gas of a withdrawal
 * @dev `setUp` is another transaction, so the storage is cold. The cost of the transaction itself is not included. Each
 * request is in an epoch of its own, which costs more than several requests of the same epoch.
 */
contract RelayVaultGasTest is SettlementFixture {
  uint256 private constant MOST_ITEMS = 20;
  uint256 private constant PATH_LENGTH = 12;

  Settlement[] private payments;
  Settlement[] private paymentsToAll;
  Settlement[] private refunds;
  Withdrawal private withdrawal;
  Withdrawal private withdrawalToNewAccount;
  OutboxWitness private shortWitness;
  OutboxWitness private longWitness;
  OutboxWitness private newAccountWitness;

  function setUp() external {
    deploySettlement();
    for (uint256 i = 0; i < MOST_ITEMS; i++) {
      payments.push(makePayment(APP, payee));
      paymentsToAll.push(makePayment(appOf(i), payeeOf(i)));
      refunds.push(proveLong(makeCall(APP)));
    }
    withdrawal = Withdrawal({app: APP, salt: bytes32(uint256(1)), amount: 100, recipient: payee});
    shortWitness = proveMessage(withdrawalMessageHash(withdrawal), PATH_LENGTH);
    longWitness = proveMessage(withdrawalMessageHash(withdrawal), MAX_WITNESS_PATH_LENGTH);
    withdrawalToNewAccount = withdrawal;
    withdrawalToNewAccount.recipient = payeeOf(0);
    newAccountWitness = proveMessage(withdrawalMessageHash(withdrawalToNewAccount), MAX_WITNESS_PATH_LENGTH);
    // Accounts that were paid before, but only for the tests with a single one.
    accrue(APP, 1, payee, 0);
    token.mint(payee, 1);
    vm.warp(block.timestamp + 1 days);
  }

  function test_OnePayment() external {
    checkPayments(1);
  }

  function test_FivePayments() external {
    checkPayments(5);
  }

  function test_TwentyPayments() external {
    checkPayments(20);
  }

  function test_FivePaymentsToNewAccounts() external {
    checkPaymentsToAll(5);
  }

  function test_TwentyPaymentsToNewAccounts() external {
    checkPaymentsToAll(20);
  }

  function test_OneRefund() external {
    checkRefunds(1);
  }

  function test_FiveRefunds() external {
    checkRefunds(5);
  }

  function test_TwentyRefunds() external {
    checkRefunds(20);
  }

  function test_Withdrawal() external {
    measureWithdrawal("withdrawal", withdrawal, shortWitness);
  }

  function test_WithdrawalWithTheLongestPath() external {
    measureWithdrawal("withdrawal, longest path", withdrawal, longWitness);
  }

  function test_WithdrawalToANewAccountWithTheLongestPath() external {
    measureWithdrawal("withdrawal to a new account, longest path", withdrawalToNewAccount, newAccountWitness);
  }

  function checkPayments(uint256 _count) private {
    measure("payments, one app and payee", payments, _count);
    assertGt(token.balanceOf(payee), _count * 100);
  }

  function checkPaymentsToAll(uint256 _count) private {
    measure("payments, new apps and payees", paymentsToAll, _count);
    for (uint256 i = 0; i < _count; i++) {
      assertGt(token.balanceOf(payeeOf(i)), 100);
      assertGt(relayVault.pendingCredits(appOf(i)), 0);
    }
  }

  function checkRefunds(uint256 _count) private {
    measure("refunds, one app", refunds, _count);
    assertGt(relayVault.pendingCredits(APP), _count * 100);
  }

  function measure(string memory _name, Settlement[] storage _items, uint256 _count) private {
    Settlement[] memory items = new Settlement[](_count);
    for (uint256 i = 0; i < _count; i++) {
      items[i] = _items[i];
    }
    uint256 gasUsed = gasleft();
    relayVault.settle(items);
    gasUsed -= gasleft();
    emit log_named_uint(string.concat(vm.toString(_count), " ", _name), gasUsed);
  }

  function measureWithdrawal(string memory _name, Withdrawal memory _withdrawal, OutboxWitness memory _witness)
    private
  {
    bytes memory data = encodeFinalize(_withdrawal, listOf(_witness));
    uint256 gasUsed = gasleft();
    (bool success,) = vault.call(data);
    gasUsed -= gasleft();
    assertTrue(success);
    emit log_named_uint(_name, gasUsed);
    // The accounts with a balance had one unit. Reading it first would make the withdrawal cheaper.
    assertEq(token.balanceOf(_withdrawal.recipient), _withdrawal.amount + (_withdrawal.recipient == payee ? 1 : 0));
  }

  function makePayment(bytes32 _app, address _payee) private returns (Settlement memory) {
    RelayCall memory relayCall = makeCall(_app);
    executor.execute(relayCall, _payee);
    return proveLong(relayCall);
  }

  function makeCall(bytes32 _app) private returns (RelayCall memory relayCall) {
    relayCall = buildSimpleCall(address(target));
    RelayTerms memory terms = defaultTerms();
    terms.maxTotalGasLimit = 1_000_000;
    terms.maxAztecPerGas = 1e12;
    terms.relayTip = 100;
    setTerms(relayCall, terms);
    relayCall.request.app = _app;
  }

  function proveLong(RelayCall memory _relayCall) private returns (Settlement memory) {
    return Settlement({request: _relayCall.request, paymentWitness: proveRequest(_relayCall, PATH_LENGTH)});
  }

  function appOf(uint256 _index) private pure returns (bytes32) {
    return bytes32(uint256(APP) + 1 + _index);
  }

  function payeeOf(uint256 _index) private pure returns (address) {
    return address(uint160(0xbeef0000 + _index));
  }
}
