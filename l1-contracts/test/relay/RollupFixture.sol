// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IAztecOutbox} from "@aztec-node/relay/interfaces/IAztecOutbox.sol";
import {IAztecRollup} from "@aztec-node/relay/interfaces/IAztecRollup.sol";
import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";
import {Constants} from "@aztec/core/libraries/ConstantsGen.sol";
import {Test} from "forge-std/Test.sol";
import {RollupDouble} from "./RollupDouble.sol";

/**
 * @notice Deploys the published code of the rollup, with an Outbox, and moves its chain through RollupDouble
 * @dev The constructor of the rollup is skipped, so its immutables are zero. The functions that read checkpoints and
 * their provers do not use them, but the getters of the version and of other contracts do.
 */
abstract contract RollupFixture is Test {
  string internal constant ARTIFACTS = "../yarn-project/node_modules/@aztec-foundation/l1-artifacts/l1-contracts/out/";
  uint256 internal constant ROLLUP_VERSION = 6;

  uint256 internal constant SLOT_DURATION = 72;
  uint256 internal constant EPOCH_DURATION = 32;
  uint256 internal constant PROOF_SUBMISSION_EPOCHS = 1;

  bytes32 internal constant EMPTY_OUT_HASH = bytes32(Constants.EMPTY_EPOCH_OUT_HASH);

  IAztecRollup internal rollup = IAztecRollup(makeAddr("rollup"));
  IAztecOutbox internal outbox;
  uint256 internal genesisTime;

  bytes private rollupCode;
  bytes private doubleCode;

  function deployRollup() internal {
    outbox =
      IAztecOutbox(deployCode(string.concat(ARTIFACTS, "Outbox.sol/Outbox.json"), abi.encode(rollup, ROLLUP_VERSION)));
    rollupCode = linkRollupCode();
    doubleCode = address(new RollupDouble(IOutbox(address(outbox)))).code;
    genesisTime = block.timestamp;
    driver().initialize(SLOT_DURATION, EPOCH_DURATION, PROOF_SUBMISSION_EPOCHS);
    vm.etch(address(rollup), rollupCode);
  }

  /// @dev Proposes one checkpoint in each of the given slots of an epoch, counted from its start
  function propose(uint256 _epoch, uint256 _firstSlot, uint256 _count) internal returns (uint256 last) {
    for (uint256 i = 0; i < _count; i++) {
      vm.warp(slotTime(_epoch, _firstSlot + i));
      last = driver().propose();
    }
    vm.etch(address(rollup), rollupCode);
  }

  /// @dev Proves the checkpoints from the first to the last, both included
  function prove(uint256 _start, uint256 _end, address _prover) internal {
    prove(_start, _end, _prover, keccak256(abi.encode("root", _start, _end)));
  }

  function prove(uint256 _start, uint256 _end, address _prover, bytes32 _outHash) internal {
    driver().prove(_start, _end, _prover, _outHash);
    vm.etch(address(rollup), rollupCode);
  }

  function prune() internal {
    driver().prune();
    vm.etch(address(rollup), rollupCode);
  }

  function invalidate(uint256 _checkpoint) internal {
    driver().invalidate(_checkpoint);
    vm.etch(address(rollup), rollupCode);
  }

  function slotTime(uint256 _epoch, uint256 _slot) internal view returns (uint256) {
    return genesisTime + (_epoch * EPOCH_DURATION + _slot) * SLOT_DURATION;
  }

  function driver() private returns (RollupDouble) {
    vm.etch(address(rollup), doubleCode);
    return RollupDouble(address(rollup));
  }

  function linkRollupCode() private returns (bytes memory) {
    string memory code =
      vm.parseJsonString(vm.readFile(string.concat(ARTIFACTS, "Rollup.sol/Rollup.json")), ".deployedBytecode.object");
    string[5] memory libraries =
      ["AttesterExitExtLib", "EpochProofExtLib", "RewardExtLib", "RollupOperationsExtLib", "ValidatorOperationsExtLib"];
    for (uint256 i = 0; i < libraries.length; i++) {
      string memory name = libraries[i];
      string memory path = string.concat("src/core/libraries/rollup/", name, ".sol:", name);
      bytes memory digest = bytes(vm.toString(keccak256(bytes(path))));
      bytes memory placeholder = new bytes(40);
      for (uint256 j = 0; j < 34; j++) {
        placeholder[3 + j] = digest[2 + j];
      }
      (placeholder[0], placeholder[1], placeholder[2]) = ("_", "_", "$");
      (placeholder[37], placeholder[38], placeholder[39]) = ("$", "_", "_");

      address deployed = deployCode(string.concat(ARTIFACTS, name, ".sol/", name, ".json"));
      string memory linked = vm.replace(vm.toString(deployed), "0x", "");
      code = vm.replace(code, string(placeholder), linked);
    }
    return vm.parseBytes(code);
  }
}
