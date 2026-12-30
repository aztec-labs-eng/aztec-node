// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {RelayRequest} from "@aztec-node/relay/RelayTypes.sol";
import {RelayTerms} from "@aztec-node/relay/libraries/RelayRequestLib.sol";
import {Test} from "forge-std/Test.sol";

struct RelayDeployment {
  uint256 l1ChainId;
  uint256 rollupVersion;
  bytes32 ledger;
  address vault;
}

struct RequestCase {
  string name;
  RelayDeployment deployment;
  RelayRequest request;
  RelayTerms terms;
  bytes32 domain;
  bytes32 requestId;
  bytes32 leaf;
}

/// @notice Reads the test vectors that the relay-lib package shares with other implementations
abstract contract RelayFixtures is Test {
  string private constant FIXTURES_DIR = "../yarn-project/relay-lib/fixtures/v1/";

  function readFixture(string memory _name) internal view returns (string memory) {
    return vm.readFile(string.concat(FIXTURES_DIR, _name, ".json"));
  }

  function countItems(string memory _json, string memory _list) internal view returns (uint256 count) {
    while (vm.keyExistsJson(_json, at(_list, count))) {
      count++;
    }
    assertGt(count, 0, "empty fixture");
  }

  function at(string memory _list, uint256 _index) internal pure returns (string memory) {
    return string.concat(_list, "[", vm.toString(_index), "]");
  }

  /// @dev Returns where each of the invalid inputs of an operation is
  function listInvalidCases(string memory _json, string memory _operation)
    internal
    view
    returns (string[] memory keys)
  {
    uint256 total = countItems(_json, ".cases");
    keys = new string[](total);
    uint256 count = 0;
    for (uint256 i = 0; i < total; i++) {
      string memory key = at(".cases", i);
      if (isEqual(vm.parseJsonString(_json, string.concat(key, ".operation")), _operation)) {
        keys[count++] = key;
      }
    }
    assertGt(count, 0, "no cases");
    assembly {
      mstore(keys, count)
    }
  }

  function isEqual(string memory _a, string memory _b) internal pure returns (bool) {
    return keccak256(bytes(_a)) == keccak256(bytes(_b));
  }

  function parseRequestCase(string memory _json, string memory _key) internal pure returns (RequestCase memory) {
    string memory request = string.concat(_key, ".request");
    string memory expected = string.concat(_key, ".expected");
    return RequestCase({
      name: vm.parseJsonString(_json, string.concat(_key, ".name")),
      deployment: parseDeployment(_json, string.concat(_key, ".deployment")),
      request: RelayRequest({
        app: vm.parseJsonBytes32(_json, string.concat(request, ".app")),
        salt: vm.parseJsonBytes32(_json, string.concat(request, ".salt")),
        payloadHash: vm.parseJsonBytes32(_json, string.concat(expected, ".payloadHash")),
        a: vm.parseJsonUint(_json, string.concat(expected, ".a")),
        b: vm.parseJsonUint(_json, string.concat(expected, ".b"))
      }),
      terms: parseTerms(_json, string.concat(request, ".terms")),
      domain: vm.parseJsonBytes32(_json, string.concat(expected, ".domain")),
      requestId: vm.parseJsonBytes32(_json, string.concat(expected, ".requestId")),
      leaf: vm.parseJsonBytes32(_json, string.concat(expected, ".leaf"))
    });
  }

  function parseDeployment(string memory _json, string memory _key) internal pure returns (RelayDeployment memory) {
    return RelayDeployment({
      l1ChainId: vm.parseJsonUint(_json, string.concat(_key, ".l1ChainId")),
      rollupVersion: vm.parseJsonUint(_json, string.concat(_key, ".rollupVersion")),
      ledger: vm.parseJsonBytes32(_json, string.concat(_key, ".ledger")),
      vault: vm.parseJsonAddress(_json, string.concat(_key, ".vault"))
    });
  }

  function parseTerms(string memory _json, string memory _key) private pure returns (RelayTerms memory) {
    // forge-lint: disable-next-item(unsafe-typecast)
    return RelayTerms({
      maxTotalGasLimit: uint32(vm.parseJsonUint(_json, string.concat(_key, ".maxTotalGasLimit"))),
      maxArgsLen: uint32(vm.parseJsonUint(_json, string.concat(_key, ".maxArgsLen"))),
      maxAztecPerGas: uint64(vm.parseJsonUint(_json, string.concat(_key, ".maxAztecPerGas"))),
      maxPriorityAztecPerGas: uint64(vm.parseJsonUint(_json, string.concat(_key, ".maxPriorityAztecPerGas"))),
      executionAuthorityId: uint16(vm.parseJsonUint(_json, string.concat(_key, ".executionAuthorityId"))),
      relayTip: uint80(vm.parseJsonUint(_json, string.concat(_key, ".relayTip"))),
      deadline: uint40(vm.parseJsonUint(_json, string.concat(_key, ".deadline"))),
      latencyTip: uint80(vm.parseJsonUint(_json, string.concat(_key, ".latencyTip"))),
      latencyDeadline: uint40(vm.parseJsonUint(_json, string.concat(_key, ".latencyDeadline")))
    });
  }
}
