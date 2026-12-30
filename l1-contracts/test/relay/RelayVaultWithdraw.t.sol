// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {RelayVault} from "@aztec-node/relay/RelayVault.sol";
import {IRelayExecutor, RelayCall} from "@aztec-node/relay/interfaces/IRelayExecutor.sol";
import {IRelayVault, Settlement} from "@aztec-node/relay/interfaces/IRelayVault.sol";
import {RelayRequestLib, RelayTerms} from "@aztec-node/relay/libraries/RelayRequestLib.sol";
import {RelayWithdrawalLib} from "@aztec-node/relay/libraries/RelayWithdrawalLib.sol";
import {OutboxWitness} from "@aztec-node/relay/RelayTypes.sol";
import {Errors} from "@aztec/core/libraries/Errors.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {ERC20} from "@oz/token/ERC20/ERC20.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IERC20Errors} from "@oz/interfaces/draft-IERC6093.sol";
import {RelayDeployment, RelayFixtures} from "./RelayFixtures.sol";
import {RelayVaultSettleBase} from "./RelayVaultSettle.t.sol";
import {Withdrawal} from "./SettlementFixture.sol";

/// @notice A token that repeats the call to the vault while it sends tokens
contract RepeatingToken is ERC20("", "") {
  bytes private repeated;
  bool public nestedSuccess;

  function setCall(bytes calldata _call) external {
    repeated = _call;
  }

  function _update(address _from, address _to, uint256 _amount) internal override(ERC20) {
    (nestedSuccess,) = _from.call(repeated);
    super._update(_from, _to, _amount);
  }
}

abstract contract RelayVaultWithdrawBase is RelayVaultSettleBase {
  uint256 private saltCount;

  function makeWithdrawal(uint128 _amount, address _recipient) internal returns (Withdrawal memory) {
    return Withdrawal({app: APP, salt: bytes32(++saltCount), amount: _amount, recipient: _recipient});
  }

  function expectFinalizeError(Withdrawal memory _withdrawal, OutboxWitness memory _witness, bytes memory _error)
    internal
  {
    vm.expectRevert(_error);
    finalize(_withdrawal, _witness);
  }
}

contract RelayVaultWithdrawTest is RelayVaultWithdrawBase, RelayFixtures {
  function test_MatchesTheAgreedVectors() external view {
    checkVectors(readFixture("spec_vectors"));
  }

  function test_MatchesTheOtherVectors() external view {
    checkVectors(readFixture("requests"));
  }

  function checkVectors(string memory json) private view {
    uint256 count = countItems(json, ".withdrawals");
    for (uint256 i = 0; i < count; i++) {
      string memory key = at(".withdrawals", i);
      string memory expected = string.concat(key, ".expected");
      RelayDeployment memory deployment = parseDeployment(json, string.concat(key, ".deployment"));
      Withdrawal memory withdrawal = parseWithdrawal(json, string.concat(key, ".withdrawal"));

      bytes32 domain = RelayWithdrawalLib.computeDomain(
        deployment.l1ChainId, deployment.rollupVersion, deployment.ledger, deployment.vault
      );
      assertEq(domain, vm.parseJsonBytes32(json, string.concat(expected, ".domain")), "domain");
      bytes32 id = RelayWithdrawalLib.computeWithdrawalId(
        domain, withdrawal.app, withdrawal.salt, withdrawal.amount, withdrawal.recipient
      );
      assertEq(id, vm.parseJsonBytes32(json, string.concat(expected, ".withdrawalId")), "ID");
      bytes32 leaf = Hash.sha256ToField(
        RelayRequestLib.buildRequestMessage(
          deployment.l1ChainId, deployment.rollupVersion, deployment.ledger, deployment.vault, id
        )
      );
      assertEq(leaf, vm.parseJsonBytes32(json, string.concat(expected, ".leaf")), "leaf");
    }
  }

  function test_PaysTheRecipientWhoeverCalls() external {
    Withdrawal memory withdrawal = makeWithdrawal(700, alice);
    OutboxWitness memory witness = proveWithdrawal(withdrawal);
    uint256 funds = token.balanceOf(vault);

    vm.expectEmit(vault);
    emit IRelayVault.WithdrawalFinalized(withdrawalId(withdrawal), APP, alice, 700);
    vm.prank(bob);
    finalize(withdrawal, witness);
    assertEq(token.balanceOf(alice), 700);
    assertEq(token.balanceOf(bob), 0);
    assertEq(token.balanceOf(vault), funds - 700);
    assertEq(relayVault.pendingCredits(APP), 0);

    expectFinalizeError(withdrawal, witness, alreadyConsumed(witness));
    assertEq(token.balanceOf(alice), 700);
  }

  function testFuzz_PaysWhatTheAppChose(bytes32 _app, bytes32 _salt, uint128 _amount, address _recipient) external {
    vm.assume(_recipient != address(0) && _recipient != vault);
    Withdrawal memory withdrawal = Withdrawal({app: _app, salt: _salt, amount: _amount, recipient: _recipient});
    token.mint(vault, _amount);
    uint256 balance = token.balanceOf(_recipient);
    finalize(withdrawal, proveWithdrawal(withdrawal));
    assertEq(token.balanceOf(_recipient), balance + _amount);
  }

  /// @dev The ID covers all the values, so nobody can change where the funds go or how much they are
  function test_RejectsValuesThatTheAppDidNotChoose() external {
    Withdrawal memory withdrawal = makeWithdrawal(700, alice);
    OutboxWitness memory witness = proveWithdrawal(withdrawal);
    for (uint256 i = 0; i < 6; i++) {
      Withdrawal memory wrong = abi.decode(abi.encode(withdrawal), (Withdrawal));
      OutboxWitness memory wrongWitness = abi.decode(abi.encode(witness), (OutboxWitness));
      if (i == 0) wrong.app = OTHER_APP;
      if (i == 1) wrong.salt = 0;
      if (i == 2) wrong.amount += 1;
      if (i == 3) wrong.amount -= 1;
      if (i == 4) wrong.recipient = bob;
      if (i == 5) wrongWitness.leafIndex ^= 1;
      vm.expectPartialRevert(Errors.MerkleLib__InvalidRoot.selector);
      finalize(wrong, wrongWitness);
    }
    finalize(withdrawal, witness);
    assertEq(token.balanceOf(alice), 700);
  }

  function test_NeedsAProvenMessage() external {
    OutboxWitness memory witness = makeWitness(7);
    expectFinalizeError(
      makeWithdrawal(700, alice),
      witness,
      abi.encodeWithSelector(Errors.Outbox__NothingToConsumeAtEpoch.selector, witness.epoch)
    );
  }

  function test_NeedsExactlyOneWitness() external {
    Withdrawal memory withdrawal = makeWithdrawal(700, alice);
    OutboxWitness memory witness = proveWithdrawal(withdrawal);
    OutboxWitness[] memory two = new OutboxWitness[](2);
    two[0] = witness;
    two[1] = witness;
    checkWitnessCount(withdrawal, new OutboxWitness[](0));
    checkWitnessCount(withdrawal, two);
    assertFalse(isConsumed(witness));
    finalize(withdrawal, witness);
  }

  function test_PaysWithdrawalsThatOnlyDifferInTheirSalt() external {
    Withdrawal memory first = makeWithdrawal(700, alice);
    Withdrawal memory second = makeWithdrawal(700, alice);
    OutboxWitness memory firstWitness = proveWithdrawal(first);
    OutboxWitness memory secondWitness = proveWithdrawal(second);
    finalize(second, secondWitness);
    finalize(first, firstWitness);
    assertEq(token.balanceOf(alice), 1400);
    expectFinalizeError(first, firstWitness, alreadyConsumed(firstWitness));
    expectFinalizeError(second, secondWitness, alreadyConsumed(secondWitness));
  }

  function test_KeepsTheWithdrawalIfTheTransferFails() external {
    Withdrawal memory withdrawal = makeWithdrawal(700, alice);
    OutboxWitness memory witness = proveWithdrawal(withdrawal);

    vm.mockCall(address(token), abi.encodePacked(IERC20.transfer.selector), abi.encode(false));
    vm.expectRevert();
    finalize(withdrawal, witness);
    assertFalse(isConsumed(witness));
    vm.clearMockedCalls();

    uint256 excess = token.balanceOf(vault) - 699;
    vm.prank(vault);
    token.transfer(address(1), excess);
    vm.expectPartialRevert(IERC20Errors.ERC20InsufficientBalance.selector);
    finalize(withdrawal, witness);
    assertFalse(isConsumed(witness));

    token.mint(vault, 1);
    finalize(withdrawal, witness);
    assertEq(token.balanceOf(alice), 700);
    assertEq(token.balanceOf(vault), 0);
  }

  function test_PaysOnceIfTheTokenCallsBack() external {
    Withdrawal memory withdrawal = makeWithdrawal(700, alice);
    OutboxWitness memory witness = proveWithdrawal(withdrawal);
    vm.etch(address(token), address(new RepeatingToken()).code);
    // The original token uses the slot of the call.
    vm.store(address(token), bytes32(uint256(5)), 0);
    RepeatingToken(address(token)).setCall(encodeFinalize(withdrawal, listOf(witness)));
    finalize(withdrawal, witness);
    assertFalse(RepeatingToken(address(token)).nestedSuccess());
    assertEq(token.balanceOf(alice), 700);
  }

  /// @dev With values that are as close as they can be to the ones of the other kind of message
  function test_AWithdrawalIsNotARequest() external {
    Withdrawal memory withdrawal = makeWithdrawal(700, alice);
    OutboxWitness memory witness = proveWithdrawal(withdrawal);
    Settlement memory item;
    item.paymentWitness = witness;
    item.request.app = withdrawal.app;
    item.request.salt = withdrawal.salt;
    expectInvalidSettlement(item);
    item.request.payloadHash = bytes32(uint256(withdrawal.amount));
    item.request.a = uint160(withdrawal.recipient);
    expectInvalidSettlement(item);
    assertFalse(isConsumed(witness));
    finalize(withdrawal, witness);
  }

  function test_ARequestIsNotAWithdrawal() external {
    RelayCall memory relayCall = makeRequest(APP, fakeTerms());
    relayCall.request.payloadHash = bytes32(uint256(700));
    relayCall.request.a = uint160(alice);
    Settlement memory item = prove(relayCall);
    Withdrawal memory withdrawal = Withdrawal({app: APP, salt: relayCall.request.salt, amount: 700, recipient: alice});
    vm.expectPartialRevert(Errors.MerkleLib__InvalidRoot.selector);
    finalize(withdrawal, item.paymentWitness);
    assertFalse(isConsumed(item));
  }

  /// @dev Neither the outcome of a request nor its settlement depend on the withdrawals next to it
  function test_FinalizesNextToRequestsOfTheSameEpoch() external {
    bytes32[32] memory leaves;
    RelayCall memory executed = makeRequest(APP, fakeTerms());
    setReceipt(executed, bob, 700);
    RelayCall memory expired = makeRequest(APP, fakeTerms());
    Withdrawal memory first = makeWithdrawal(10, alice);
    Withdrawal memory second = makeWithdrawal(20, alice);
    leaves[0] = requestMessageHash(executed);
    leaves[1] = withdrawalMessageHash(first);
    leaves[2] = requestMessageHash(expired);
    leaves[3] = withdrawalMessageHash(second);
    (bytes32 root, OutboxWitness[] memory witnesses) = buildEpoch(7, leaves, 4);
    insertRoot(7, 4, root);

    finalize(first, witnesses[1]);
    settle(Settlement({request: executed.request, paymentWitness: witnesses[0]}));
    vm.warp(block.timestamp + 1 days);
    settle(Settlement({request: expired.request, paymentWitness: witnesses[2]}));
    finalize(second, witnesses[3]);
    assertEq(token.balanceOf(alice), 30);
    assertEq(token.balanceOf(bob), 800);
    assertEq(relayVault.pendingCredits(APP), 300 + 1100);
  }

  /// @dev The app gets out all that it did not spend, in parts and to the last unit
  function test_AnAppCanTakeAllOfItsFundsOut() external {
    uint256 others = token.balanceOf(vault);
    mintAndApprove(alice, 1101);
    vm.prank(alice);
    relayVault.deposit(APP, 1101);

    // One unit is left after the reservation of 1100.
    Settlement memory item = makeExecuted(APP, bob, 700);
    Withdrawal memory withdrawal = makeWithdrawal(1, alice);
    finalize(withdrawal, proveWithdrawal(withdrawal));
    settle(item);
    assertEq(relayVault.pendingCredits(APP), 300);

    vm.recordLogs();
    relayVault.pushCredits(APP);
    assertCreditSent(APP, address(0), 300, 1);
    withdrawal = makeWithdrawal(299, alice);
    finalize(withdrawal, proveWithdrawal(withdrawal));
    withdrawal = makeWithdrawal(1, alice);
    finalize(withdrawal, proveWithdrawal(withdrawal));
    assertEq(token.balanceOf(alice), 301);
    assertEq(token.balanceOf(bob), 800);
    assertEq(relayVault.pendingCredits(APP), 0);
    assertEq(token.balanceOf(vault), others);
  }

  function checkWitnessCount(Withdrawal memory _withdrawal, OutboxWitness[] memory _witnesses) private {
    vm.expectRevert(abi.encodeWithSelector(RelayVault.RelayVault__InvalidWitnessCount.selector, _witnesses.length));
    relayVault.finalizeWithdrawal(
      _withdrawal.app, _withdrawal.salt, _withdrawal.amount, _withdrawal.recipient, _witnesses
    );
  }

  function expectInvalidSettlement(Settlement memory _item) private {
    Settlement[] memory items = listOf(_item);
    vm.expectPartialRevert(Errors.MerkleLib__InvalidRoot.selector);
    relayVault.settle(items);
  }

  function parseWithdrawal(string memory _json, string memory _key) private pure returns (Withdrawal memory) {
    return Withdrawal({
      app: vm.parseJsonBytes32(_json, string.concat(_key, ".app")),
      salt: vm.parseJsonBytes32(_json, string.concat(_key, ".salt")),
      amount: uint128(vm.parseJsonUint(_json, string.concat(_key, ".amount"))),
      recipient: vm.parseJsonAddress(_json, string.concat(_key, ".recipient"))
    });
  }
}

/// @notice Withdrawals that a relay request finalizes through the real executor
contract RelayVaultRelayedWithdrawTest is RelayVaultWithdrawBase, RelayFixtures {
  Withdrawal private withdrawal;
  OutboxWitness private witness;
  bytes private targetCall;

  /// @dev The executor pays 1e12 units per gas at most, from a budget of a million
  function test_ARelayFinalizesTheWithdrawalOfItsTransaction() external {
    RelayCall memory relayCall = buildSharedCall();
    // The request comes first, since its message is private.
    OutboxWitness memory requestWitness = proveBoth(relayCall);
    vm.expectCall(vault, targetCall);
    executor.execute(relayCall, payee);
    assertEq(token.balanceOf(withdrawal.recipient), withdrawal.amount);

    expectFinalizeError(withdrawal, witness, alreadyConsumed(witness));
    settle(Settlement({request: relayCall.request, paymentWitness: requestWitness}));
    (, uint96 gasPayment) = executor.getReceipt(requestId(relayCall));
    assertGt(gasPayment, 0);
    assertEq(token.balanceOf(payee), uint256(gasPayment) + 200);
    assertEq(token.balanceOf(withdrawal.recipient), withdrawal.amount);
    assertEq(relayVault.pendingCredits(relayCall.request.app), 1e18 - gasPayment);
  }

  /// @dev Whoever finalizes first, the app only pays for a call that worked
  function test_ARelayThatLosesTheRaceIsRefunded() external {
    RelayCall memory relayCall = buildSharedCall();
    OutboxWitness memory requestWitness = proveBoth(relayCall);
    Settlement memory item = Settlement({request: relayCall.request, paymentWitness: requestWitness});
    finalize(withdrawal, witness);
    uint256 funds = token.balanceOf(vault);

    expectTargetError(relayCall, alreadyConsumed(witness));
    assertNoReceipt(relayCall);
    uint40 deadline = uint40(relayCall.request.b >> 80);
    expectPending(relayCall, item, deadline);

    vm.warp(deadline + 1);
    settle(item);
    assertEq(relayVault.pendingCredits(relayCall.request.app), 1e18 + 200);
    assertEq(token.balanceOf(payee), 0);
    assertEq(token.balanceOf(withdrawal.recipient), withdrawal.amount);
    assertEq(token.balanceOf(vault), funds);
  }

  /// @dev A second request for the same withdrawal message, after one that nobody could execute
  function test_AnotherRelayCanFinalizeTheSameWithdrawal() external {
    RelayCall memory first = buildSharedCall();
    expectTargetError(first, abi.encodeWithSelector(Errors.Outbox__NothingToConsumeAtEpoch.selector, witness.epoch));

    RelayCall memory second = buildSharedCall();
    second.request.salt = bytes32(uint256(first.request.salt) + 1);
    proveBoth(second);
    executor.execute(second, payee);
    assertEq(token.balanceOf(withdrawal.recipient), withdrawal.amount);
    // Its witness is valid by now, so only the lack of the message can stop it.
    first.packedWitnesses = second.packedWitnesses;
    expectTargetError(first, alreadyConsumed(witness));
    assertNoReceipt(first);
  }

  /**
   * @dev The shared call that finalizes a withdrawal, for the vault of this test. The vault of the fixture is at the
   * address of a precompile, so this changes the target and what depends on it, and the terms. The arguments and the
   * witness are the ones of the fixture.
   */
  function buildSharedCall() private returns (RelayCall memory relayCall) {
    string memory json = readFixture("execute_calls");
    string memory key = findCall(json, "finalize_withdrawal");
    bytes memory data = vm.parseJsonBytes(json, string.concat(key, ".expected.executeCalldata"));
    assertEq(bytes4(data), IRelayExecutor.execute.selector);
    (relayCall,) = abi.decode(vm.parseBytes(vm.replace(vm.toString(data), "0xae000f9b", "0x")), (RelayCall, address));

    uint256 pathLength = vm.parseJsonBytes32Array(json, string.concat(key, ".relayerInputs.witnesses[0].path")).length;
    (withdrawal.app, withdrawal.salt, withdrawal.amount, withdrawal.recipient,) =
      abi.decode(bytes.concat(relayCall.fixedArgs, bytes32(0)), (bytes32, bytes32, uint128, address, OutboxWitness[]));
    bytes memory targetArgs = vm.parseJsonBytes(json, string.concat(key, ".expected.targetArgs"));
    (,,,, OutboxWitness[] memory witnesses) =
      abi.decode(targetArgs, (bytes32, bytes32, uint128, address, OutboxWitness[]));
    assertEq(witnesses[0].path.length, pathLength);
    witness = witnesses[0];
    targetCall = encodeFinalize(withdrawal, witnesses);
    assertEq(targetCall, bytes.concat(IRelayVault.finalizeWithdrawal.selector, targetArgs), "arguments");

    // The target is the only part of the descriptor that changes.
    uint256 targetMask = uint256(type(uint160).max) << 48;
    uint256 descriptor = uint256(relayCall.descriptor);
    relayCall.descriptor = bytes32(descriptor & ~targetMask | uint256(uint160(vault)) << 48);
    relayCall.messageDigest = Hash.sha256ToField(abi.encode(withdrawalMessageHash(withdrawal)));
    RelayTerms memory terms = defaultTerms();
    terms.maxTotalGasLimit = 1_000_000;
    terms.maxAztecPerGas = 1e12;
    terms.relayTip = 200;
    setTerms(relayCall, terms);
    seal(relayCall);
  }

  /// @dev Puts the messages of the request and of the withdrawal in one tree, next to each other
  function proveBoth(RelayCall memory _relayCall) private returns (OutboxWitness memory requestWitness) {
    bytes32 requestLeaf = requestMessageHash(_relayCall);
    bytes32 withdrawalLeaf = withdrawalMessageHash(withdrawal);
    // The fixture has the last leaf of the tree, whose sibling is the one before it.
    witness.path[0] = requestLeaf;
    requestWitness = witness;
    requestWitness.path[0] = withdrawalLeaf;
    requestWitness.leafIndex--;
    bytes32 root = computeRoot(withdrawalLeaf, witness);
    assertEq(computeRoot(requestLeaf, requestWitness), root);
    insertRoot(witness.epoch, witness.numCheckpointsInEpoch, root);

    _relayCall.packedWitnesses = packWitness(witness);
    targetCall = encodeFinalize(withdrawal, listOf(witness));
  }

  function expectTargetError(RelayCall memory _relayCall, bytes memory _error) private {
    expectError(_relayCall, abi.encodeWithSelector(IRelayExecutor.TargetCallFailed.selector, _error));
  }

  function findCall(string memory _json, string memory _name) private view returns (string memory) {
    uint256 count = countItems(_json, ".calls");
    for (uint256 i = 0; i < count; i++) {
      string memory key = at(".calls", i);
      if (keccak256(bytes(vm.parseJsonString(_json, string.concat(key, ".name")))) == keccak256(bytes(_name))) {
        return key;
      }
    }
    revert("no such call");
  }
}
