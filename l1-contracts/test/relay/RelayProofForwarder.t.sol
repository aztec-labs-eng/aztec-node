// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {RelayExecutor} from "@aztec-node/relay/RelayExecutor.sol";
import {RelayProofForwarder} from "@aztec-node/relay/RelayProofForwarder.sol";
import {RelayVault} from "@aztec-node/relay/RelayVault.sol";
import {IAztecRollup} from "@aztec-node/relay/interfaces/IAztecRollup.sol";
import {IRelayProofForwarder} from "@aztec-node/relay/interfaces/IRelayProofForwarder.sol";
import {IRelayVault} from "@aztec-node/relay/interfaces/IRelayVault.sol";
import {IRollupCore, SubmitEpochRootProofArgs} from "@aztec/core/interfaces/IRollup.sol";
import {IVerifier} from "@aztec/core/interfaces/IVerifier.sol";
import {Constants} from "@aztec/core/libraries/ConstantsGen.sol";
import {Errors} from "@aztec/core/libraries/Errors.sol";
import {Epoch} from "@aztec/core/libraries/TimeLib.sol";
import {VmSafe} from "forge-std/Vm.sol";
import {DeployedRollupFixture} from "./DeployedRollupFixture.sol";

/// @notice A cheatcode of forge that the published forge-std does not declare
interface VmCool {
  /// @notice Marks an account and its storage as not accessed yet
  function cool(address _target) external;
}

/// @notice Takes the place of the vault, and does with each call what its mode says
contract HostileVault {
  enum Mode {
    ReportGas,
    Revert,
    BurnGas,
    ReturnHugeData,
    RevertWithHugeData,
    SubmitAgain
  }

  event GasReceived(uint256 amount);

  Mode private immutable MODE;
  SubmitEpochRootProofArgs private args;

  constructor(Mode _mode) {
    MODE = _mode;
  }

  fallback() external {
    uint256 received = gasleft();
    if (MODE == Mode.ReportGas) {
      emit GasReceived(received);
    } else if (MODE == Mode.Revert) {
      revert("no");
    } else if (MODE == Mode.BurnGas) {
      assembly {
        invalid()
      }
    } else if (MODE == Mode.ReturnHugeData) {
      assembly {
        return(0, 380000)
      }
    } else if (MODE == Mode.RevertWithHugeData) {
      assembly {
        revert(0, 380000)
      }
    } else {
      // It always fails, since the vault gets less gas than what the forwarder sets aside.
      IRelayProofForwarder(msg.sender).submitEpochRootProof(args);
    }
  }
}

/// @notice Accepts any proof, and uses all the gas that it gets
contract GreedyRollup {
  fallback() external {
    while (gasleft() > 100) {}
  }
}

/// @notice Submits proofs to the published rollup through the forwarder, with the real vault and with others
contract RelayProofForwarderTest is DeployedRollupFixture {
  uint256 private constant FIRST = 32;
  uint256 private constant LAST = 63;
  /// @dev What IRelayVault asks callers to forward
  uint256 private constant RECORDING_GAS = 350_000;

  address private prover = makeAddr("prover");
  address private publisher = makeAddr("publisher");
  IRelayVault private vault;
  RelayProofForwarder private forwarder;
  /// @dev The accounts that a transaction with a proof accesses
  address[] private accounts;

  function setUp() external {
    deployRollup();
    IAztecRollup aztecRollup = IAztecRollup(address(rollup));
    bytes32 ledger = bytes32(uint256(3));
    address predicted = vm.computeCreateAddress(address(this), vm.getNonce(address(this)) + 1);
    RelayExecutor executor = new RelayExecutor(aztecRollup, ledger, predicted, 0);
    vault = IRelayVault(address(new RelayVault(aztecRollup, ledger, address(this), address(executor))));
    forwarder = new RelayProofForwarder(vault);

    propose(0, 1, 31);
    rollup.submitEpochRootProof(makeProof(1, 31, makeAddr("first prover")));
    propose(1, 0, 32);
    vm.warp(slotTime(2 * EPOCH_DURATION));
    accounts = findAccessedAccounts();
  }

  function test_IsForTheRollupOfTheVault() external {
    assertEq(forwarder.VAULT(), address(vault));
    assertEq(forwarder.ROLLUP(), address(rollup));
    assertEq(IRelayProofForwarder.submitEpochRootProof.selector, IRollupCore.submitEpochRootProof.selector);

    vm.expectRevert();
    new RelayProofForwarder(IRelayVault(makeAddr("nothing")));
  }

  function test_SkipsRecordingAnEmptyPrefixAndRecordsTheFirstMessage() external {
    rollup.submitEpochRootProof(makeProof(FIRST, LAST, prover));
    messageRoot = bytes32(Constants.EMPTY_EPOCH_OUT_HASH);
    propose(2, 0, 1);
    messageRoot = 0;
    propose(2, 1, 3);

    SubmitEpochRootProofArgs memory args = makeProof(LAST + 1, LAST + 1, prover);
    uint256 snapshot = vm.snapshotState();
    uint256 direct = measure(address(rollup), args);
    vm.revertToState(snapshot);
    uint256 forwarded = measure(address(forwarder), args);
    assertLt(forwarded, direct + 50_000, "should not read all 32 Outbox slots");
    assertEq(rollup.getProvenCheckpointNumber(), LAST + 1);
    (uint256 checkpoint,) = vault.getProofObservation(2, 0);
    assertEq(checkpoint, 0);

    forwardGuarded(makeProof(LAST + 1, LAST + 4, prover), 3);
    (checkpoint,) = vault.getProofObservation(2, 3);
    assertEq(checkpoint, LAST + 4);
  }

  function test_AnEmptyProofStillRecordsALongerNonemptyTip() external {
    rollup.submitEpochRootProof(makeProof(FIRST, LAST, prover));
    messageRoot = bytes32(Constants.EMPTY_EPOCH_OUT_HASH);
    propose(2, 0, 1);
    messageRoot = 0;
    propose(2, 1, 3);
    rollup.submitEpochRootProof(makeProof(LAST + 1, LAST + 4, makeAddr("other prover")));
    forward(makeProof(LAST + 1, LAST + 1, prover));
    (uint256 checkpoint,) = vault.getProofObservation(2, 3);
    assertEq(checkpoint, LAST + 4);
  }

  function test_ReservesGasForRecordingIfTheTipCheckFails() external {
    SubmitEpochRootProofArgs memory args = makeProof(FIRST, LAST, prover);
    args.args.outHash = bytes32(Constants.EMPTY_EPOCH_OUT_HASH);
    vm.etch(address(rollup), address(new GreedyRollup()).code);
    uint256 snapshot = vm.snapshotState();

    replaceVault(HostileVault.Mode.ReportGas);
    vm.recordLogs();
    assertTrue(submit(address(forwarder), args, 600_000));
    VmSafe.Log[] memory logs = vm.getRecordedLogs();
    assertEq(logs[0].emitter, address(vault));
    assertApproxEqAbs(abi.decode(logs[0].data, (uint256)), RECORDING_GAS, 200);
    vm.revertToState(snapshot);

    replaceVault(HostileVault.Mode.BurnGas);
    vm.expectEmit(address(forwarder));
    emit IRelayProofForwarder.ProofNotRecorded(FIRST, LAST);
    assertTrue(submit(address(forwarder), args, 600_000));
  }

  function test_RecordsAProofInTheSameTransaction() external {
    vm.expectCall(address(vault), abi.encodeWithSignature("recordProvenCheckpoint(uint8)", 32));
    vm.expectEmit(address(rollup));
    emit IRollupCore.L2ProofVerified(LAST, prover);
    vm.expectEmit(address(vault));
    emit IRelayVault.ProofObserved(1, FIRST, LAST, uint40(block.timestamp));
    forward(makeProof(FIRST, LAST, prover));
    checkRecorded(LAST);
  }

  /// @dev The hint covers the whole range, and not only what the proof adds
  function test_RecordsALongerProofOfTheSameEpoch() external {
    forward(makeProof(FIRST, FIRST + 3, prover));
    uint256 firstTime = block.timestamp;
    vm.warp(firstTime + 12);
    vm.expectCall(address(vault), abi.encodeWithSignature("recordProvenCheckpoint(uint8)", 8));
    forward(makeProof(FIRST, FIRST + 7, prover));

    (, uint256 observedAt) = vault.getProofObservation(1, 3);
    assertEq(observedAt, firstTime);
    checkRecorded(FIRST + 7);
  }

  /// @dev Another proof can land first, without a record. The hint of this one is then too small.
  function test_RecordsTheProvenTipIfALongerProofLandedFirst() external {
    rollup.submitEpochRootProof(makeProof(FIRST, LAST, makeAddr("another prover")));
    forward(makeProof(FIRST, FIRST + 3, prover));
    assertEq(rollup.getProvenCheckpointNumber(), LAST);
    checkRecorded(LAST);
  }

  function test_AcceptsAProofOfAnEpochBehindTheProvenTip() external {
    propose(2, 0, 4);
    rollup.submitEpochRootProof(makeProof(FIRST, LAST, makeAddr("another prover")));
    rollup.submitEpochRootProof(makeProof(LAST + 1, LAST + 4, makeAddr("another prover")));
    forward(makeProof(FIRST, LAST, prover));
    assertTrue(rollup.getHasSubmitted(Epoch.wrap(1), 32, prover));
    (uint256 checkpoint,) = vault.getProofObservation(2, 3);
    assertEq(checkpoint, LAST + 4);
  }

  /// @dev Everything that the rollup, its token and its other contracts store is the same, whoever calls
  function test_TheRollupDoesNotCareWhoCalls() external {
    SubmitEpochRootProofArgs memory args = makeProof(FIRST, LAST, prover);
    uint256 snapshot = vm.snapshotState();
    vm.startStateDiffRecording();
    vm.prank(publisher);
    rollup.submitEpochRootProof(args);
    (bytes32 direct, uint256 directWrites) = hashWrites(vm.stopAndReturnStateDiff());

    vm.revertToState(snapshot);
    vm.startStateDiffRecording();
    forward(args);
    (bytes32 forwarded, uint256 forwardedWrites) = hashWrites(vm.stopAndReturnStateDiff());
    assertGt(directWrites, 0);
    assertEq(forwardedWrites, directWrites);
    assertEq(forwarded, direct);
  }

  function test_TheProverInTheArgumentsEarnsTheRewards() external {
    forward(makeProof(FIRST, LAST, prover));
    Epoch epoch = Epoch.wrap(1);
    assertEq(rollup.getFirstProvenBy(LAST), prover);
    uint256 rewards = rollup.getSpecificProverRewardsForEpoch(epoch, prover);
    assertGt(rewards, 32 * CHECKPOINT_REWARD / 2);
    assertEq(rewards, rollup.getCollectiveProverRewardsForEpoch(epoch));
    assertEq(rollup.getSpecificProverRewardsForEpoch(epoch, address(forwarder)), 0);
    assertEq(rollup.getSpecificProverRewardsForEpoch(epoch, publisher), 0);

    vm.warp(slotTime(3 * EPOCH_DURATION));
    Epoch[] memory epochs = new Epoch[](1);
    epochs[0] = epoch;
    rollup.claimProverRewards(prover, epochs);
    assertEq(token.balanceOf(prover), rewards);
    checkHoldsNothing();
  }

  function test_FailsWithTheErrorsOfTheRollup() external {
    SubmitEpochRootProofArgs memory args = makeProof(FIRST, LAST, prover);
    bytes32 archive = args.args.previousArchive;
    args.args.previousArchive = "another";
    checkRejected(
      args, abi.encodeWithSelector(Errors.Rollup__InvalidPreviousArchive.selector, archive, bytes32("another"))
    );

    args = makeProof(FIRST + 1, LAST, prover);
    checkRejected(args, abi.encodeWithSelector(Errors.Rollup__StartIsNotFirstCheckpointOfEpoch.selector));

    args = makeProof(FIRST, LAST, prover);
    vm.mockCall(verifier, abi.encodeWithSelector(IVerifier.verify.selector), abi.encode(false));
    checkRejected(args, abi.encodeWithSelector(Errors.Rollup__InvalidProof.selector));
    vm.mockCallRevert(verifier, abi.encodeWithSelector(IVerifier.verify.selector), "");
    checkRejected(args, "");
    vm.mockCallRevert(verifier, abi.encodeWithSelector(IVerifier.verify.selector), new bytes(5000));
    checkRejected(args, new bytes(5000));
    vm.clearMockedCalls();

    vm.warp(slotTime(3 * EPOCH_DURATION));
    // The checkpoints without a proof are gone by then.
    checkRejected(args, abi.encodeWithSelector(Errors.Rollup__InvalidCheckpointNumber.selector, 31, 32));
  }

  function test_RejectsARepeatedProof() external {
    SubmitEpochRootProofArgs memory args = makeProof(FIRST, LAST, prover);
    forward(args);
    vm.expectRevert(abi.encodeWithSelector(Errors.Rollup__ProverHaveAlreadySubmitted.selector, prover, 1));
    forward(args);
  }

  function test_KeepsTheProofWhateverTheVaultDoes() external {
    checkNotRecorded(HostileVault.Mode.Revert);
    checkNotRecorded(HostileVault.Mode.BurnGas);
    checkNotRecorded(HostileVault.Mode.RevertWithHugeData);
    checkNotRecorded(HostileVault.Mode.SubmitAgain);
  }

  function test_IgnoresWhatTheVaultReturns() external {
    replaceVault(HostileVault.Mode.ReturnHugeData);
    vm.expectCall(address(vault), abi.encodeWithSignature("recordProvenCheckpoint(uint8)", 32));
    forward(makeProof(FIRST, LAST, prover));
    assertEq(rollup.getProvenCheckpointNumber(), LAST);
  }

  /// @dev There is no limit at which the proof goes through and the vault gets less gas than it needs
  function test_NoGasLimitProvesWithoutRecording() external {
    SubmitEpochRootProofArgs memory args = makeProof(FIRST, LAST, prover);
    uint256 leastGas = findLeastGas(address(forwarder), args);
    uint256 leastGasOfTheRollup = findLeastGas(address(rollup), args);
    emit log_named_uint("least gas to submit to the rollup", leastGasOfTheRollup);
    emit log_named_uint("least gas to submit to the forwarder", leastGas);

    uint256 snapshot = vm.snapshotState();
    for (uint256 gasLimit = leastGas; gasLimit < leastGas + 400_000; gasLimit += 7919) {
      assertTrue(submit(address(forwarder), args, gasLimit));
      checkRecorded(LAST);
      vm.revertToState(snapshot);
    }
    for (uint256 gasLimit = 20_000; gasLimit < leastGas; gasLimit += 7919) {
      assertFalse(submit(address(forwarder), args, gasLimit));
      assertLt(rollup.getProvenCheckpointNumber(), LAST);
    }
  }

  /// @dev Not even then does it take what is set aside for the vault, or for finishing if the vault burns that
  function test_TheRollupCannotUseTheGasOfTheVault() external {
    SubmitEpochRootProofArgs memory args = makeProof(FIRST, LAST, prover);
    vm.etch(address(rollup), address(new GreedyRollup()).code);
    uint256 snapshot = vm.snapshotState();
    for (uint256 gasLimit = 400_000; gasLimit < 30_000_000; gasLimit = gasLimit * 5 / 4) {
      replaceVault(HostileVault.Mode.ReportGas);
      vm.recordLogs();
      assertTrue(submit(address(forwarder), args, gasLimit));
      VmSafe.Log[] memory logs = vm.getRecordedLogs();
      assertEq(logs[0].emitter, address(vault));
      // The vault spends a bit before it looks.
      assertApproxEqAbs(abi.decode(logs[0].data, (uint256)), RECORDING_GAS, 200);
      vm.revertToState(snapshot);

      replaceVault(HostileVault.Mode.BurnGas);
      vm.expectEmit(address(forwarder));
      emit IRelayProofForwarder.ProofNotRecorded(FIRST, LAST);
      assertTrue(submit(address(forwarder), args, gasLimit));
      vm.revertToState(snapshot);
    }
  }

  function test_FinishesAtTheLeastLimitEvenIfTheVaultBurnsItsGas() external {
    SubmitEpochRootProofArgs memory args = makeProof(FIRST, LAST, prover);
    uint256 leastGas = findLeastGas(address(forwarder), args);
    replaceVault(HostileVault.Mode.BurnGas);
    assertEq(findLeastGas(address(forwarder), args), leastGas);
    vm.expectEmit(address(forwarder));
    emit IRelayProofForwarder.ProofNotRecorded(FIRST, LAST);
    assertTrue(submit(address(forwarder), args, leastGas));
    assertEq(rollup.getProvenCheckpointNumber(), LAST);
  }

  function test_TheGuardAcceptsAProofThatProvesEnough() external {
    vm.expectCall(address(vault), abi.encodeWithSignature("recordProvenCheckpoint(uint8)", 32));
    vm.expectEmit(address(rollup));
    emit IRollupCore.L2ProofVerified(LAST, prover);
    // The most that the proof can add.
    forwardGuarded(makeProof(FIRST, LAST, prover), 32);
    checkRecorded(LAST);
  }

  /// @dev Whatever the tip is by the time of the block, and whoever moved it
  function test_TheGuardCountsOnlyWhatIsNotProvenYet() external {
    SubmitEpochRootProofArgs memory args = makeProof(FIRST, FIRST + 4, prover);
    uint256 snapshot = vm.snapshotState();
    for (uint256 proven = 0; proven <= 6; proven++) {
      if (proven > 0) {
        rollup.submitEpochRootProof(makeProof(FIRST, FIRST + proven - 1, makeAddr("another prover")));
      }
      uint256 added = proven < 5 ? 5 - proven : 0;
      for (uint256 minimum = 1; minimum <= 5; minimum++) {
        uint256 moved = vm.snapshotState();
        if (added >= minimum) {
          forwardGuarded(args, minimum);
          checkRecorded(FIRST + 4);
        } else {
          checkGuardRejects(
            args,
            minimum,
            abi.encodeWithSelector(
              RelayProofForwarder.RelayProofForwarder__TooFewNewCheckpoints.selector, added, minimum
            )
          );
        }
        vm.revertToState(moved);
      }
      vm.revertToState(snapshot);
    }
  }

  /// @dev A prover that has to prove an epoch gets its share even if the epoch is proven already
  function test_OnlyTheGuardRejectsAProofThatProvesNothingNew() external {
    SubmitEpochRootProofArgs memory args = makeProof(FIRST, LAST, prover);
    rollup.submitEpochRootProof(makeProof(FIRST, LAST, makeAddr("another prover")));
    checkGuardRejects(
      args, 1, abi.encodeWithSelector(RelayProofForwarder.RelayProofForwarder__TooFewNewCheckpoints.selector, 0, 1)
    );
    forward(args);
    assertTrue(rollup.getHasSubmitted(Epoch.wrap(1), 32, prover));
  }

  function test_TheGuardRejectsMinimumsThatMakeNoSense() external {
    SubmitEpochRootProofArgs memory args = makeProof(FIRST, LAST, prover);
    uint256[3] memory minimums = [0, 33, type(uint256).max];
    for (uint256 i = 0; i < minimums.length; i++) {
      checkGuardRejects(
        args,
        minimums[i],
        abi.encodeWithSelector(
          RelayProofForwarder.RelayProofForwarder__InvalidMinimum.selector, minimums[i], FIRST, LAST
        )
      );
    }
  }

  function test_TheGuardRejectsRangesThatCannotBeProvenNext() external {
    SubmitEpochRootProofArgs memory args = makeProof(FIRST, LAST, prover);
    args.start = 0;
    checkGuardRejects(
      args, 1, abi.encodeWithSelector(RelayProofForwarder.RelayProofForwarder__InvalidRange.selector, 0, LAST)
    );
    args.start = LAST + 1;
    checkGuardRejects(
      args, 1, abi.encodeWithSelector(RelayProofForwarder.RelayProofForwarder__InvalidRange.selector, LAST + 1, LAST)
    );
    args.start = FIRST + 1;
    checkGuardRejects(
      args,
      1,
      abi.encodeWithSelector(RelayProofForwarder.RelayProofForwarder__NotNextToProven.selector, FIRST + 1, FIRST - 1)
    );
    args.start = 0;
    args.end = type(uint256).max;
    checkGuardRejects(
      args,
      type(uint256).max,
      abi.encodeWithSelector(RelayProofForwarder.RelayProofForwarder__InvalidRange.selector, 0, args.end)
    );
  }

  /// @dev What the rollup gets, stores and answers is the same with both functions
  function test_TheGuardChangesNothingForTheRollup() external {
    SubmitEpochRootProofArgs memory args = makeProof(FIRST, LAST, prover);
    uint256 snapshot = vm.snapshotState();
    vm.startStateDiffRecording();
    forward(args);
    (bytes32 expected, uint256 writes) = hashWrites(vm.stopAndReturnStateDiff());
    vm.revertToState(snapshot);

    vm.expectCall(address(rollup), abi.encodeCall(IRollupCore.submitEpochRootProof, (args)));
    vm.startStateDiffRecording();
    forwardGuarded(args, 1);
    (bytes32 actual, uint256 guardedWrites) = hashWrites(vm.stopAndReturnStateDiff());
    assertEq(guardedWrites, writes);
    assertEq(actual, expected);
    vm.revertToState(snapshot);

    vm.mockCallRevert(verifier, abi.encodeWithSelector(IVerifier.verify.selector), new bytes(5000));
    checkGuardRejects(args, 1, new bytes(5000));
  }

  function test_TheGuardKeepsTheProofWhateverTheVaultDoes() external {
    replaceVault(HostileVault.Mode.BurnGas);
    vm.expectEmit(address(forwarder));
    emit IRelayProofForwarder.ProofNotRecorded(FIRST, LAST);
    forwardGuarded(makeProof(FIRST, LAST, prover), 32);
    assertEq(rollup.getProvenCheckpointNumber(), LAST);
  }

  /// @dev There is no limit at which a guarded proof goes through and the vault gets less gas than it needs
  function test_NoGasLimitProvesWithoutRecordingBehindTheGuard() external {
    bytes memory data = encodeGuarded(makeProof(FIRST, LAST, prover), 32);
    uint256 leastGas = findLeastGas(address(forwarder), data);
    emit log_named_uint("least gas to submit with the guard", leastGas);
    uint256 snapshot = vm.snapshotState();
    for (uint256 gasLimit = leastGas; gasLimit < leastGas + 400_000; gasLimit += 7919) {
      assertTrue(submit(address(forwarder), data, gasLimit));
      checkRecorded(LAST);
      vm.revertToState(snapshot);
    }
    for (uint256 gasLimit = 20_000; gasLimit < leastGas; gasLimit += 7919) {
      assertFalse(submit(address(forwarder), data, gasLimit));
      assertLt(rollup.getProvenCheckpointNumber(), LAST);
    }
  }

  /// @dev A proof that is late costs little, since the guard is before the verification
  function test_TheGuardFailsEarly() external {
    bytes memory data = encodeGuarded(makeProof(FIRST, LAST, prover), 1);
    rollup.submitEpochRootProof(makeProof(FIRST, LAST, makeAddr("another prover")));
    vm.expectCall(address(rollup), abi.encodeWithSelector(IRollupCore.submitEpochRootProof.selector), 0);
    cool();
    uint256 gasUsed = gasleft();
    (bool success,) = address(forwarder).call(data);
    gasUsed -= gasleft();
    assertFalse(success);
    assertLt(gasUsed, 50_000);
  }

  function test_TakesNoFundsOrOtherCalls() external {
    vm.deal(address(this), 1 ether);
    (bool success,) = address(forwarder).call{value: 1}("");
    assertFalse(success);
    (success,) = address(forwarder).call{value: 1}(
      abi.encodeCall(IRelayProofForwarder.submitEpochRootProof, (makeProof(FIRST, LAST, prover)))
    );
    assertFalse(success);
    (success,) = address(forwarder).call(abi.encodeCall(IRollupCore.prune, ()));
    assertFalse(success);
  }

  function test_GasUsed() external {
    SubmitEpochRootProofArgs memory args = makeProof(FIRST, LAST, prover);
    uint256 snapshot = vm.snapshotState();
    uint256 direct = measure(address(rollup), args);
    vm.revertToState(snapshot);
    uint256 recorded = measure(address(forwarder), args);
    checkRecorded(LAST);
    vm.revertToState(snapshot);
    replaceVault(HostileVault.Mode.BurnGas);
    uint256 burned = measure(address(forwarder), args);
    vm.revertToState(snapshot);
    cool();
    uint256 guarded = gasleft();
    forwarder.submitEpochRootProofGuarded(args, 32);
    guarded -= gasleft();
    emit log_named_uint("direct", direct);
    emit log_named_uint("added by the guard", guarded - recorded);
    emit log_named_uint("added by the forwarder and the record", recorded - direct);
    emit log_named_uint("added if the vault burns its gas", burned - direct);
  }

  function checkRejected(SubmitEpochRootProofArgs memory _args, bytes memory _reason) private {
    bytes memory data = abi.encodeCall(IRollupCore.submitEpochRootProof, (_args));
    (bool success, bytes memory reason) = address(rollup).call(data);
    assertFalse(success);
    assertEq(reason, _reason, "error of the rollup");
    (success, reason) = address(forwarder).call(data);
    assertFalse(success);
    assertEq(reason, _reason, "error of the forwarder");
  }

  function checkGuardRejects(SubmitEpochRootProofArgs memory _args, uint256 _minimumNew, bytes memory _reason) private {
    (bool success, bytes memory reason) = address(forwarder).call(encodeGuarded(_args, _minimumNew));
    assertFalse(success);
    assertEq(reason, _reason);
  }

  function checkNotRecorded(HostileVault.Mode _mode) private {
    uint256 snapshot = vm.snapshotState();
    replaceVault(_mode);
    vm.expectEmit(address(forwarder));
    emit IRelayProofForwarder.ProofNotRecorded(FIRST, LAST);
    forward(makeProof(FIRST, LAST, prover));
    assertEq(rollup.getProvenCheckpointNumber(), LAST);
    assertEq(rollup.getFirstProvenBy(LAST), prover);
    checkHoldsNothing();
    vm.revertToState(snapshot);
  }

  function checkRecorded(uint256 _checkpoint) private view {
    (uint256 checkpoint, uint256 observedAt) = vault.getProofObservation(1, _checkpoint - FIRST);
    assertEq(checkpoint, _checkpoint, "recorded checkpoint");
    assertEq(observedAt, block.timestamp, "time of the record");
  }

  function checkHoldsNothing() private view {
    assertEq(token.balanceOf(address(forwarder)), 0);
    assertEq(address(forwarder).balance, 0);
  }

  function forward(SubmitEpochRootProofArgs memory _args) private {
    vm.prank(publisher);
    forwarder.submitEpochRootProof(_args);
  }

  function forwardGuarded(SubmitEpochRootProofArgs memory _args, uint256 _minimumNew) private {
    vm.prank(publisher);
    forwarder.submitEpochRootProofGuarded(_args, _minimumNew);
  }

  function encodeGuarded(SubmitEpochRootProofArgs memory _args, uint256 _minimumNew)
    private
    pure
    returns (bytes memory)
  {
    return abi.encodeCall(IRelayProofForwarder.submitEpochRootProofGuarded, (_args, _minimumNew));
  }

  function submit(address _to, SubmitEpochRootProofArgs memory _args, uint256 _gas) private returns (bool success) {
    return submit(_to, abi.encodeCall(IRollupCore.submitEpochRootProof, (_args)), _gas);
  }

  function submit(address _to, bytes memory _data, uint256 _gas) private returns (bool success) {
    cool();
    (success,) = _to.call{gas: _gas}(_data);
  }

  function findAccessedAccounts() private returns (address[] memory accessed) {
    uint256 snapshot = vm.snapshotState();
    vm.startStateDiffRecording();
    forward(makeProof(FIRST, LAST, prover));
    VmSafe.AccountAccess[] memory accesses = vm.stopAndReturnStateDiff();
    vm.revertToState(snapshot);
    accessed = new address[](accesses.length);
    for (uint256 i = 0; i < accesses.length; i++) {
      accessed[i] = accesses[i].account;
    }
  }

  /// @dev Makes the next call cost what it costs in a transaction of its own
  function cool() private {
    for (uint256 i = 0; i < accounts.length; i++) {
      VmCool(address(vm)).cool(accounts[i]);
    }
  }

  function measure(address _to, SubmitEpochRootProofArgs memory _args) private returns (uint256 gasUsed) {
    bytes memory data = abi.encodeCall(IRollupCore.submitEpochRootProof, (_args));
    cool();
    gasUsed = gasleft();
    (bool success,) = _to.call(data);
    gasUsed -= gasleft();
    assertTrue(success);
  }

  /// @dev Searches for the least gas with which a call succeeds, as nodes do to estimate it
  function findLeastGas(address _to, SubmitEpochRootProofArgs memory _args) private returns (uint256) {
    return findLeastGas(_to, abi.encodeCall(IRollupCore.submitEpochRootProof, (_args)));
  }

  function findLeastGas(address _to, bytes memory _data) private returns (uint256) {
    uint256 snapshot = vm.snapshotState();
    uint256 low = 0;
    uint256 high = 16_000_000;
    while (high - low > 1) {
      uint256 middle = (low + high) / 2;
      if (submit(_to, _data, middle)) {
        high = middle;
      } else {
        low = middle;
      }
      vm.revertToState(snapshot);
    }
    return high;
  }

  function replaceVault(HostileVault.Mode _mode) private {
    vm.etch(address(vault), address(new HostileVault(_mode)).code);
  }

  /// @dev Hashes all the writes to storage other than the ones of the vault, in order
  function hashWrites(VmSafe.AccountAccess[] memory _accesses) private view returns (bytes32 hash, uint256 count) {
    for (uint256 i = 0; i < _accesses.length; i++) {
      VmSafe.StorageAccess[] memory writes = _accesses[i].storageAccesses;
      for (uint256 j = 0; j < writes.length; j++) {
        if (writes[j].isWrite && writes[j].account != address(vault)) {
          hash = keccak256(abi.encode(hash, writes[j].account, writes[j].slot, writes[j].newValue));
          count++;
        }
      }
    }
  }
}
