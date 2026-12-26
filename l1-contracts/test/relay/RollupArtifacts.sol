// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";

/// @notice Reads the published code of the rollup, and deploys the libraries that it links to
abstract contract RollupArtifacts is Test {
  string internal constant ARTIFACTS = "../yarn-project/node_modules/@aztec-foundation/l1-artifacts/l1-contracts/out/";

  /**
   * @param _key - Where the code is in the artifact: the one that is deployed, or the one that deploys it
   * @param _libraries - The libraries that this code links to
   */
  function linkRollupCode(string memory _key, string[] memory _libraries) internal returns (bytes memory) {
    string memory code = vm.parseJsonString(vm.readFile(string.concat(ARTIFACTS, "Rollup.sol/Rollup.json")), _key);
    for (uint256 i = 0; i < _libraries.length; i++) {
      string memory name = _libraries[i];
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
