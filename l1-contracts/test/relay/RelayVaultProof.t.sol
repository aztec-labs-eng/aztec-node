// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {RelayExecutor} from "@aztec-node/relay/RelayExecutor.sol";
import {RelayVault} from "@aztec-node/relay/RelayVault.sol";
import {IAztecOutbox} from "@aztec-node/relay/interfaces/IAztecOutbox.sol";
import {IAztecRollup} from "@aztec-node/relay/interfaces/IAztecRollup.sol";
import {GasBurner} from "./ProofObservationGas.t.sol";
import {ConcreteRelayVault, VaultFixture} from "./VaultFixture.sol";

/// @notice Checks that the vault records proofs of its own rollup, and the gas that IRelayVault asks callers to forward
contract RelayVaultProofTest is VaultFixture {
  uint256 private constant FIRST = 32;
  uint256 private constant RECOMMENDED_GAS = 350_000;

  RelayVault private slowVault;

  function setUp() external {
    deployVault();
    propose(0, 1, 31);
    prove(1, 31, address(1));
    propose(1, 0, 32);
    prove(FIRST, FIRST + 3, address(1));
    prove(FIRST, FIRST + 7, address(2));
    slowVault = deploySlowVault();
  }

  function test_RecordsProofs() external {
    relayVault.recordProvenCheckpoint(8);
    checkObservation(0, FIRST, block.timestamp);
    checkObservation(7, FIRST + 7, block.timestamp);
    checkObservation(8, 0, 0);

    uint256 firstTime = block.timestamp;
    prove(FIRST, FIRST + 31, address(3));
    vm.warp(firstTime + 12);
    relayVault.recordProvenCheckpoint();
    checkObservation(7, FIRST + 7, firstTime);
    checkObservation(31, FIRST + 31, firstTime + 12);
  }

  function test_RecordsWithTheRecommendedGas() external {
    vm.expectCall(address(outbox), abi.encodeCall(IAztecOutbox.getRoots, (1)), 0);
    record(relayVault, 8, "right count");
  }

  function test_RecordsWithTheRecommendedGasAndAStaleCount() external {
    record(relayVault, 4, "stale count");
  }

  /// @dev The most expensive case: the checks of the count take all their gas and fail
  function test_RecordsWithTheRecommendedGasIfTheChecksOfTheCountTakeAllTheirs() external {
    record(slowVault, 8, "checks take all their gas");
  }

  function record(RelayVault _vault, uint8 _count, string memory _name) private {
    uint256 gasUsed = gasleft();
    _vault.recordProvenCheckpoint{gas: RECOMMENDED_GAS}(_count);
    gasUsed -= gasleft();
    emit log_named_uint(_name, gasUsed);
    (uint256 checkpoint,) = _vault.getProofObservation(1, 7);
    assertEq(checkpoint, FIRST + 7);
  }

  function checkObservation(uint256 _index, uint256 _checkpoint, uint256 _time) private view {
    (uint256 checkpoint, uint256 observedAt) = relayVault.getProofObservation(1, _index);
    assertEq(checkpoint, _checkpoint, "checkpoint");
    assertEq(observedAt, _time, "time");
  }

  function deploySlowVault() private returns (RelayVault) {
    bytes memory getEpoch = abi.encodeCall(IAztecRollup.getEpochForCheckpoint, (FIRST - 1));
    IAztecRollup slowRollup = IAztecRollup(address(new GasBurner(address(rollup), getEpoch, false)));
    bytes memory getRoot = abi.encodeCall(IAztecOutbox.getRootData, (1, 8));
    address slowOutbox = address(new GasBurner(address(outbox), getRoot, true));
    vm.mockCall(address(rollup), abi.encodeCall(IAztecRollup.getOutbox, ()), abi.encode(slowOutbox));

    address predicted = vm.computeCreateAddress(address(this), vm.getNonce(address(this)) + 1);
    address slowExecutor = address(new RelayExecutor(slowRollup, LEDGER, predicted, 0));
    return new ConcreteRelayVault(slowRollup, LEDGER, governance, slowExecutor);
  }
}
