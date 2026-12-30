// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {RelayExecutor} from "@aztec-node/relay/RelayExecutor.sol";
import {RelayVault} from "@aztec-node/relay/RelayVault.sol";
import {IAztecRollup} from "@aztec-node/relay/interfaces/IAztecRollup.sol";
import {IRelayExecutor} from "@aztec-node/relay/interfaces/IRelayExecutor.sol";
import {IRelayExecutorMetadata} from "@aztec-node/relay/interfaces/IRelayExecutorMetadata.sol";
import {IRelayVault} from "@aztec-node/relay/interfaces/IRelayVault.sol";
import {FeePolicy, FeeScheduleLib} from "@aztec-node/relay/libraries/FeeScheduleLib.sol";
import {RelayRequestLib} from "@aztec-node/relay/libraries/RelayRequestLib.sol";
import {RelayWithdrawalLib} from "@aztec-node/relay/libraries/RelayWithdrawalLib.sol";
import {Constants} from "@aztec/core/libraries/ConstantsGen.sol";
import {DataStructures} from "@aztec/core/libraries/DataStructures.sol";
import {IInbox} from "@aztec/core/interfaces/messagebridge/IInbox.sol";
import {ERC20} from "@oz/token/ERC20/ERC20.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {RelayFixtures} from "./RelayFixtures.sol";
import {VaultFixture} from "./VaultFixture.sol";

/// @notice A token that calls the vault again while it sends tokens
contract ReentrantToken is ERC20("", "") {
  function _update(address _from, address _to, uint256 _amount) internal override(ERC20) {
    IRelayVault(_from).collect(_to);
    super._update(_from, _to, _amount);
  }
}

/// @notice An Inbox that calls the vault again while it takes a message
contract ReentrantInbox {
  bytes32 private immutable APP;
  bool public nestedSuccess;

  constructor(bytes32 _app) {
    APP = _app;
  }

  function sendL2Message(DataStructures.L2Actor memory, bytes32, bytes32) external returns (bytes32, uint256) {
    (nestedSuccess,) = msg.sender.call(abi.encodeCall(IRelayVault.pushCredits, (APP)));
    return (0, 0);
  }
}

abstract contract RelayVaultTestBase is VaultFixture {
  address internal alice = makeAddr("alice");
  address internal bob = makeAddr("bob");

  function setUp() external {
    deployVault();
  }
}

contract RelayVaultDeploymentTest is RelayVaultTestBase {
  function test_ReadsItsDeploymentFromTheRollup() external view {
    assertEq(relayVault.ROLLUP(), address(rollup));
    assertEq(relayVault.VERSION(), ROLLUP_VERSION);
    assertEq(relayVault.LEDGER(), LEDGER);
    assertEq(relayVault.INBOX(), address(inbox));
    assertEq(relayVault.OUTBOX(), address(outbox));
    assertEq(relayVault.AZTEC(), address(token));
    assertEq(relayVault.GOVERNANCE(), governance);
    assertEq(relayVault.DOMAIN(), RelayRequestLib.computeDomain(block.chainid, ROLLUP_VERSION, LEDGER, vault));
    assertEq(
      relayVault.WITHDRAWAL_DOMAIN(), RelayWithdrawalLib.computeDomain(block.chainid, ROLLUP_VERSION, LEDGER, vault)
    );
    assertEq(relayVault.getExecutionAuthority(0), address(executor));
  }

  function test_AnnouncesItsFirstExecutor() external {
    (address predicted, address first) = deployNextExecutor(LEDGER);
    vm.expectEmit(predicted);
    emit IRelayVault.ExecutionAuthorityRegistered(0, first);
    new RelayVault(rollup, LEDGER, governance, first);
  }

  function test_RejectsAnExecutorOfAnotherVault() external {
    vm.expectRevert(abi.encodeWithSelector(RelayVault.RelayVault__ExecutorMismatch.selector, 0, executor));
    new RelayVault(rollup, LEDGER, governance, address(executor));
  }

  function test_RejectsInvalidArguments() external {
    vm.expectRevert(abi.encodeWithSelector(RelayVault.RelayVault__InvalidLedger.selector, 0));
    new RelayVault(rollup, 0, governance, address(executor));
    vm.expectRevert(abi.encodeWithSelector(RelayVault.RelayVault__InvalidLedger.selector, Constants.P));
    new RelayVault(rollup, bytes32(Constants.P), governance, address(executor));
    vm.expectRevert(RelayVault.RelayVault__InvalidGovernance.selector);
    new RelayVault(rollup, LEDGER, address(0), address(executor));
  }

  function test_RejectsRollupsThatItDoesNotSupport() external {
    checkUnsupportedRollup(ROLLUP_VERSION, 0);
    checkUnsupportedRollup(ROLLUP_VERSION, 33);
    checkUnsupportedRollup(1 << 32, EPOCH_DURATION);
  }

  function test_AcceptsTheLimitsOfWhatItSupports() external {
    bytes32 ledger = bytes32(Constants.P - 1);
    vm.mockCall(address(rollup), abi.encodeCall(IAztecRollup.getVersion, ()), abi.encode(type(uint32).max));
    vm.mockCall(address(rollup), abi.encodeCall(IAztecRollup.getEpochDuration, ()), abi.encode(1));
    (address predicted, address first) = deployNextExecutor(ledger);
    RelayVault deployed = new RelayVault(rollup, ledger, governance, first);
    assertEq(address(deployed), predicted);
    assertEq(deployed.VERSION(), type(uint32).max);
  }

  function test_RejectsAnExecutorThatIsTheGovernance() external {
    (, address first) = deployNextExecutor(LEDGER);
    vm.expectRevert(abi.encodeWithSelector(RelayVault.RelayVault__InvalidExecutor.selector, first));
    new RelayVault(rollup, LEDGER, first, first);
  }

  function checkUnsupportedRollup(uint256 _version, uint256 _epochDuration) private {
    vm.mockCall(address(rollup), abi.encodeCall(IAztecRollup.getVersion, ()), abi.encode(_version));
    vm.mockCall(address(rollup), abi.encodeCall(IAztecRollup.getEpochDuration, ()), abi.encode(_epochDuration));
    vm.expectRevert(abi.encodeWithSelector(RelayVault.RelayVault__UnsupportedRollup.selector, _version, _epochDuration));
    new RelayVault(rollup, LEDGER, governance, address(executor));
  }

  /// @dev Deploys an executor for the vault that the next `new` creates
  function deployNextExecutor(bytes32 _ledger) private returns (address predicted, address deployed) {
    predicted = vm.computeCreateAddress(address(this), vm.getNonce(address(this)) + 1);
    deployed = address(new RelayExecutor(rollup, _ledger, predicted, 0));
  }
}

contract RelayVaultCreditsTest is RelayVaultTestBase, RelayFixtures {
  function test_DepositsSendTheSharedCredits() external {
    string memory json = readFixture("credits");
    uint256 count = countItems(json, ".credits");
    for (uint256 i = 0; i < count; i++) {
      string memory key = at(".credits", i);
      bytes32 app = vm.parseJsonBytes32(json, string.concat(key, ".app"));
      uint256 amount = vm.parseJsonUint(json, string.concat(key, ".amount"));

      DataStructures.L1ToL2Msg memory message = creditMessage(app, amount, i);
      assertEq(message.content, vm.parseJsonBytes32(json, string.concat(key, ".expected.content")), "content");
      assertEq(message.secretHash, vm.parseJsonBytes32(json, ".secretHash"), "secret hash");

      mintAndApprove(alice, amount);
      vm.recordLogs();
      vm.prank(alice);
      relayVault.deposit(app, amount);
      assertCreditSent(app, alice, amount, i);
      assertEq(token.balanceOf(alice), 0);
    }
  }

  function testFuzz_DepositsMoveTheirAmount(bytes32 _app, uint128 _amount) external {
    bytes32 app = bytes32(bound(uint256(_app), 1, Constants.P - 1));
    uint256 amount = bound(_amount, 1, type(uint128).max);
    mintAndApprove(alice, amount);
    vm.recordLogs();
    vm.prank(alice);
    relayVault.deposit(app, amount);
    assertCreditSent(app, alice, amount, 0);
    assertEq(token.balanceOf(vault), amount);
    assertEq(relayVault.pendingCredits(app), 0);
  }

  function test_AcceptsTheFirstAndLastAddresses() external {
    mintAndApprove(alice, 2);
    vm.startPrank(alice);
    relayVault.deposit(bytes32(uint256(1)), 1);
    relayVault.deposit(bytes32(Constants.P - 1), 1);
    assertEq(inbox.getTotalMessagesInserted(), 2);
  }

  function test_RejectsDepositsThatTheLedgerCannotCredit() external {
    mintAndApprove(alice, type(uint256).max);
    checkDepositFails(0, 1, abi.encodeWithSelector(RelayVault.RelayVault__InvalidApp.selector, 0));
    bytes32 notAField = bytes32(Constants.P);
    checkDepositFails(notAField, 1, abi.encodeWithSelector(RelayVault.RelayVault__InvalidApp.selector, notAField));
    checkDepositFails(APP, 0, abi.encodeWithSelector(RelayVault.RelayVault__InvalidAmount.selector, 0));
    uint256 tooMuch = uint256(type(uint128).max) + 1;
    checkDepositFails(APP, tooMuch, abi.encodeWithSelector(RelayVault.RelayVault__InvalidAmount.selector, tooMuch));
  }

  function test_DepositsNeedTheTokensAndTheMessage() external {
    token.mint(alice, 100);
    vm.prank(alice);
    vm.expectRevert();
    relayVault.deposit(APP, 100);
    assertEq(inbox.getTotalMessagesInserted(), 0);

    vm.prank(alice);
    token.approve(vault, 100);
    failInbox();
    checkDepositFails(APP, 100, "full");
    assertEq(token.balanceOf(alice), 100);
    assertEq(token.balanceOf(vault), 0);
  }

  function test_PushesAllPendingCreditsOfOneApp() external {
    bytes32 otherApp = bytes32(uint256(APP) + 1);
    accrue(APP, 100, alice, 0);
    accrue(otherApp, 7, alice, 0);

    vm.recordLogs();
    vm.prank(bob);
    relayVault.pushCredits(APP);
    assertCreditSent(APP, address(0), 100, 0);
    assertEq(relayVault.pendingCredits(APP), 0);
    assertEq(relayVault.pendingCredits(otherApp), 7);

    vm.expectRevert(abi.encodeWithSelector(RelayVault.RelayVault__NoPendingCredits.selector, APP));
    relayVault.pushCredits(APP);
  }

  function test_PushesMoreThanAMessageCanCarryInParts() external {
    uint256 most = type(uint128).max;
    accrue(APP, most + 5, alice, 0);
    vm.recordLogs();
    relayVault.pushCredits(APP);
    assertCreditSent(APP, address(0), most, 0);
    assertEq(relayVault.pendingCredits(APP), 5);
    vm.recordLogs();
    relayVault.pushCredits(APP);
    assertCreditSent(APP, address(0), 5, 1);
    assertEq(relayVault.pendingCredits(APP), 0);
  }

  function test_KeepsCreditsPendingWhileTheInboxFails() external {
    accrue(APP, 100, alice, 0);
    failInbox();
    vm.expectRevert(bytes("full"));
    relayVault.pushCredits(APP);
    assertEq(relayVault.pendingCredits(APP), 100);

    vm.clearMockedCalls();
    vm.recordLogs();
    relayVault.pushCredits(APP);
    assertCreditSent(APP, address(0), 100, 0);
  }

  function test_PushesOnceIfTheInboxCallsBack() external {
    accrue(APP, 100, alice, 0);
    ReentrantInbox reentrant = new ReentrantInbox(APP);
    vm.etch(address(inbox), address(reentrant).code);
    // The original Inbox uses the first slot.
    vm.store(address(inbox), 0, 0);
    relayVault.pushCredits(APP);
    assertFalse(ReentrantInbox(address(inbox)).nestedSuccess());
    assertEq(relayVault.pendingCredits(APP), 0);
  }

  function checkDepositFails(bytes32 _app, uint256 _amount, bytes memory _error) private {
    vm.prank(alice);
    vm.expectRevert(_error);
    relayVault.deposit(_app, _amount);
  }

  function failInbox() private {
    vm.mockCallRevert(address(inbox), abi.encodePacked(IInbox.sendL2Message.selector), "full");
  }
}

contract RelayVaultCollectTest is RelayVaultTestBase {
  function test_PaysTheBeneficiaryWhoeverCalls() external {
    token.mint(vault, 1000);
    accrue(APP, 0, alice, 300);
    accrue(APP, 0, bob, 50);

    vm.expectEmit(vault);
    emit IRelayVault.Collected(alice, 300);
    vm.prank(bob);
    relayVault.collect(alice);
    assertEq(token.balanceOf(alice), 300);
    assertEq(token.balanceOf(bob), 0);
    assertEq(relayVault.claimable(alice), 0);
    assertEq(relayVault.claimable(bob), 50);
    assertEq(token.balanceOf(vault), 700);
  }

  function test_DoesNothingWithoutABalance() external {
    token.mint(vault, 1000);
    vm.recordLogs();
    relayVault.collect(alice);
    assertEq(vm.getRecordedLogs().length, 0);
  }

  function test_KeepsTheBalanceIfTheTransferFails() external {
    accrue(APP, 0, alice, 300);
    vm.expectRevert();
    relayVault.collect(alice);
    assertEq(relayVault.claimable(alice), 300);

    token.mint(vault, 300);
    vm.mockCall(address(token), abi.encodePacked(IERC20.transfer.selector), abi.encode(false));
    vm.expectRevert();
    relayVault.collect(alice);
    assertEq(relayVault.claimable(alice), 300);
  }

  function test_PaysOnceIfTheTokenCallsBack() external {
    token.mint(vault, 1000);
    accrue(APP, 0, alice, 300);
    vm.etch(address(token), address(new ReentrantToken()).code);
    relayVault.collect(alice);
    assertEq(token.balanceOf(alice), 300);
  }
}

contract RelayVaultFeesTest is RelayVaultTestBase {
  FeePolicy[] private expected;

  function test_OnlyGovernanceSchedulesFees() external {
    vm.expectRevert(abi.encodeWithSelector(RelayVault.RelayVault__OnlyGovernance.selector, alice));
    vm.prank(alice);
    relayVault.scheduleFeePolicy(daysFromNow(8), 100, bob);
  }

  function test_NeedsMoreThanSevenDaysOfNotice() external {
    uint40 tooSoon = daysFromNow(7);
    checkScheduleFails(
      tooSoon,
      100,
      bob,
      abi.encodeWithSelector(FeeScheduleLib.FeeSchedule__NoticeTooShort.selector, tooSoon, uint256(tooSoon) + 1)
    );
    schedule(tooSoon + 1, 100, bob);
    checkPolicy(tooSoon, 0, 0, address(0));
    checkPolicy(tooSoon + 1, tooSoon + 1, 100, bob);
  }

  function test_EntriesAreInStrictOrder() external {
    uint40 first = daysFromNow(10);
    schedule(first, 100, bob);
    bytes memory error = abi.encodeWithSelector(FeeScheduleLib.FeeSchedule__NotAfterLastEntry.selector, first, first);
    checkScheduleFails(first, 200, alice, error);
    error = abi.encodeWithSelector(FeeScheduleLib.FeeSchedule__NotAfterLastEntry.selector, first - 1, first);
    checkScheduleFails(first - 1, 200, alice, error);

    schedule(first + 1, 200, alice);
    checkPolicy(first, first, 100, bob);
    checkPolicy(first + 1, first + 1, 200, alice);
    checkPolicy(type(uint40).max, first + 1, 200, alice);
  }

  function test_LimitsTheShareAndTheRecipient() external {
    uint40 time = daysFromNow(8);
    checkScheduleFails(
      time, 10_001, bob, abi.encodeWithSelector(FeeScheduleLib.FeeSchedule__InvalidShare.selector, 10_001)
    );
    bytes4 invalidRecipient = FeeScheduleLib.FeeSchedule__InvalidRecipient.selector;
    checkScheduleFails(time, 0, address(0), abi.encodeWithSelector(invalidRecipient, address(0)));
    checkScheduleFails(time, 100, vault, abi.encodeWithSelector(invalidRecipient, vault));
    schedule(time, 10_000, bob);
    schedule(time + 1, 0, bob);
  }

  /// @dev Checks every deadline around every entry, after each append, against a scan of the list
  function testFuzz_FindsThePolicyOfADeadline(uint256 _seed, uint8 _count) external {
    uint256 count = bound(_count, 0, 12);
    uint40 time = daysFromNow(7);
    checkDeadlines();
    for (uint256 i = 0; i < count; i++) {
      uint256 random = uint256(keccak256(abi.encode(_seed, i)));
      time += uint40(1 + random % 3);
      uint16 bps = uint16((random >> 8) % 10_001);
      address recipient = address(uint160(1 + (random >> 32) % 1000));
      schedule(time, bps, recipient);
      expected.push(FeePolicy({effectiveAt: time, bps: bps, recipient: recipient}));
      checkDeadlines();
    }
  }

  function checkDeadlines() private view {
    FeePolicy memory policy;
    uint256 next = 0;
    for (uint40 deadline = daysFromNow(7); deadline < daysFromNow(7) + 40; deadline++) {
      while (next < expected.length && expected[next].effectiveAt <= deadline) {
        policy = expected[next++];
      }
      checkPolicy(deadline, policy.effectiveAt, policy.bps, policy.recipient);
    }
    checkPolicy(type(uint40).max, policy.effectiveAt, policy.bps, policy.recipient);
    checkPolicy(0, 0, 0, address(0));
  }

  function schedule(uint40 _effectiveAt, uint16 _bps, address _recipient) private {
    vm.expectEmit(vault);
    emit IRelayVault.FeePolicyScheduled(_effectiveAt, _bps, _recipient);
    vm.prank(governance);
    relayVault.scheduleFeePolicy(_effectiveAt, _bps, _recipient);
  }

  function checkScheduleFails(uint40 _effectiveAt, uint16 _bps, address _recipient, bytes memory _error) private {
    vm.expectRevert(_error);
    vm.prank(governance);
    relayVault.scheduleFeePolicy(_effectiveAt, _bps, _recipient);
  }

  function checkPolicy(uint40 _deadline, uint40 _effectiveAt, uint16 _bps, address _recipient) private view {
    (uint40 effectiveAt, uint16 bps, address recipient) = relayVault.getFeePolicy(_deadline);
    assertEq(effectiveAt, _effectiveAt, "effective time");
    assertEq(bps, _bps, "share");
    assertEq(recipient, _recipient, "recipient");
  }

  function daysFromNow(uint256 _days) private view returns (uint40) {
    return uint40(block.timestamp + _days * 1 days);
  }
}

contract RelayVaultRegistryTest is RelayVaultTestBase {
  uint16 private constant ID = type(uint16).max;

  address private candidate;

  function test_OnlyGovernanceRegistersExecutors() external {
    deployCandidate();
    vm.expectRevert(abi.encodeWithSelector(RelayVault.RelayVault__OnlyGovernance.selector, alice));
    vm.prank(alice);
    relayVault.registerExecutionAuthority(ID, candidate);
  }

  function test_BindsAnExecutorToAFreshIdForGood() external {
    deployCandidate();
    assertEq(relayVault.getExecutionAuthority(ID), address(0));
    vm.expectEmit(vault);
    emit IRelayVault.ExecutionAuthorityRegistered(ID, candidate);
    vm.prank(governance);
    relayVault.registerExecutionAuthority(ID, candidate);
    assertEq(relayVault.getExecutionAuthority(ID), candidate);
    assertEq(relayVault.getExecutionAuthority(0), address(executor));

    address other = address(new RelayExecutor(rollup, LEDGER, vault, ID));
    bytes4 alreadyRegistered = RelayVault.RelayVault__AuthorityAlreadyRegistered.selector;
    checkRegisterFails(ID, other, abi.encodeWithSelector(alreadyRegistered, ID, candidate));
    checkRegisterFails(ID, candidate, abi.encodeWithSelector(alreadyRegistered, ID, candidate));
    other = address(new RelayExecutor(rollup, LEDGER, vault, 0));
    checkRegisterFails(0, other, abi.encodeWithSelector(alreadyRegistered, 0, executor));
  }

  function test_RejectsAddressesThatCannotBeExecutors() external {
    address[7] memory addresses =
      [address(0), alice, vault, address(rollup), address(inbox), address(outbox), address(token)];
    for (uint256 i = 0; i < addresses.length; i++) {
      checkRegisterFails(
        ID, addresses[i], abi.encodeWithSelector(RelayVault.RelayVault__InvalidExecutor.selector, addresses[i])
      );
    }
  }

  function test_RejectsAnExecutorOfAnotherDeployment() external {
    checkMismatch(1, new RelayExecutor(rollup, LEDGER, vault, 2));
    checkMismatch(1, new RelayExecutor(rollup, bytes32(uint256(LEDGER) + 1), vault, 1));
    checkMismatch(1, new RelayExecutor(rollup, LEDGER, alice, 1));
  }

  /// @dev Each value on its own, since a real executor cannot have only one of them wrong
  function test_ChecksEachValueOfTheExecutor() external {
    checkMismatchOf(IRelayExecutorMetadata.AUTHORITY_ID.selector, abi.encode(ID - 1));
    checkMismatchOf(IRelayExecutorMetadata.DOMAIN.selector, abi.encode(keccak256("other")));
    checkMismatchOf(IRelayExecutorMetadata.ROLLUP.selector, abi.encode(alice));
    checkMismatchOf(IRelayExecutorMetadata.VAULT.selector, abi.encode(alice));
  }

  function test_RejectsAnExecutorWithAReceiptForNothing() external {
    deployCandidate();
    bytes memory error = abi.encodeWithSelector(RelayVault.RelayVault__UnexpectedReceipt.selector, candidate);
    mockReceipt(abi.encode(alice, 0));
    checkRegisterFails(ID, candidate, error);
    mockReceipt(abi.encode(address(0), 1));
    checkRegisterFails(ID, candidate, error);
  }

  function test_RejectsAnExecutorWhoseReceiptsCannotBeRead() external {
    deployCandidate();
    mockReceipt(abi.encode(0));
    checkRegisterFails(ID, candidate, "");
    mockReceipt(abi.encode(1 << 160, 0));
    checkRegisterFails(ID, candidate, "");
    mockReceipt(abi.encode(0, 1 << 96));
    checkRegisterFails(ID, candidate, "");
    vm.mockCallRevert(candidate, abi.encodePacked(IRelayExecutor.getReceipt.selector), "broken");
    checkRegisterFails(ID, candidate, "broken");
  }

  function checkMismatchOf(bytes4 _getter, bytes memory _value) private {
    deployCandidate();
    vm.mockCall(candidate, abi.encodePacked(_getter), _value);
    checkMismatch(ID, RelayExecutor(candidate));
  }

  function checkMismatch(uint16 _id, RelayExecutor _executor) private {
    checkRegisterFails(
      _id,
      address(_executor),
      abi.encodeWithSelector(RelayVault.RelayVault__ExecutorMismatch.selector, _id, address(_executor))
    );
  }

  function checkRegisterFails(uint16 _id, address _executor, bytes memory _error) private {
    address before = relayVault.getExecutionAuthority(_id);
    vm.expectRevert(_error);
    vm.prank(governance);
    relayVault.registerExecutionAuthority(_id, _executor);
    assertEq(relayVault.getExecutionAuthority(_id), before);
  }

  function mockReceipt(bytes memory _receipt) private {
    vm.mockCall(candidate, abi.encodePacked(IRelayExecutor.getReceipt.selector), _receipt);
  }

  function deployCandidate() private {
    candidate = address(new RelayExecutor(rollup, LEDGER, vault, ID));
  }
}
