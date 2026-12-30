// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {RelayCall} from "@aztec-node/relay/interfaces/IRelayExecutor.sol";
import {IRelayVault, Settlement} from "@aztec-node/relay/interfaces/IRelayVault.sol";
import {RelayTerms} from "@aztec-node/relay/libraries/RelayRequestLib.sol";
import {MAX_WITNESS_PATH_LENGTH} from "@aztec-node/relay/RelayTypes.sol";
import {RelayFixtures} from "./RelayFixtures.sol";
import {RelayVaultTipsBase} from "./RelayVaultTips.t.sol";

/**
 * @notice Checks the most gas that apps expect a settlement to take, with the rules of each fork
 * @dev Run it with `-vv` to see the measurements. Isolation makes each settlement a transaction, so that it finds all
 * accounts and storage cold, and its gas includes the one of its calldata. Every app, payee and prover is new to the
 * vault, and so is who gets the protocol fees, so each settlement writes to as many empty slots as it can.
 */
contract RelaySettlementGasTest is RelayVaultTipsBase, RelayFixtures {
  string private json = readFixture("gas");
  RelayCall[] private relayCalls;
  uint256 private accountCount;

  /// forge-config: default.isolate = true
  /// forge-config: amsterdam.isolate = true
  function test_BoundsRequestsWithoutALatencyTip() external {
    chargeFees();
    check("1 payment, shortest path", makePayments(1, 5));
    check("1 payment, longest path", makePayments(1, MAX_WITNESS_PATH_LENGTH));
    check("5 payments, longest path", makePayments(5, MAX_WITNESS_PATH_LENGTH));
    check("20 payments, 12 siblings", makePayments(20, 12));
    Settlement[] memory refunds = makeRefunds(5);
    vm.warp(block.timestamp + 12 days);
    check("5 refunds, longest path", refunds);
  }

  /// forge-config: default.isolate = true
  /// forge-config: amsterdam.isolate = true
  function test_BoundsTheFirstObservationOfAnEpoch() external {
    chargeFees();
    executeWithTips(1);
    includeAndProve(0);
    check("1 latency tip", listOf(itemAt(relayCalls[0], 0)));
  }

  /// forge-config: default.isolate = true
  /// forge-config: amsterdam.isolate = true
  function test_BoundsAnObservationWithAStaleWitness() external {
    chargeFees();
    executeWithTips(2);
    includeAndProve(0);
    Settlement memory item = itemAt(relayCalls[0], 0);
    includeAndProve(1);
    check("1 latency tip, stale witness", listOf(item));
  }

  /// forge-config: default.isolate = true
  /// forge-config: amsterdam.isolate = true
  function test_BoundsAnObservationInTheLastWordOfAnEpoch() external {
    chargeFees();
    executeWithTips(30);
    // They fill all the words but the last one.
    for (uint256 i = 0; i < 28; i++) {
      includeAndProve(i);
      relayVault.recordProvenCheckpoint();
    }
    includeAndProve(28);
    Settlement memory item = itemAt(relayCalls[28], 28);
    includeAndProve(29);
    check("1 latency tip, stale witness, last word of the epoch", listOf(item));
  }

  /// @dev Each one reads the proven tip again
  /// forge-config: default.isolate = true
  /// forge-config: amsterdam.isolate = true
  function test_BoundsLatencyTipsThatNobodyCanEarn() external {
    chargeFees();
    executeWithTips(20);
    for (uint256 i = 0; i < 20; i++) {
      includeAndProve(i);
    }
    proveNextEpoch();
    Settlement[] memory items = new Settlement[](19);
    for (uint256 i = 0; i < items.length; i++) {
      items[i] = itemAt(relayCalls[i], i);
    }
    check("19 lost latency tips", items);
    check("1 lost latency tip", listOf(itemAt(relayCalls[19], 19)));
  }

  /// forge-config: default.isolate = true
  /// forge-config: amsterdam.isolate = true
  function test_BoundsManyLatencyTips() external {
    chargeFees();
    executeWithTips(20);
    for (uint256 i = 0; i < 20; i++) {
      includeAndProve(i);
    }
    Settlement[] memory items = new Settlement[](20);
    for (uint256 i = 0; i < items.length; i++) {
      items[i] = itemAt(relayCalls[i], i);
    }
    check("20 latency tips of an epoch", items);
  }

  /// forge-config: default.isolate = true
  /// forge-config: amsterdam.isolate = true
  function test_BoundsARequestForAProofOnly() external {
    chargeFees();
    RelayTerms memory terms;
    terms.latencyTip = 1000;
    terms.latencyDeadline = uint40(block.timestamp + 9 days);
    RelayCall memory relayCall = makeProofOnly(terms);
    include(relayCall);
    proveAll(newAccount());
    check("1 proof only", listOf(itemAt(relayCall, 0)));
  }

  function check(string memory _name, Settlement[] memory _items) private {
    uint256 siblings = 0;
    uint256 latencyTips = 0;
    for (uint256 i = 0; i < _items.length; i++) {
      siblings += _items[i].paymentWitness.path.length;
      if (uint80(_items[i].request.b >> 120) != 0) latencyTips++;
    }
    bytes memory data = abi.encodeCall(IRelayVault.settle, (_items));
    uint256 gasUsed = gasleft();
    (bool success,) = vault.call(data);
    gasUsed -= gasleft();
    assertTrue(success, _name);
    // Real witnesses have fewer zero bytes, which cost less than the others.
    for (uint256 i = 0; i < data.length; i++) {
      if (data[i] == 0) gasUsed += 12;
    }
    uint256 maxGas = 16 * data.length + coefficient("baseGas") + coefficient("perRequestGas") * _items.length
      + coefficient("perSiblingGas") * siblings + coefficient("perLatencyTipGas") * latencyTips;
    emit log_named_string(_name, string.concat(vm.toString(gasUsed), " of ", vm.toString(maxGas)));
    assertLe(gasUsed, maxGas, _name);
  }

  function coefficient(string memory _name) private view returns (uint256) {
    return vm.parseJsonUint(json, string.concat(".settlementCoefficients.", _name));
  }

  /// @dev Each tip of a request has its own deadline, and pays its fee to who gets the fees of that time
  function chargeFees() private {
    schedule(uint40(block.timestamp + 8 days), 1000, newAccount());
    schedule(uint40(block.timestamp + 10 days), 1000, newAccount());
  }

  function makePayments(uint256 _count, uint256 _pathLength) private returns (Settlement[] memory items) {
    items = new Settlement[](_count);
    for (uint256 i = 0; i < _count; i++) {
      RelayCall memory relayCall = makePayment(realTerms());
      items[i] = Settlement({request: relayCall.request, paymentWitness: proveRequest(relayCall, _pathLength)});
    }
  }

  function makeRefunds(uint256 _count) private returns (Settlement[] memory items) {
    items = new Settlement[](_count);
    for (uint256 i = 0; i < _count; i++) {
      RelayCall memory relayCall = makeCall(realTerms());
      items[i] =
        Settlement({request: relayCall.request, paymentWitness: proveRequest(relayCall, MAX_WITNESS_PATH_LENGTH)});
    }
  }

  /// @dev Executes requests with a latency tip. All of them come before the first checkpoint, whose price is zero.
  function executeWithTips(uint256 _count) private {
    for (uint256 i = 0; i < _count; i++) {
      RelayTerms memory terms = realTerms();
      terms.latencyTip = 1000;
      terms.latencyDeadline = uint40(block.timestamp + 9 days);
      relayCalls.push(makePayment(terms));
    }
  }

  /// @dev Adds a checkpoint with one of those requests, with a prover of its own
  function includeAndProve(uint256 _index) private {
    include(relayCalls[_index]);
    proveAll(newAccount());
  }

  function makePayment(RelayTerms memory _terms) private returns (RelayCall memory relayCall) {
    relayCall = makeCall(_terms);
    executor.execute(relayCall, newAccount());
  }

  function makeCall(RelayTerms memory _terms) private returns (RelayCall memory relayCall) {
    relayCall = buildSimpleCall(address(target));
    setTerms(relayCall, _terms);
    relayCall.request.app = bytes32(uint256(uint160(newAccount())));
  }

  function realTerms() private view returns (RelayTerms memory terms) {
    terms = defaultTerms();
    terms.maxTotalGasLimit = 1_000_000;
    terms.maxAztecPerGas = 1e12;
    terms.relayTip = 1000;
    terms.deadline = uint40(block.timestamp + 11 days);
  }

  function newAccount() private returns (address) {
    return address(uint160(0xbeef0000 + ++accountCount));
  }
}
