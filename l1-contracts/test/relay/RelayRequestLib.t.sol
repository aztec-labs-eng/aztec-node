// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {RelayRequestHarness} from "@aztec-node/mock/RelayRequestHarness.sol";
import {RelayRequest} from "@aztec-node/relay/RelayTypes.sol";
import {RelayRequestLib, RelayTerms} from "@aztec-node/relay/libraries/RelayRequestLib.sol";
import {RelayFixtures, RequestCase} from "./RelayFixtures.sol";

contract RelayRequestLibTest is RelayFixtures {
  RelayRequestHarness private harness = new RelayRequestHarness();

  function test_MatchesTheAgreedVectors() external view {
    checkRequests(readFixture("spec_vectors"));
  }

  function test_MatchesTheOtherVectors() external view {
    checkRequests(readFixture("requests"));
  }

  function test_RevertWhen_UnusedBitsAreSet() external {
    string memory json = readFixture("invalid_cases");
    uint256 count = countItems(json, ".cases");
    uint256 checkedCases = 0;
    for (uint256 i = 0; i < count; i++) {
      string memory key = at(".cases", i);
      if (keccak256(bytes(vm.parseJsonString(json, string.concat(key, ".reason")))) != keccak256("unused_bits_set")) {
        continue;
      }
      bytes32[] memory words = vm.parseJsonBytes32Array(json, string.concat(key, ".input.words"));
      expectUnusedBitsRevert(uint256(words[3]), uint256(words[4]));
      checkedCases++;
    }
    assertGt(checkedCases, 0, "no cases");
  }

  function testFuzz_UnpacksEveryUsedBit(uint256 _a, uint256 _b) external view {
    uint256 a = bound(_a, 0, type(uint208).max);
    uint256 b = bound(_b, 0, type(uint240).max);
    RelayTerms memory terms = harness.unpackTerms(requestWithTerms(a, b));
    assertEq(
      abi.encodePacked(
        terms.executionAuthorityId,
        terms.maxPriorityAztecPerGas,
        terms.maxAztecPerGas,
        terms.maxArgsLen,
        terms.maxTotalGasLimit
      ),
      abi.encodePacked(uint208(a))
    );
    assertEq(
      abi.encodePacked(terms.latencyDeadline, terms.latencyTip, terms.deadline, terms.relayTip),
      abi.encodePacked(uint240(b))
    );
  }

  function testFuzz_RevertWhen_AnyUnusedBitIsSet(uint256 _a, uint256 _b, uint256 _bit) external {
    uint256 a = bound(_a, 0, type(uint208).max);
    uint256 b = bound(_b, 0, type(uint240).max);
    expectUnusedBitsRevert(a | (1 << bound(_bit, 208, 255)), b);
    expectUnusedBitsRevert(a, b | (1 << bound(_bit, 240, 255)));
  }

  function checkRequests(string memory _json) private view {
    uint256 count = countItems(_json, ".requests");
    for (uint256 i = 0; i < count; i++) {
      RequestCase memory c = parseRequestCase(_json, at(".requests", i));
      assertEq(abi.encode(harness.unpackTerms(c.request)), abi.encode(c.terms), c.name);
      bytes32 domain = harness.computeDomain(
        c.deployment.l1ChainId, c.deployment.rollupVersion, c.deployment.ledger, c.deployment.vault
      );
      assertEq(domain, c.domain, c.name);
      assertEq(harness.computeRequestId(domain, c.request), c.requestId, c.name);
    }
  }

  function expectUnusedBitsRevert(uint256 _a, uint256 _b) private {
    vm.expectRevert(abi.encodeWithSelector(RelayRequestLib.RelayRequest__UnusedBitsSet.selector, _a, _b));
    harness.unpackTerms(requestWithTerms(_a, _b));
  }

  function requestWithTerms(uint256 _a, uint256 _b) private pure returns (RelayRequest memory) {
    return RelayRequest({app: 0, salt: 0, payloadHash: 0, a: _a, b: _b});
  }
}
