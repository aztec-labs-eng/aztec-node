// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {RelayRollupMock} from "@aztec-node/mock/RelayRollupMock.sol";
import {RelayExecutor} from "@aztec-node/relay/RelayExecutor.sol";
import {RelayFactory} from "@aztec-node/relay/RelayFactory.sol";
import {RelayVault} from "@aztec-node/relay/RelayVault.sol";
import {IAztecRollup} from "@aztec-node/relay/interfaces/IAztecRollup.sol";
import {RelayCall} from "@aztec-node/relay/interfaces/IRelayExecutor.sol";
import {IRelayFactory} from "@aztec-node/relay/interfaces/IRelayFactory.sol";
import {RelayRequestLib, RelayTerms} from "@aztec-node/relay/libraries/RelayRequestLib.sol";
import {RelayWithdrawalLib} from "@aztec-node/relay/libraries/RelayWithdrawalLib.sol";
import {Constants} from "@aztec/core/libraries/ConstantsGen.sol";
import {SettlementFixture} from "./SettlementFixture.sol";

/// @notice A rollup that tries to deploy another pair whenever a constructor reads its version
contract ReentrantRollup {
  address private immutable FACTORY;
  address public immutable getOutbox = address(this);
  address public immutable getInbox = address(this);
  address public immutable getFeeAsset = address(this);
  uint256 public constant getEpochDuration = 32;

  bytes private deployment;

  constructor(address _factory) {
    FACTORY = _factory;
  }

  function setDeployment(bytes calldata _deployment) external {
    deployment = _deployment;
  }

  function getVersion() external returns (uint256) {
    // Enough for a deployment. It has a limit since a static call that writes takes all of its gas.
    (bool success,) = FACTORY.call{gas: 50_000_000}(deployment);
    return success ? 0 : 6;
  }
}

/// @notice Deploys several pairs in one transaction
contract Batcher {
  function deployEach(IRelayFactory _factory, IAztecRollup[] calldata _rollups, bytes[2] calldata _codes) external {
    for (uint256 i = 0; i < _rollups.length; i++) {
      (address vault,) = _factory.predictNextDeployment();
      _factory.deploy(_rollups[i], bytes32(i + 1), msg.sender, vault, _codes[0], _codes[1]);
    }
  }
}

contract RelayFactoryTest is SettlementFixture {
  RelayFactory private factory = new RelayFactory();
  bytes private executorCode = vm.getCode("RelayExecutor.sol:RelayExecutor");
  bytes private vaultCode = vm.getCode("RelayVault.sol:RelayVault");
  address private account = makeAddr("account");

  function setUp() external {
    // For the rollup and its contracts. The pair that it deploys is only another one here.
    deployVault();
  }

  /// @dev If this fails, a change moved the factory to another address. See "The factory" in the README.
  function test_AcceptsTheCodeOfThisRelease() external view {
    assertEq(factory.EXECUTOR_CODE_HASH(), keccak256(executorCode), "update EXECUTOR_CODE_HASH");
    assertEq(factory.VAULT_CODE_HASH(), keccak256(vaultCode), "update VAULT_CODE_HASH");
  }

  function test_TheContractsKnowEachOther() external {
    (address expectedVault, address expectedExecutor) = factory.predictNextDeployment();
    (address newVault, address newExecutor) = deploy(rollup, LEDGER, governance, expectedVault);
    assertEq(newVault, expectedVault);
    assertEq(newExecutor, expectedExecutor);

    RelayVault created = RelayVault(newVault);
    assertEq(created.ROLLUP(), address(rollup));
    assertEq(created.VERSION(), ROLLUP_VERSION);
    assertEq(created.LEDGER(), LEDGER);
    assertEq(created.INBOX(), address(inbox));
    assertEq(created.OUTBOX(), address(outbox));
    assertEq(created.AZTEC(), address(token));
    assertEq(created.GOVERNANCE(), governance);
    assertEq(created.getExecutionAuthority(0), newExecutor);
    assertEq(created.DOMAIN(), RelayRequestLib.computeDomain(block.chainid, ROLLUP_VERSION, LEDGER, newVault));
    assertEq(
      created.WITHDRAWAL_DOMAIN(), RelayWithdrawalLib.computeDomain(block.chainid, ROLLUP_VERSION, LEDGER, newVault)
    );

    RelayExecutor itsExecutor = RelayExecutor(newExecutor);
    assertEq(itsExecutor.AUTHORITY_ID(), 0);
    assertEq(itsExecutor.ROLLUP(), created.ROLLUP());
    assertEq(itsExecutor.VERSION(), created.VERSION());
    assertEq(address(itsExecutor.OUTBOX()), created.OUTBOX());
    assertEq(itsExecutor.LEDGER(), created.LEDGER());
    assertEq(itsExecutor.VAULT(), newVault);
    assertEq(itsExecutor.DOMAIN(), created.DOMAIN());
  }

  function test_TellsWhatItDeployed() external {
    (address expectedVault, address expectedExecutor) = factory.predictNextDeployment();
    vm.expectEmit(address(factory));
    emit IRelayFactory.RelayDeployed(expectedVault, expectedExecutor);
    deploy(rollup, LEDGER, governance, expectedVault);
  }

  function test_ARequestGoesThroughTheDeployedContracts() external {
    (address newVault, address newExecutor) = deployNext();
    executor = RelayExecutor(newExecutor);
    relayVault = RelayVault(newVault);
    vault = newVault;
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

  function test_AnyoneCanDeployAgainAndTheAddressesOnlyDependOnTheNumber() external {
    for (uint256 i = 0; i < 4; i++) {
      (address expectedVault, address expectedExecutor) = factory.predictNextDeployment();
      assertEq(expectedExecutor, vm.computeCreateAddress(address(factory), 1 + 2 * i));
      assertEq(expectedVault, vm.computeCreateAddress(address(factory), 2 + 2 * i));

      vm.prank(address(uint160(1000 + i)));
      (address newVault, address newExecutor) =
        deploy(rollup, bytes32(i + 1), address(uint160(2000 + i)), expectedVault);
      assertEq(newVault, expectedVault);
      assertEq(newExecutor, expectedExecutor);
    }
  }

  function test_FactoriesDoNotShareTheirNumbers() external {
    RelayFactory other = new RelayFactory();
    (address otherVault, address otherExecutor) = other.predictNextDeployment();
    deployNext();
    (address vaultAfter, address executorAfter) = other.predictNextDeployment();
    assertEq(vaultAfter, otherVault);
    assertEq(executorAfter, otherExecutor);
  }

  function test_DeploysSeveralPairsInOneTransaction() external {
    IAztecRollup[] memory rollups = new IAztecRollup[](3);
    for (uint256 i = 0; i < rollups.length; i++) {
      rollups[i] = IAztecRollup(address(new RelayRollupMock(i + 1, 1)));
    }
    new Batcher().deployEach(factory, rollups, [executorCode, vaultCode]);
    for (uint256 i = 0; i < rollups.length; i++) {
      assertEq(RelayVault(vm.computeCreateAddress(address(factory), 2 + 2 * i)).ROLLUP(), address(rollups[i]));
    }
    deployNext();
  }

  /// @dev The encoding of the nonce in an address changes at 128, 256, 65,536 and 16,777,216. The nonces of the pairs
  /// around those are on both sides of the change.
  function test_PredictsTheAddressesWhereTheEncodingOfTheNonceChanges() external {
    uint24[14] memory numbers =
      [0, 1, 62, 63, 64, 126, 127, 128, 32_766, 32_767, 32_768, 8_388_606, 8_388_607, 8_388_608];
    for (uint256 i = 0; i < numbers.length; i++) {
      setDeploymentCount(numbers[i]);
      deployNext();
    }
  }

  function testFuzz_PredictsTheAddresses(uint32 _number) external {
    uint256 number = bound(_number, 0, type(uint32).max / 2 - 1);
    setDeploymentCount(number);
    (address expectedVault, address expectedExecutor) = factory.predictNextDeployment();
    assertEq(expectedExecutor, vm.computeCreateAddress(address(factory), 1 + 2 * number));
    assertEq(expectedVault, vm.computeCreateAddress(address(factory), 2 + 2 * number));
  }

  function test_AStalePredictionFails() external {
    (address first,) = factory.predictNextDeployment();
    // Somebody else takes the same addresses, for something else.
    vm.prank(makeAddr("somebody else"));
    deploy(rollup, LEDGER, makeAddr("another governance"), first);

    (address second,) = factory.predictNextDeployment();
    checkFails(rollup, LEDGER, governance, first, unexpectedVault(first, second));
    checkFails(rollup, LEDGER, governance, address(0), unexpectedVault(address(0), second));
    deployNext();
  }

  function test_RejectsAnyOtherCode() external {
    (address expected,) = factory.predictNextDeployment();
    bytes[5] memory wrongCodes = [
      bytes(""),
      vaultCode,
      bytes.concat(executorCode, hex"00"),
      executorCode,
      vm.getCode("RelayRollupMock.sol:RelayRollupMock")
    ];
    wrongCodes[3][executorCode.length / 2] ^= 0x01;
    for (uint256 i = 0; i < wrongCodes.length; i++) {
      vm.expectRevert(wrongCode(factory.EXECUTOR_CODE_HASH(), wrongCodes[i]));
      factory.deploy(rollup, LEDGER, governance, expected, wrongCodes[i], vaultCode);
    }
    wrongCodes = [bytes(""), executorCode, bytes.concat(vaultCode, hex"00"), vaultCode, wrongCodes[4]];
    wrongCodes[3][vaultCode.length / 2] ^= 0x01;
    for (uint256 i = 0; i < wrongCodes.length; i++) {
      vm.expectRevert(wrongCode(factory.VAULT_CODE_HASH(), wrongCodes[i]));
      factory.deploy(rollup, LEDGER, governance, expected, executorCode, wrongCodes[i]);
    }
    deployNext();
  }

  function test_AFailedDeploymentKeepsTheAddressesForTheNextOne() external {
    (address expected,) = factory.predictNextDeployment();
    bytes4 invalidLedger = RelayExecutor.RelayExecutor__InvalidLedger.selector;
    checkFails(rollup, 0, governance, expected, abi.encodeWithSelector(invalidLedger, 0));
    checkFails(rollup, bytes32(Constants.P), governance, expected, abi.encodeWithSelector(invalidLedger, Constants.P));
    checkFails(
      IAztecRollup(account),
      LEDGER,
      governance,
      expected,
      abi.encodeWithSelector(RelayExecutor.RelayExecutor__InvalidRollup.selector, account)
    );
    // Only the vault rejects this one, once the executor exists.
    checkFails(
      rollup, LEDGER, address(0), expected, abi.encodeWithSelector(RelayVault.RelayVault__InvalidGovernance.selector)
    );
    (address newVault,) = deployNext();
    assertEq(newVault, expected);
  }

  /// @dev A creation only gets 63/64 of the gas, so it can run out of it and leave some for the factory
  function test_LeavesNothingBehindWithAnyGas() external {
    (address expected,) = factory.predictNextDeployment();
    bytes memory data = encodeDeployment(rollup, governance, expected);
    uint256 snapshot = vm.snapshotState();
    uint256 gasBefore = gasleft();
    (bool success,) = address(factory).call(data);
    uint256 gasUsed = gasBefore - gasleft();
    assertTrue(success);
    vm.revertToState(snapshot);

    uint256 failures = 0;
    for (uint256 i = 0; i <= 22; i++) {
      snapshot = vm.snapshotState();
      (success,) = address(factory).call{gas: gasUsed * i / 20}(data);
      if (success) {
        assertGt(expected.code.length, 0);
        assertEq(vm.getNonce(address(factory)), 3);
      } else {
        failures++;
        assertNothingDeployed(expected);
      }
      vm.revertToState(snapshot);
    }
    assertGe(failures, 20);
    assertLt(failures, 23);
    deployNext();
  }

  function test_ARollupCannotDeployDuringADeployment() external {
    ReentrantRollup reentrant = new ReentrantRollup(address(factory));
    IAztecRollup hostile = IAztecRollup(address(reentrant));
    (address expected,) = factory.predictNextDeployment();
    // For the same pair, and for the next one.
    address[2] memory vaults = [expected, vm.computeCreateAddress(address(factory), 4)];
    for (uint256 i = 0; i < vaults.length; i++) {
      uint256 snapshot = vm.snapshotState();
      bytes memory inner = encodeDeployment(rollup, account, vaults[i]);
      reentrant.setDeployment(inner);
      vm.expectCall(address(factory), inner);
      (address newVault,) = deploy(hostile, LEDGER, governance, expected);
      assertEq(RelayVault(newVault).GOVERNANCE(), governance);
      assertEq(vm.getNonce(address(factory)), 3);
      deployNext();
      vm.revertToState(snapshot);
    }
  }

  function test_TakesNoFundsOrOtherCalls() external {
    vm.deal(account, 1 ether);
    (address expected,) = factory.predictNextDeployment();
    bytes memory data = encodeDeployment(rollup, governance, expected);
    vm.startPrank(account);
    (bool success,) = address(factory).call{value: 1}("");
    assertFalse(success);
    (success,) = address(factory).call("");
    assertFalse(success);
    (success,) = address(factory).call{value: 1}(data);
    assertFalse(success);
  }

  /// @dev Checks that the next deployment works, and that it has the addresses that were predicted
  function deployNext() private returns (address newVault, address newExecutor) {
    (address expectedVault, address expectedExecutor) = factory.predictNextDeployment();
    (newVault, newExecutor) = deploy(rollup, LEDGER, governance, expectedVault);
    assertEq(newVault, expectedVault);
    assertEq(newExecutor, expectedExecutor);
    assertGt(newVault.code.length, 0);
    assertEq(RelayVault(newVault).getExecutionAuthority(0), newExecutor);
  }

  function deploy(IAztecRollup _rollup, bytes32 _ledger, address _governance, address _expectedVault)
    private
    returns (address, address)
  {
    return factory.deploy(_rollup, _ledger, _governance, _expectedVault, executorCode, vaultCode);
  }

  function checkFails(
    IAztecRollup _rollup,
    bytes32 _ledger,
    address _governance,
    address _expectedVault,
    bytes memory _error
  ) private {
    uint256 nonce = vm.getNonce(address(factory));
    (address nextVault, address nextExecutor) = factory.predictNextDeployment();
    vm.expectRevert(_error);
    factory.deploy(_rollup, _ledger, _governance, _expectedVault, executorCode, vaultCode);
    assertEq(vm.getNonce(address(factory)), nonce);
    (address vaultAfter, address executorAfter) = factory.predictNextDeployment();
    assertEq(vaultAfter, nextVault);
    assertEq(executorAfter, nextExecutor);
    assertEq(nextVault.code.length, 0);
    assertEq(nextExecutor.code.length, 0);
  }

  function assertNothingDeployed(address _expectedVault) private view {
    assertEq(vm.getNonce(address(factory)), 1);
    (address nextVault, address nextExecutor) = factory.predictNextDeployment();
    assertEq(nextVault, _expectedVault);
    assertEq(nextVault.code.length, 0);
    assertEq(nextExecutor.code.length, 0);
  }

  function setDeploymentCount(uint256 _count) private {
    // The only storage of the factory.
    vm.store(address(factory), 0, bytes32(_count));
    vm.setNonceUnsafe(address(factory), uint64(1 + 2 * _count));
  }

  function encodeDeployment(IAztecRollup _rollup, address _governance, address _expectedVault)
    private
    view
    returns (bytes memory)
  {
    return abi.encodeCall(IRelayFactory.deploy, (_rollup, LEDGER, _governance, _expectedVault, executorCode, vaultCode));
  }

  function wrongCode(bytes32 _expectedHash, bytes memory _code) private pure returns (bytes memory) {
    return abi.encodeWithSelector(RelayFactory.RelayFactory__WrongCode.selector, _expectedHash, keccak256(_code));
  }

  function unexpectedVault(address _expected, address _actual) private pure returns (bytes memory) {
    return abi.encodeWithSelector(RelayFactory.RelayFactory__UnexpectedVault.selector, _expected, _actual);
  }
}
