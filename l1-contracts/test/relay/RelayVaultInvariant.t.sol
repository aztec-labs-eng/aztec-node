// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {RelayVault} from "@aztec-node/relay/RelayVault.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {Test} from "forge-std/Test.sol";
import {VaultFixture} from "./VaultFixture.sol";

/// @notice Runs the operations of the vault, and keeps the balances that they should lead to
contract RelayVaultHandler is VaultFixture {
  uint256 public constant ACTORS = 3;

  /// @dev What the vault holds for the ledger: the balances and reservations of apps, and credits on their way
  uint256 public ledgerFunds;
  uint256 public donated;
  mapping(bytes32 app => uint256 amount) public pendingCredits;
  mapping(address beneficiary => uint256 amount) public claimable;
  mapping(address account => uint256 amount) public received;
  uint256 public messageCount;

  constructor() {
    deployVault();
  }

  function deposit(uint256 _app, uint256 _depositor, uint256 _amount) external {
    bytes32 app = appOf(_app);
    address depositor = makeAddr(string.concat("depositor", vm.toString(_depositor % ACTORS)));
    uint256 amount = bound(_amount, 1, type(uint128).max);
    mintAndApprove(depositor, amount);

    vm.recordLogs();
    vm.prank(depositor);
    relayVault.deposit(app, amount);
    assertCreditSent(app, depositor, amount, messageCount++);
    ledgerFunds += amount;
  }

  /// @dev Splits a part of the funds of the ledger as a settlement does: a payment, a pending credit and a reward
  function settle(uint256 _app, uint256 _beneficiary, uint256 _payment, uint256 _credit, uint256 _reward) external {
    uint256 payment = bound(_payment, 0, ledgerFunds);
    uint256 credit = bound(_credit, 0, ledgerFunds - payment);
    uint256 reward = bound(_reward, 0, ledgerFunds - payment - credit);
    (bytes32 app, address beneficiary) = (appOf(_app), beneficiaryOf(_beneficiary));

    accrue(app, credit, beneficiary, reward);
    vm.prank(vault);
    token.transfer(makeAddr("relayer"), payment);
    ledgerFunds -= payment + credit + reward;
    pendingCredits[app] += credit;
    claimable[beneficiary] += reward;
  }

  function pushCredits(uint256 _app) external {
    bytes32 app = appOf(_app);
    uint256 pending = pendingCredits[app];
    if (pending == 0) {
      vm.expectRevert(abi.encodeWithSelector(RelayVault.RelayVault__NoPendingCredits.selector, app));
      relayVault.pushCredits(app);
      return;
    }
    uint256 amount = pending > type(uint128).max ? type(uint128).max : pending;

    vm.recordLogs();
    relayVault.pushCredits(app);
    assertCreditSent(app, address(0), amount, messageCount++);
    pendingCredits[app] = pending - amount;
    ledgerFunds += amount;
  }

  function collect(uint256 _beneficiary) external {
    address beneficiary = beneficiaryOf(_beneficiary);
    relayVault.collect(beneficiary);
    received[beneficiary] += claimable[beneficiary];
    claimable[beneficiary] = 0;
  }

  /// @dev Tokens that nobody deposited belong to nobody
  function donate(uint256 _amount) external {
    uint256 amount = bound(_amount, 1, type(uint128).max);
    token.mint(vault, amount);
    donated += amount;
  }

  function advance(uint256 _time) external {
    vm.warp(block.timestamp + bound(_time, 1, 1 days));
  }

  function getContracts() external view returns (RelayVault, IERC20) {
    return (relayVault, token);
  }

  function appOf(uint256 _index) public pure returns (bytes32) {
    return bytes32(uint256(APP) + _index % ACTORS);
  }

  function beneficiaryOf(uint256 _index) public returns (address) {
    return makeAddr(string.concat("beneficiary", vm.toString(_index % ACTORS)));
  }
}

/// forge-config: default.invariant.runs = 64
/// forge-config: default.invariant.depth = 100
/// forge-config: default.invariant.fail-on-revert = true
contract RelayVaultInvariantTest is Test {
  RelayVaultHandler private handler;
  RelayVault private vault;
  IERC20 private token;

  function setUp() external {
    handler = new RelayVaultHandler();
    (vault, token) = handler.getContracts();

    bytes4[] memory selectors = new bytes4[](7);
    selectors[0] = RelayVaultHandler.deposit.selector;
    selectors[1] = RelayVaultHandler.settle.selector;
    selectors[2] = RelayVaultHandler.settle.selector;
    selectors[3] = RelayVaultHandler.pushCredits.selector;
    selectors[4] = RelayVaultHandler.collect.selector;
    selectors[5] = RelayVaultHandler.donate.selector;
    selectors[6] = RelayVaultHandler.advance.selector;
    targetSelector(FuzzSelector({addr: address(handler), selectors: selectors}));
    targetContract(address(handler));
  }

  /// @dev The vault has the tokens for all that it owes, and no operation takes or leaves any other
  function invariant_TokensCoverAllBalances() external {
    uint256 owed = handler.ledgerFunds();
    for (uint256 i = 0; i < handler.ACTORS(); i++) {
      owed += vault.pendingCredits(handler.appOf(i)) + vault.claimable(handler.beneficiaryOf(i));
    }
    assertEq(token.balanceOf(address(vault)), owed + handler.donated());
  }

  function invariant_BalancesOnlyChangeForTheirOwner() external {
    for (uint256 i = 0; i < handler.ACTORS(); i++) {
      bytes32 app = handler.appOf(i);
      address beneficiary = handler.beneficiaryOf(i);
      assertEq(vault.pendingCredits(app), handler.pendingCredits(app), "pending credits");
      assertEq(vault.claimable(beneficiary), handler.claimable(beneficiary), "claimable");
      assertEq(token.balanceOf(beneficiary), handler.received(beneficiary), "collected");
    }
  }
}
