// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {RelayExecutor} from "@aztec-node/relay/RelayExecutor.sol";
import {IAztecRollup} from "@aztec-node/relay/interfaces/IAztecRollup.sol";
import {IRelayExecutor, RelayCall} from "@aztec-node/relay/interfaces/IRelayExecutor.sol";
import {RelayTerms} from "@aztec-node/relay/libraries/RelayRequestLib.sol";
import {Vm} from "forge-std/Vm.sol";
import {ExecutorFixture} from "./ExecutorFixture.sol";

/// @notice Takes a fixed amount of gas, and returns or reverts with some memory
contract GasTarget {
  uint256 private immutable GAS_TO_USE;
  uint256 private immutable RESULT_LENGTH;
  bool private immutable SUCCEEDS;

  constructor(uint256 _gasToUse, uint256 _resultLength, bool _succeeds) {
    GAS_TO_USE = _gasToUse;
    RESULT_LENGTH = _resultLength;
    SUCCEEDS = _succeeds;
  }

  fallback() external {
    uint256 gasAtStart = gasleft();
    uint256 length = RESULT_LENGTH;
    while (gasAtStart - gasleft() < GAS_TO_USE) {}
    if (SUCCEEDS) {
      assembly {
        return(0, length)
      }
    }
    assembly {
      revert(0, length)
    }
  }
}

/// @notice Keeps the gas that it got, and takes all of it but what it needs to finish
contract GreedyTarget {
  event GasReceived(uint256 amount);

  fallback() external {
    emit GasReceived(gasleft());
    while (gasleft() > 200) {}
  }
}

/// @notice Fills storage, and clears it when called with any other selector
contract StorageTarget {
  mapping(uint256 slot => uint256 value) private slots;
  uint256 private immutable COUNT;

  constructor(uint256 _count) {
    COUNT = _count;
  }

  function fill() external {
    for (uint256 i = 0; i < COUNT; i++) {
      slots[i] = 1;
    }
  }

  fallback() external {
    for (uint256 i = 0; i < COUNT; i++) {
      slots[i] = 0;
    }
  }
}

contract PricedRollup {
  uint256 public constant getVersion = 6;
  address public constant getOutbox = address(0xb0c5);
  uint256 public getEthPerFeeAsset;

  function setEthPerFeeAsset(uint256 _ethPerFeeAsset) external {
    getEthPerFeeAsset = _ethPerFeeAsset;
  }
}

/// @notice What the executor gives to the target, and what it charges. The test script runs it with the gas rules
/// before and after Amsterdam.
contract RelayExecutorGasTest is ExecutorFixture {
  GreedyTarget private greedyTarget;

  function setUp() external {
    deployExecutor();
    // Here, and not in the tests, so that they start with a cold account.
    greedyTarget = new GreedyTarget();
  }

  function test_GivesTheTargetWhatTheQuoteLeaves() external {
    // The mock logs its gas a few instructions after it starts.
    for (uint8 flags = 0; flags < 4; flags++) {
      RelayCall memory relayCall = buildCall(address(target), 0x11223344, flags, flags & 1, abi.encode(32));
      if (flags & 1 == 1) relayCall.packedWitnesses = packWitness(makeWitness(28));
      if (flags & 2 == 2) relayCall.relayerResolvedArgs = new bytes(1000);
      (uint256 gasLeft,) = executeAndRecord(relayCall);
      assertLe(gasLeft, TARGET_GAS);
      assertGt(gasLeft, TARGET_GAS - 5000);
    }
  }

  /// @dev With any gas limit, either the target gets all its gas or nothing happens. If it does, there is always enough
  /// left to finish, even for a target that takes all of it.
  function test_NeverGivesTheTargetLess() external {
    checkEveryGasLimit(100_000);
    // Here 1/63 of the gas of the target is more than what it takes to finish.
    checkEveryGasLimit(12_000_000);
  }

  /// @dev The call has to load the code of another account too, which is cold
  function test_NeverGivesLessToATargetThatDelegates() external {
    address delegator = makeAddr("delegator");
    vm.etch(delegator, abi.encodePacked(hex"ef0100", address(greedyTarget)));
    checkGasLimits(buildCallWithGas(delegator, 100_000), 100_000);
    checkGasLimits(buildCallWithGas(delegator, 12_000_000), 12_000_000);
  }

  function test_ChargesForTheGasOfTheTarget() external {
    uint256 base = chargeOf(buildSimpleCall(address(new GasTarget(0, 0, true))));
    uint256 more = chargeOf(buildSimpleCall(address(new GasTarget(100_000, 0, true))));
    assertApproxEqAbs(more - base, 100_000, 200);
  }

  /// @dev A call with more to validate and copy takes more gas, and the charge covers that
  function test_ChargesForItsOwnWork() external {
    // It uses enough gas for the calls not to pay the calldata floor.
    address busy = address(new GasTarget(300_000, 0, true));
    uint256[2] memory gasUsed;
    uint256[2] memory executionGas;
    for (uint256 i = 0; i < 2; i++) {
      uint8 count = i == 0 ? 1 : 8;
      RelayCall memory relayCall = buildCall(busy, 0x11223344, 1, count, abi.encode(32));
      for (uint256 j = 0; j < count; j++) {
        relayCall.packedWitnesses = bytes.concat(relayCall.packedWitnesses, packWitness(makeWitness(28)));
      }
      uint256 length = abi.encodeCall(IRelayExecutor.execute, (relayCall, payee)).length;
      executionGas[i] = chargeOf(relayCall) - 16 * length;
      gasUsed[i] = gasOf(relayCall, true);
    }
    assertGt(gasUsed[1], gasUsed[0] + 10_000);
    assertApproxEqAbs(executionGas[1] - executionGas[0], gasUsed[1] - gasUsed[0], 100);
  }

  /// @dev The charge of a cheap call with long calldata is the one of the floor, which does not depend on execution
  function test_ChargesTheCalldataFloor() external {
    RelayCall memory relayCall = buildCall(address(new GasTarget(0, 0, true)), 0x11223344, 2, 0, abi.encode(32));
    RelayTerms memory terms = defaultTerms();
    terms.maxArgsLen = 65_536;
    terms.maxTotalGasLimit = TARGET_GAS + executor.getMaxOverheadGas(terms.maxArgsLen, 32, 2, 0);
    setTerms(relayCall, terms);
    relayCall.relayerResolvedArgs = new bytes(65_536 - 64);
    uint256 length = abi.encodeCall(IRelayExecutor.execute, (relayCall, payee)).length;
    assertEq(chargeOf(relayCall), 21_000 + 64 * length);
  }

  /// @dev The canonical length counts, and not the one of the outer transaction
  function test_ChargesForTheCalldata() external {
    // Both are short enough to pay for their execution.
    uint256[2] memory charges;
    uint256[2] memory lengths;
    for (uint256 i = 0; i < 2; i++) {
      RelayCall memory relayCall = buildCall(address(target), 0x11223344, 2, 0, abi.encode(32));
      relayCall.relayerResolvedArgs = new bytes(320 * i);
      lengths[i] = abi.encodeCall(IRelayExecutor.execute, (relayCall, payee)).length;
      charges[i] = chargeOf(relayCall);
    }
    assertEq(lengths[1] - lengths[0], 320);
    uint256 difference = charges[1] - charges[0];
    assertGe(difference, 16 * 320);
    assertLe(difference, 16 * 320 + 5000);
  }

  function test_ChargesAtThePriceFromBeforeTheCall() external {
    PricedRollup pricedRollup = new PricedRollup();
    pricedRollup.setEthPerFeeAsset(1e7);
    executor = new RelayExecutor(IAztecRollup(address(pricedRollup)), LEDGER, vault, 0);
    // The target of the request makes AZTEC a thousand times cheaper.
    RelayCall memory relayCall =
      buildCall(address(pricedRollup), PricedRollup.setEthPerFeeAsset.selector, 0, 0, abi.encode(1e4));
    uint256 gasUsed = execute(relayCall);
    assertEq(pricedRollup.getEthPerFeeAsset(), 1e4);
    (, uint256 payment) = executor.getReceipt(requestId(relayCall));
    assertEq(payment, gasUsed * tx.gasprice * 1e12 / 1e7);
  }

  function test_AppliesThePriceCaps() external {
    uint256 ethPerFeeAsset = rollup.getEthPerFeeAsset();
    RelayTerms memory terms = defaultTerms();

    terms.maxAztecPerGas = 1000;
    (uint256 gasUsed, uint256 payment) = executeWithTerms(terms);
    assertEq(payment, gasUsed * 1000);

    terms = defaultTerms();
    terms.maxPriorityAztecPerGas = 7;
    (gasUsed, payment) = executeWithTerms(terms);
    uint256 basePayment = (gasUsed * block.basefee * 1e12 + ethPerFeeAsset - 1) / ethPerFeeAsset;
    assertEq(payment, basePayment + gasUsed * 7);
  }

  /// @dev Under the rules of Amsterdam, clearing storage that the same transaction filled returns the gas of the state
  /// to the frame that paid for it. That is never the executor, which writes nothing before the call, so it measures
  /// what the target does. The test takes no snapshots, since storage from before them counts as already there.
  function test_ChargesForTheTargetEvenIfItRefillsGas() external {
    // The first execution loads the accounts and storage that the other ones need too.
    executor.execute(buildSimpleCall(address(target)), payee);
    uint256 idleCharge = execute(buildSimpleCall(address(new StorageTarget(0))));

    StorageTarget storageTarget = new StorageTarget(20);
    storageTarget.fill();
    uint256 gasBefore = gasleft();
    (bool success,) = address(storageTarget).call("");
    bool hasRefills = gasleft() > gasBefore;
    assertTrue(success);

    storageTarget.fill();
    RelayCall memory relayCall = buildSimpleCall(address(storageTarget));
    gasBefore = gasleft();
    uint256 charge = execute(relayCall);
    assertEq(gasleft() > gasBefore, hasRefills);
    // Clearing a slot costs at least 100 gas, besides the refill.
    assertGt(charge, idleCharge + 20 * 100);
    assertLt(charge, idleCharge + 20 * 5000);
  }

  function test_IsNotAffectedByLongResults() external {
    uint256 short = gasOf(buildSimpleCall(address(new GasTarget(300_000, 0, true))), true);
    uint256 long = gasOf(buildSimpleCall(address(new GasTarget(300_000, 100_000, true))), true);
    // The target pays for its own memory, which takes about 28,000 gas.
    assertLt(long, short + 30_000);

    short = gasOf(buildSimpleCall(address(new GasTarget(300_000, 0, false))), false);
    long = gasOf(buildSimpleCall(address(new GasTarget(300_000, 100_000, false))), false);
    assertLt(long, short + 30_000);
  }

  function test_RevertWhen_TheTargetRunsOutOfGas() external {
    RelayCall memory relayCall = buildSimpleCall(address(new GasTarget(TARGET_GAS * 2, 0, true)));
    vm.expectRevert(abi.encodeWithSelector(IRelayExecutor.TargetCallFailed.selector, ""));
    executor.execute(relayCall, payee);
    assertNoReceipt(relayCall);
  }

  function checkEveryGasLimit(uint32 _targetGas) private {
    checkGasLimits(buildCallWithGas(address(greedyTarget), _targetGas), _targetGas);
  }

  /// @dev Raises the limit until the call succeeds, and some more
  function checkGasLimits(RelayCall memory _relayCall, uint256 _targetGas) private {
    uint256 succeeded = 0;
    uint256 insufficient = 0;
    uint256 received = 0;
    uint256 step = 500;
    for (uint256 limit = _targetGas + 20_000; succeeded < 20; limit += step) {
      uint256 snapshot = vm.snapshotState();
      vm.recordLogs();
      try executor.execute{gas: limit}(_relayCall, payee) {
        uint256 amount = abi.decode(vm.getRecordedLogs()[0].data, (uint256));
        assertTrue(received == 0 || amount == received, "gas of the target depends on the limit");
        received = amount;
        succeeded++;
        assertReceipt(_relayCall, payee);
      } catch (bytes memory error) {
        assertEq(succeeded, 0, "fails with more gas");
        // An empty error is for a limit too low even to get to the check, and not for one too low to finish.
        if (error.length > 0 || insufficient > 0) {
          assertEq(bytes4(error), RelayExecutor.RelayExecutor__InsufficientGas.selector);
          insufficient++;
        }
      }
      vm.revertToState(snapshot);
    }
    assertGt(insufficient, 0);
    assertLe(received, _targetGas);
    assertGt(received, _targetGas - 500);
  }

  function executeWithTerms(RelayTerms memory _terms) private returns (uint256 gasUsed, uint256 payment) {
    RelayCall memory relayCall = buildSimpleCall(address(target));
    setTerms(relayCall, _terms);
    gasUsed = execute(relayCall);
    (, payment) = executor.getReceipt(requestId(relayCall));
  }

  /// @dev Undoes the execution. That also makes cold again what it loaded, so all charges include the same accesses.
  function chargeOf(RelayCall memory _relayCall) private returns (uint256 charge) {
    uint256 snapshot = vm.snapshotState();
    charge = execute(_relayCall);
    vm.revertToState(snapshot);
  }

  function gasOf(RelayCall memory _relayCall, bool _succeeds) private returns (uint256 gasUsed) {
    bytes memory data = abi.encodeCall(IRelayExecutor.execute, (_relayCall, payee));
    address to = address(executor);
    bool success;
    uint256 snapshot = vm.snapshotState();
    // In assembly, since Solidity would copy the data, at a cost that depends on the memory of this test.
    assembly ("memory-safe") {
      gasUsed := gas()
      success := call(gas(), to, 0, add(data, 32), mload(data), 0, 0)
      gasUsed := sub(gasUsed, gas())
    }
    assertEq(success, _succeeds);
    vm.revertToState(snapshot);
  }

  function buildCallWithGas(address _target, uint32 _targetGas) private returns (RelayCall memory relayCall) {
    relayCall = buildSimpleCall(_target);
    RelayTerms memory terms = defaultTerms();
    terms.maxTotalGasLimit = _targetGas + executor.getMaxOverheadGas(terms.maxArgsLen, 32, 0, 0);
    setTerms(relayCall, terms);
  }
}
