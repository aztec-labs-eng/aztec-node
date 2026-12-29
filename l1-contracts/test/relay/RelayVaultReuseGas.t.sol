// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {RelayCall} from "@aztec-node/relay/interfaces/IRelayExecutor.sol";
import {IRelayVault, Settlement} from "@aztec-node/relay/interfaces/IRelayVault.sol";
import {RelayTerms} from "@aztec-node/relay/libraries/RelayRequestLib.sol";
import {OutboxWitness} from "@aztec-node/relay/RelayTypes.sol";
import {RelayFixtures} from "./RelayFixtures.sol";
import {SettlementFixture} from "./SettlementFixture.sol";
import {RelayVaultTipsBase} from "./RelayVaultTips.t.sol";

/// @notice What happened to a balance of the vault before a measurement
enum Balance {
  Unused,
  Kept,
  Emptied
}

/// @dev Makes a call and returns its gas. The usual syntax copies the data to new memory first, which costs more the
/// more memory the test has.
function measureCall(address _target, bytes memory _data) returns (uint256 gasUsed) {
  bool success;
  assembly {
    gasUsed := gas()
    success := call(gas(), _target, 0, add(_data, 32), mload(_data), 0, 0)
    gasUsed := sub(gasUsed, gas())
  }
  require(success, "the call failed");
}

/**
 * @notice Measures what settlements cost when the balances of the apps are new, in use, or were paid out before
 * @dev Run it with `-vv` to see the measurements, and with the profile `amsterdam` for the prices of that fork.
 * Isolation
 * makes each call a transaction, so each one finds the storage cold, and its gas includes the one of its calldata. All
 * balances come from settlements, and not from writes to the storage.
 */
contract RelayVaultReuseGasTest is SettlementFixture, RelayFixtures {
  uint256 private constant PATH_LENGTH = 12;
  bytes32 private constant NEIGHBOR_APP = bytes32(uint256(APP) + 1);

  address private neighborPayee = makeAddr("neighbor");
  uint256 private accountCount;
  uint256 private epochCount = 2000;

  struct Conditions {
    Balance credits;
    bool isPayeeFunded;
    /// Whether the word of the Outbox with the bit of each request already has another bit set
    bool isWordInUse;
    /// Whether each request has an app and a payee of its own
    bool isEachForOthers;
  }

  function setUp() external {
    deploySettlement();
  }

  /// forge-config: default.isolate = true
  /// forge-config: amsterdam.isolate = true
  function test_CreditsThatWereNotPushed() external {
    measureAll("credits in use", Conditions(Balance.Kept, true, false, false));
  }

  /// forge-config: default.isolate = true
  /// forge-config: amsterdam.isolate = true
  function test_CreditsThatWerePushed() external {
    measureAll("credits pushed before", Conditions(Balance.Emptied, true, false, false));
  }

  /// forge-config: default.isolate = true
  /// forge-config: amsterdam.isolate = true
  function test_CreditsThatWerePushedAndAWordInUse() external {
    measureAll("credits pushed before, word in use", Conditions(Balance.Emptied, true, true, false));
  }

  /// forge-config: default.isolate = true
  /// forge-config: amsterdam.isolate = true
  function test_CreditsThatWerePushedAndAPayeeWithoutTokens() external {
    measureAll("credits pushed before, payee without tokens", Conditions(Balance.Emptied, false, false, false));
  }

  /// forge-config: default.isolate = true
  /// forge-config: amsterdam.isolate = true
  function test_FirstUse() external {
    measureAll("first use", Conditions(Balance.Unused, false, false, false));
  }

  /// forge-config: default.isolate = true
  /// forge-config: amsterdam.isolate = true
  function test_CreditsOfManyAppsThatWerePushed() external {
    measureAll("many apps and payees, credits pushed before", Conditions(Balance.Emptied, true, false, true));
  }

  /// forge-config: default.isolate = true
  /// forge-config: amsterdam.isolate = true
  function test_FirstUseOfManyApps() external {
    measureAll("many apps and payees, first use", Conditions(Balance.Unused, false, false, true));
  }

  /// forge-config: default.isolate = true
  /// forge-config: amsterdam.isolate = true
  function test_PushingAllCreditsDoesNotMakeTheNextSettlementExpensive() external {
    uint256 inUse = measure("1, credits in use", 1, Conditions(Balance.Kept, true, false, false));
    uint256 pushed = measure("1, credits pushed before", 1, Conditions(Balance.Emptied, true, false, false));
    uint256 firstUse = measure("1, credits never used", 1, Conditions(Balance.Unused, true, false, false));
    assertApproxEqAbs(pushed, inUse, 500);
    assertGt(firstUse, pushed + 10_000);
  }

  /// @dev The estimate tracks Amsterdam gas prices. Earlier forks charge much less for a fresh bitmap word.
  /// forge-config: default.isolate = true
  /// forge-config: amsterdam.isolate = true
  function test_SettlementEstimateTracksExistingBalancesWithFreshOutboxWord() external {
    uint256 used = measure("1, existing balances, fresh Outbox word", 1, Conditions(Balance.Kept, true, false, false));
    uint256 estimate = vm.parseJsonUint(readFixture("gas"), ".marginalSettlementGas");
    assertLt(used, estimate, "Raise the settlement gas estimate");
    if (keccak256(bytes(vm.envOr("FOUNDRY_PROFILE", string("default")))) == keccak256("amsterdam")) {
      assertGt(used * 10, estimate * 9, "Revisit the settlement gas estimate after gas savings");
    }
  }

  function measureAll(string memory _name, Conditions memory _conditions) private {
    uint256[3] memory counts = [uint256(1), 5, 20];
    for (uint256 i = 0; i < counts.length; i++) {
      measure(string.concat(vm.toString(counts[i]), ", ", _name), counts[i], _conditions);
    }
  }

  function measure(string memory _name, uint256 _count, Conditions memory _conditions) private returns (uint256) {
    Settlement[] memory items = new Settlement[](_count);
    bytes32[] memory apps = new bytes32[](_count);
    uint256[] memory credits = new uint256[](_count);
    bytes32 app;
    address payee;
    for (uint256 i = 0; i < _count; i++) {
      if (i == 0 || _conditions.isEachForOthers) {
        accountCount++;
        app = bytes32(uint256(APP) + 1000 + accountCount);
        payee = address(uint160(0xbeef0000 + accountCount));
        setUpAccounts(app, payee, _conditions);
      }
      apps[i] = app;
      credits[i] = relayVault.pendingCredits(app);
      items[i] = makePayment(app, payee, _conditions.isWordInUse);
    }
    vm.warp(block.timestamp + 1 days);

    bytes memory data = abi.encodeCall(IRelayVault.settle, (items));
    uint256 gasUsed = measureCall(vault, data);
    for (uint256 i = 0; i < _count; i++) {
      assertGt(relayVault.pendingCredits(apps[i]), credits[i], _name);
    }
    emit log_named_uint(_name, gasUsed);
    return gasUsed;
  }

  function setUpAccounts(bytes32 _app, address _payee, Conditions memory _conditions) private {
    if (_conditions.credits != Balance.Unused) {
      settle(makePayment(_app, _payee, false));
      assertGt(relayVault.pendingCredits(_app), 0);
    }
    if (_conditions.credits == Balance.Emptied) {
      relayVault.pushCredits(_app);
      assertEq(relayVault.pendingCredits(_app), 0);
    }
    uint256 balance = token.balanceOf(_payee);
    if (!_conditions.isPayeeFunded && balance > 0) {
      vm.prank(_payee);
      token.transfer(address(this), balance);
    } else if (_conditions.isPayeeFunded && balance == 0) {
      token.mint(_payee, 1);
    }
  }

  /// @dev Executes a request, and proves it in an epoch with the message of a neighbor, which shares its word
  function makePayment(bytes32 _app, address _payee, bool _isNeighborSettled) private returns (Settlement memory) {
    RelayCall memory neighbor = makeExecutedCall(NEIGHBOR_APP, neighborPayee);
    RelayCall memory relayCall = makeExecutedCall(_app, _payee);
    OutboxWitness memory witness = makeWitness(PATH_LENGTH);
    witness.epoch = ++epochCount;
    witness.leafIndex = 1;
    witness.path[0] = requestMessageHash(neighbor);
    insertRoot(witness.epoch, witness.numCheckpointsInEpoch, computeRoot(requestMessageHash(relayCall), witness));

    if (_isNeighborSettled) {
      OutboxWitness memory other = makeWitness(PATH_LENGTH);
      other.epoch = witness.epoch;
      other.leafIndex = 0;
      other.path[0] = requestMessageHash(relayCall);
      settle(Settlement({request: neighbor.request, paymentWitness: other}));
    }
    return Settlement({request: relayCall.request, paymentWitness: witness});
  }

  function makeExecutedCall(bytes32 _app, address _payee) private returns (RelayCall memory relayCall) {
    relayCall = buildSimpleCall(address(target));
    RelayTerms memory terms = defaultTerms();
    terms.maxTotalGasLimit = 1_000_000;
    terms.maxAztecPerGas = 1e12;
    terms.relayTip = 100;
    setTerms(relayCall, terms);
    relayCall.request.app = _app;
    executor.execute(relayCall, _payee);
  }
}

/// @notice Measures what settlements cost when the balance of a prover is new, in use, or was collected before
contract RelayVaultReuseByProverGasTest is RelayVaultTipsBase {
  uint256 private snapshot;

  /// forge-config: default.isolate = true
  /// forge-config: amsterdam.isolate = true
  function test_CollectingDoesNotMakeTheNextTipExpensive() external {
    uint256[3] memory counts = [uint256(1), 5, 20];
    for (uint256 i = 0; i < counts.length; i++) {
      uint256 inUse = measure("balance in use", counts[i], Balance.Kept);
      uint256 collected = measure("balance collected before", counts[i], Balance.Emptied);
      uint256 firstUse = measure("first use", counts[i], Balance.Unused);
      assertApproxEqAbs(collected, inUse, 500);
      assertGt(firstUse, collected + 10_000);
    }
  }

  /// @dev Settles requests that only reward a proof, all of the same epoch and prover
  function measure(string memory _name, uint256 _count, Balance _balance) private returns (uint256 gasUsed) {
    snapshot = vm.snapshotState();
    // Uses the word of the Outbox before the measurement, also if it gives nothing to the prover.
    RelayCall memory first =
      _balance == Balance.Unused ? makeRequest(OTHER_APP, fakeTerms()) : makeProofOnly(proofOnlyTerms());
    setReceipt(first, alice, 700);
    include(first);
    RelayCall[] memory relayCalls = new RelayCall[](_count);
    for (uint256 i = 0; i < _count; i++) {
      relayCalls[i] = makeProofOnly(proofOnlyTerms());
      include(relayCalls[i]);
    }
    proveAll(prover);
    relayVault.recordProvenCheckpoint();
    settle(itemAt(first, 0));
    if (_balance == Balance.Emptied) {
      relayVault.collect(prover);
      assertEq(token.balanceOf(prover), 1000);
    }
    uint256 balance = relayVault.claimable(prover);

    Settlement[] memory items = new Settlement[](_count);
    for (uint256 i = 0; i < _count; i++) {
      items[i] = itemAt(relayCalls[i], i + 1);
    }
    bytes memory data = abi.encodeCall(IRelayVault.settle, (items));
    gasUsed = measureCall(vault, data);
    assertEq(relayVault.claimable(prover), balance + _count * 1000, _name);
    emit log_named_uint(string.concat(vm.toString(_count), " latency tips, ", _name), gasUsed);
    vm.revertToState(snapshot);
  }
}
