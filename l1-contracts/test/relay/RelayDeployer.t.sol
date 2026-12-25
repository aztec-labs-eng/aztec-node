// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {RelayDeployer} from "@aztec-node/relay/RelayDeployer.sol";
import {RelayExecutor} from "@aztec-node/relay/RelayExecutor.sol";
import {RelayVault} from "@aztec-node/relay/RelayVault.sol";
import {RelayCall} from "@aztec-node/relay/interfaces/IRelayExecutor.sol";
import {RelayRequestLib, RelayTerms} from "@aztec-node/relay/libraries/RelayRequestLib.sol";
import {RelayWithdrawalLib} from "@aztec-node/relay/libraries/RelayWithdrawalLib.sol";
import {Constants} from "@aztec/core/libraries/ConstantsGen.sol";
import {SettlementFixture} from "./SettlementFixture.sol";

/// @notice Deploys from an account, as a real deployment does
contract RelayDeployerTest is SettlementFixture {
  uint64 private constant FIRST_NONCE = 7;

  address private account = makeAddr("account");
  uint64 private nonce = FIRST_NONCE;

  function setUp() external {
    // For the rollup and its contracts. The pair that it deploys is only another one here.
    deployVault();
    vm.setNonce(account, FIRST_NONCE);
  }

  function test_TheContractsKnowEachOther() external {
    address expectedVault = predictVault();
    (address deployer, bytes memory reason) = deploy(LEDGER, governance, expectedVault);
    assertEq(reason, "");
    RelayVault created = RelayVault(RelayDeployer(deployer).VAULT());
    RelayExecutor itsExecutor = RelayExecutor(RelayDeployer(deployer).EXECUTOR());
    assertEq(address(created), expectedVault);
    assertEq(address(itsExecutor), vm.computeCreateAddress(deployer, 1));

    assertEq(created.ROLLUP(), address(rollup));
    assertEq(created.VERSION(), ROLLUP_VERSION);
    assertEq(created.LEDGER(), LEDGER);
    assertEq(created.INBOX(), address(inbox));
    assertEq(created.OUTBOX(), address(outbox));
    assertEq(created.AZTEC(), address(token));
    assertEq(created.GOVERNANCE(), governance);
    assertEq(created.getExecutionAuthority(0), address(itsExecutor));
    assertEq(created.DOMAIN(), RelayRequestLib.computeDomain(block.chainid, ROLLUP_VERSION, LEDGER, address(created)));
    assertEq(
      created.WITHDRAWAL_DOMAIN(),
      RelayWithdrawalLib.computeDomain(block.chainid, ROLLUP_VERSION, LEDGER, address(created))
    );

    assertEq(itsExecutor.AUTHORITY_ID(), 0);
    assertEq(itsExecutor.ROLLUP(), created.ROLLUP());
    assertEq(itsExecutor.VERSION(), created.VERSION());
    assertEq(address(itsExecutor.OUTBOX()), created.OUTBOX());
    assertEq(itsExecutor.LEDGER(), created.LEDGER());
    assertEq(itsExecutor.VAULT(), address(created));
    assertEq(itsExecutor.DOMAIN(), created.DOMAIN());
  }

  function test_TellsWhatItDeployed() external {
    address expectedVault = predictVault();
    address deployer = vm.computeCreateAddress(account, nonce);
    vm.expectEmit(deployer);
    emit RelayDeployer.RelayDeployed(expectedVault, vm.computeCreateAddress(deployer, 1));
    deploy(LEDGER, governance, expectedVault);
  }

  function test_ARequestGoesThroughTheDeployedContracts() external {
    (address deployer,) = deploy(LEDGER, governance, predictVault());
    executor = RelayExecutor(RelayDeployer(deployer).EXECUTOR());
    relayVault = RelayVault(RelayDeployer(deployer).VAULT());
    vault = address(relayVault);
    mintAndApprove(account, 1e30);
    vm.prank(account);
    relayVault.deposit(APP, 1e30);

    RelayCall memory relayCall = buildSimpleCall(address(target));
    RelayTerms memory terms = defaultTerms();
    terms.maxAztecPerGas = 1e12;
    terms.relayTip = 500;
    setTerms(relayCall, terms);
    executor.execute(relayCall, payee);
    (, uint96 gasPayment) = executor.getReceipt(requestId(relayCall));
    settle(prove(relayCall));
    assertEq(token.balanceOf(payee), uint256(gasPayment) + 500);
    assertEq(relayVault.pendingCredits(APP), uint256(terms.maxTotalGasLimit) * terms.maxAztecPerGas - gasPayment);
  }

  function test_LeavesNothingBehindIfTheVaultIsNotTheExpectedOne() external {
    address actual = predictVault();
    address expected = makeAddr("another vault");
    checkFails(LEDGER, governance, expected, unexpectedVault(expected, actual));
    checkFails(LEDGER, governance, address(0), unexpectedVault(address(0), predictVault()));
  }

  function test_AFailedDeploymentNeedsAnotherPrediction() external {
    address firstVault = predictVault();
    checkFails(
      LEDGER, address(0), firstVault, abi.encodeWithSelector(RelayVault.RelayVault__InvalidGovernance.selector)
    );

    address secondVault = predictVault();
    assertNotEq(secondVault, firstVault);
    checkFails(LEDGER, governance, firstVault, unexpectedVault(firstVault, secondVault));

    (address deployer, bytes memory reason) = deploy(LEDGER, governance, predictVault());
    assertEq(reason, "");
    assertGt(deployer.code.length, 0);
  }

  function test_LeavesNothingBehindIfTheArgumentsAreInvalid() external {
    bytes4 invalidLedger = RelayExecutor.RelayExecutor__InvalidLedger.selector;
    checkFails(0, governance, predictVault(), abi.encodeWithSelector(invalidLedger, 0));
    checkFails(bytes32(Constants.P), governance, predictVault(), abi.encodeWithSelector(invalidLedger, Constants.P));
    // Only the vault rejects this one, once the executor exists.
    checkFails(
      LEDGER, address(0), predictVault(), abi.encodeWithSelector(RelayVault.RelayVault__InvalidGovernance.selector)
    );
  }

  function test_TakesNoFundsOrCalls() external {
    (address deployer,) = deploy(LEDGER, governance, predictVault());
    vm.deal(account, 1 ether);
    vm.startPrank(account);
    (bool success,) = deployer.call{value: 1}("");
    assertFalse(success);
    (success,) = deployer.call("");
    assertFalse(success);
  }

  function checkFails(bytes32 _ledger, address _governance, address _expectedVault, bytes memory _error) private {
    address deployer = vm.computeCreateAddress(account, nonce);
    (address created, bytes memory reason) = deploy(_ledger, _governance, _expectedVault);
    assertEq(created, address(0));
    assertEq(reason, _error);
    assertEq(deployer.code.length, 0);
    assertEq(vm.computeCreateAddress(deployer, 1).code.length, 0);
    assertEq(vm.computeCreateAddress(deployer, 2).code.length, 0);
  }

  function unexpectedVault(address _expected, address _actual) private pure returns (bytes memory) {
    return abi.encodeWithSelector(RelayDeployer.RelayDeployer__UnexpectedVault.selector, _expected, _actual);
  }

  /// @dev The vault of the next deployment
  function predictVault() private view returns (address) {
    return vm.computeCreateAddress(vm.computeCreateAddress(account, nonce), 2);
  }

  /// @dev Returns the zero address and the error if it fails. As in a transaction, the nonce is used in any case.
  function deploy(bytes32 _ledger, address _governance, address _expectedVault)
    private
    returns (address created, bytes memory reason)
  {
    bytes memory code = bytes.concat(
      vm.getCode("RelayDeployer.sol:RelayDeployer"), abi.encode(rollup, _ledger, _governance, _expectedVault)
    );
    vm.prank(account);
    assembly {
      created := create(0, add(code, 32), mload(code))
    }
    if (created == address(0)) {
      assembly {
        reason := mload(0x40)
        mstore(reason, returndatasize())
        returndatacopy(add(reason, 32), 0, returndatasize())
        mstore(0x40, and(add(add(reason, returndatasize()), 63), not(31)))
      }
    }
    nonce++;
    assertEq(vm.getNonce(account), nonce);
  }
}
