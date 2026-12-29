// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {RelayTargetMock} from "@aztec-node/mock/RelayTargetMock.sol";
import {RelayExecutor} from "@aztec-node/relay/RelayExecutor.sol";
import {RelayProofForwarder} from "@aztec-node/relay/RelayProofForwarder.sol";
import {RelayVault} from "@aztec-node/relay/RelayVault.sol";
import {SubmissionGuard} from "@aztec-node/relay/SubmissionGuard.sol";
import {IAztecRollup} from "@aztec-node/relay/interfaces/IAztecRollup.sol";
import {IRelayExecutor, RelayCall} from "@aztec-node/relay/interfaces/IRelayExecutor.sol";
import {IRelayProofForwarder} from "@aztec-node/relay/interfaces/IRelayProofForwarder.sol";
import {IRelayVault} from "@aztec-node/relay/interfaces/IRelayVault.sol";
import {GuardedExit, ISubmissionGuard, SubmissionPlan} from "@aztec-node/relay/interfaces/ISubmissionGuard.sol";
import {RelayRequestLib, RelayTerms} from "@aztec-node/relay/libraries/RelayRequestLib.sol";
import {OutboxWitness, REQUIRE_PROVEN_FLAG} from "@aztec-node/relay/RelayTypes.sol";
import {IRollupCore, SubmitEpochRootProofArgs} from "@aztec/core/interfaces/IRollup.sol";
import {IVerifier} from "@aztec/core/interfaces/IVerifier.sol";
import {DataStructures} from "@aztec/core/libraries/DataStructures.sol";
import {Errors} from "@aztec/core/libraries/Errors.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {DeployedRollupFixture} from "./DeployedRollupFixture.sol";
import {RelayCallFixture} from "./RelayCallFixture.sol";

/// @notice Plans for the published rollup, with the real vault, executor and forwarder
contract SubmissionGuardTest is DeployedRollupFixture, RelayCallFixture {
  bytes32 private constant LEDGER = bytes32(uint256(3));
  uint256 private constant PROVEN = 31;
  uint256 private constant FIRST = 32;
  /// @dev The end of the proofs, except where a test says otherwise
  uint256 private constant LAST = 39;
  uint256 private constant EXITS = 9;
  uint32 private constant TARGET_GAS = 100_000;
  uint256 private constant PRICE = 1e7;

  address private publisher = makeAddr("publisher");
  address private prover = makeAddr("prover");
  address private payee = makeAddr("payee");
  address private relayer = makeAddr("relayer");
  RelayTargetMock private target = new RelayTargetMock();
  IRelayVault private vault;
  RelayExecutor private executor;
  RelayProofForwarder private forwarder;
  SubmissionGuard private guard;

  /// @dev In ascending order of their IDs
  RelayCall[] private calls;
  bytes32[] private ids;

  function setUp() external {
    deployRollup();
    vm.txGasPrice(2 gwei);
    IAztecRollup aztecRollup = IAztecRollup(address(rollup));
    address predicted = vm.computeCreateAddress(address(this), vm.getNonce(address(this)) + 1);
    executor = new RelayExecutor(aztecRollup, LEDGER, predicted, 0);
    vault = IRelayVault(address(new RelayVault(aztecRollup, LEDGER, address(this), address(executor))));
    forwarder = new RelayProofForwarder(vault);
    guard = new SubmissionGuard(forwarder);

    propose(0, 1, PROVEN);
    rollup.submitEpochRootProof(makeProof(1, PROVEN, makeAddr("first prover")));
    buildExits();
    propose(1, 0, 32);
    vm.warp(slotTime(2 * EPOCH_DURATION));
    vm.roll(1000);
  }

  function test_TakesEverythingFromTheForwarder() external {
    assertEq(guard.FORWARDER(), address(forwarder));
    assertEq(guard.ROLLUP(), address(rollup));
    assertEq(guard.VAULT(), address(vault));
    assertEq(guard.EXECUTOR(), address(executor));

    vm.expectRevert();
    new SubmissionGuard(IRelayProofForwarder(makeAddr("nothing")));
  }

  function test_ProvesAndExecutesInOneBlock() external {
    SubmitEpochRootProofArgs memory args = makeProof(FIRST, LAST, prover);
    for (uint256 count = 1; count <= 8; count *= 2) {
      uint256 snapshot = vm.snapshotState();
      SubmissionPlan memory plan = makePlan(args, count);
      vm.expectRevert();
      this.execute(0, payee);

      submit(plan, args);
      assertEq(rollup.getProvenCheckpointNumber(), LAST);
      assertEq(rollup.getFirstProvenBy(FIRST), prover);
      for (uint256 i = 0; i < count; i++) {
        checkRejects(plan, abi.encodeWithSelector(SubmissionGuard.SubmissionGuard__NotEnough.selector, i, count));
        this.execute(i, payee);
      }
      check(plan);
      vm.revertToState(snapshot);
    }
  }

  /// @dev The proof starts with its epoch, but only what it adds is new
  function test_AcceptsAProofOfAnEpochThatIsPartlyProven() external {
    rollup.submitEpochRootProof(makeProof(FIRST, FIRST + 3, makeAddr("another prover")));
    vm.warp(block.timestamp + 12);
    SubmitEpochRootProofArgs memory args = makeProof(FIRST, LAST, prover);
    SubmissionPlan memory plan = makePlan(args, 1);
    assertEq(plan.provenBefore, FIRST + 3);
    submit(plan, args);
    this.execute(0, payee);
    check(plan);
  }

  /// @dev For all the ways in which some of the executions are missing
  function test_CountsTheWeightsOfTheExecutionsInTheBlock() external {
    SubmitEpochRootProofArgs memory args = makeProof(FIRST, LAST, prover);
    SubmissionPlan memory plan = makePlan(args, 3);
    (plan.exits[0].weight, plan.exits[1].weight, plan.exits[2].weight) = (4, 3, 1);
    uint256 snapshot = vm.snapshotState();
    for (plan.needed = 1; plan.needed <= 8; plan.needed++) {
      for (uint256 executed = 0; executed < 8; executed++) {
        submit(plan, args);
        uint256 income = 0;
        for (uint256 i = 0; i < 3; i++) {
          if (executed >> i & 1 == 0) continue;
          this.execute(i, payee);
          income += plan.exits[i].weight;
        }
        if (income >= plan.needed) {
          check(plan);
        } else {
          checkRejects(
            plan, abi.encodeWithSelector(SubmissionGuard.SubmissionGuard__NotEnough.selector, income, plan.needed)
          );
        }
        vm.revertToState(snapshot);
      }
    }
  }

  function test_AnExecutionWithoutWeightCanBeMissing() external {
    SubmitEpochRootProofArgs memory args = makeProof(FIRST, LAST, prover);
    SubmissionPlan memory plan = makePlan(args, 2);
    plan.exits[1].weight = 0;
    plan.needed = 1;
    submit(plan, args);
    this.execute(0, payee);
    check(plan);
  }

  function test_RevertWhen_AnExecutionPaysTooLittle() external {
    SubmitEpochRootProofArgs memory args = makeProof(FIRST, LAST, prover);
    SubmissionPlan memory plan = makePlan(args, 2);
    uint256 snapshot = vm.snapshotState();
    submit(plan, args);
    this.execute(0, payee);
    this.execute(1, payee);
    (, uint96 payment) = executor.getReceipt(ids[1]);
    assertGt(payment, 0);
    vm.revertToState(snapshot);

    // The first one is all that the plan needs, and the second one adds nothing.
    plan.needed = 1;
    for (uint128 weight = 0; weight < 2; weight++) {
      for (uint96 missing = 0; missing < 2; missing++) {
        plan.exits[1].weight = weight;
        plan.exits[1].minGasPayment = payment + missing;
        submit(plan, args);
        this.execute(0, payee);
        check(plan);
        this.execute(1, payee);
        if (missing == 0) {
          check(plan);
        } else {
          checkRejects(
            plan,
            abi.encodeWithSelector(
              SubmissionGuard.SubmissionGuard__Underpaid.selector, ids[1], payment, payment + missing
            )
          );
        }
        vm.revertToState(snapshot);
      }
    }
  }

  /// @dev Whatever it paid, since it is not ours
  function test_IgnoresTheExecutionsOfOthers() external {
    SubmitEpochRootProofArgs memory args = makeProof(FIRST, LAST, prover);
    SubmissionPlan memory plan = makePlan(args, 2);
    plan.needed = 1;
    plan.exits[1].minGasPayment = type(uint96).max;
    submit(plan, args);
    this.execute(1, makeAddr("another payee"));
    checkRejects(plan, abi.encodeWithSelector(SubmissionGuard.SubmissionGuard__NotEnough.selector, 0, 1));
    this.execute(0, payee);
    check(plan);
  }

  function test_RevertWhen_TheCallerIsNotThePublisher() external {
    SubmitEpochRootProofArgs memory args = makeProof(FIRST, LAST, prover);
    SubmissionPlan memory plan = makePlan(args, 1);
    bytes memory reason =
      abi.encodeWithSelector(SubmissionGuard.SubmissionGuard__NotPublisher.selector, relayer, publisher);
    vm.startPrank(relayer);
    vm.expectRevert(reason);
    guard.submitProof(plan, args);
    vm.stopPrank();

    submit(plan, args);
    this.execute(0, payee);
    vm.startPrank(relayer);
    vm.expectRevert(reason);
    guard.assertTips(plan);
    // Nor can it take over the plan.
    plan.publisher = relayer;
    vm.expectRevert(SubmissionGuard.SubmissionGuard__NoProof.selector);
    guard.assertTips(plan);
    vm.stopPrank();
  }

  function test_RevertWhen_ThePublisherHasCode() external {
    SubmitEpochRootProofArgs memory args = makeProof(FIRST, LAST, prover);
    SubmissionPlan memory plan = makePlan(args, 1);
    bytes memory reason = abi.encodeWithSelector(SubmissionGuard.SubmissionGuard__PublisherHasCode.selector, publisher);
    uint256 snapshot = vm.snapshotState();
    // What an account that delegates to a contract has.
    bytes memory delegation = bytes.concat(hex"ef0100", bytes20(address(target)));
    vm.etch(publisher, delegation);
    submitRejects(plan, args, reason);
    vm.revertToState(snapshot);

    submit(plan, args);
    this.execute(0, payee);
    vm.etch(publisher, delegation);
    checkRejects(plan, reason);
  }

  function test_RevertWhen_TheBlockIsAnother() external {
    SubmitEpochRootProofArgs memory args = makeProof(FIRST, LAST, prover);
    SubmissionPlan memory plan = makePlan(args, 1);
    bytes memory reason = abi.encodeWithSelector(SubmissionGuard.SubmissionGuard__WrongBlock.selector, plan.targetBlock);
    vm.roll(plan.targetBlock - 1);
    submitRejects(plan, args, reason);
    vm.roll(plan.targetBlock + 1);
    submitRejects(plan, args, reason);

    vm.roll(plan.targetBlock);
    plan.parentHash = "another";
    submitRejects(
      plan, args, abi.encodeWithSelector(SubmissionGuard.SubmissionGuard__WrongParent.selector, bytes32("another"))
    );

    plan = makePlan(args, 1);
    submit(plan, args);
    this.execute(0, payee);
    vm.roll(plan.targetBlock + 1);
    checkRejects(plan, reason);
  }

  function test_RevertWhen_TheTipsExpired() external {
    SubmitEpochRootProofArgs memory args = makeProof(FIRST, LAST, prover);
    SubmissionPlan memory plan = makePlan(args, 1);
    plan.tipDeadline = uint40(block.timestamp - 1);
    submitRejects(
      plan, args, abi.encodeWithSelector(SubmissionGuard.SubmissionGuard__TipsExpired.selector, block.timestamp - 1)
    );
    plan.tipDeadline = uint40(block.timestamp);
    submit(plan, args);
  }

  /// @dev A plan with the lowest price that one proposal can lead to is good with that proposal anywhere in its block
  function test_AProposalInTheBlockCanChangeThePrice() external {
    SubmitEpochRootProofArgs memory args = makeProof(FIRST, LAST, prover);
    SubmissionPlan memory plan = makePlan(args, 1);
    plan.minEthPerFeeAsset = PRICE * 9900 / 10_000;
    SubmissionPlan memory withoutMargin = makePlan(args, 1);
    withoutMargin.minEthPerFeeAsset = plan.minEthPerFeeAsset + 1;
    bytes memory reason = abi.encodeWithSelector(
      SubmissionGuard.SubmissionGuard__PriceTooLow.selector, plan.minEthPerFeeAsset, plan.minEthPerFeeAsset + 1
    );
    priceModifierBps = -100;
    uint256 snapshot = vm.snapshotState();

    propose(2, 0, 1);
    submitRejects(withoutMargin, args, reason);
    submit(plan, args);
    this.execute(0, payee);
    check(plan);
    vm.revertToState(snapshot);

    submit(plan, args);
    this.execute(0, payee);
    propose(2, 0, 1);
    check(plan);
    vm.revertToState(snapshot);

    submit(withoutMargin, args);
    this.execute(0, payee);
    propose(2, 0, 1);
    checkRejects(withoutMargin, reason);
  }

  function test_RevertWhen_TheVaultCouldNotPay() external {
    address[2] memory accounts = [address(0), address(vault)];
    for (uint256 i = 0; i < accounts.length; i++) {
      SubmitEpochRootProofArgs memory args = makeProof(FIRST, LAST, prover);
      SubmissionPlan memory plan = makePlan(args, 1);
      plan.payee = accounts[i];
      submitRejects(
        plan, args, abi.encodeWithSelector(SubmissionGuard.SubmissionGuard__InvalidPayee.selector, accounts[i])
      );

      args = makeProof(FIRST, LAST, accounts[i]);
      plan = makePlan(args, 1);
      submitRejects(
        plan, args, abi.encodeWithSelector(SubmissionGuard.SubmissionGuard__InvalidProver.selector, accounts[i])
      );
    }
    // The prover does not matter if there are no tips for it.
    SubmitEpochRootProofArgs memory withoutTips = makeProof(FIRST, LAST, address(vault));
    SubmissionPlan memory planWithoutTips = makePlan(withoutTips, 1);
    planWithoutTips.tipDeadline = 0;
    submit(planWithoutTips, withoutTips);
  }

  function test_RevertWhen_TheExecutionsAreNotValid() external {
    SubmitEpochRootProofArgs memory args = makeProof(FIRST, LAST, prover);
    bytes memory reason = abi.encodeWithSelector(SubmissionGuard.SubmissionGuard__InvalidExits.selector);

    submitRejects(makePlan(args, 9), args, reason);
    SubmissionPlan memory plan = makePlan(args, 2);
    plan.exits[1] = plan.exits[0];
    submitRejects(plan, args, reason);
    plan = makePlan(args, 2);
    (plan.exits[0], plan.exits[1]) = (plan.exits[1], plan.exits[0]);
    submitRejects(plan, args, reason);
    plan = makePlan(args, 1);
    plan.exits[0].requestId = 0;
    submitRejects(plan, args, reason);
  }

  function test_RevertWhen_TheExecutionsCannotAddUp() external {
    SubmitEpochRootProofArgs memory args = makeProof(FIRST, LAST, prover);
    SubmissionPlan memory plan = makePlan(args, 2);
    uint256[3] memory needed = [uint256(0), 3, type(uint256).max];
    for (uint256 i = 0; i < needed.length; i++) {
      plan.needed = needed[i];
      submitRejects(
        plan, args, abi.encodeWithSelector(SubmissionGuard.SubmissionGuard__InvalidNeeded.selector, needed[i], 2)
      );
    }
    plan = makePlan(args, 0);
    plan.needed = 1;
    submitRejects(plan, args, abi.encodeWithSelector(SubmissionGuard.SubmissionGuard__InvalidNeeded.selector, 1, 0));
    // The weights cannot wrap around.
    plan = makePlan(args, 8);
    for (uint256 i = 0; i < 8; i++) {
      plan.exits[i].weight = type(uint128).max;
    }
    plan.needed = 8 * uint256(type(uint128).max);
    submit(plan, args);
  }

  function test_RevertWhen_AnExecutionIsFromBeforeTheProof() external {
    SubmitEpochRootProofArgs memory args = makeProof(FIRST, LAST, prover);
    // The last one does not need the proof.
    this.execute(EXITS, relayer);
    SubmissionPlan memory plan = makePlan(args, 1);
    plan.exits[0].requestId = ids[EXITS];
    submitRejects(
      plan, args, abi.encodeWithSelector(SubmissionGuard.SubmissionGuard__AlreadyExecuted.selector, ids[EXITS])
    );
  }

  function test_RevertWhen_ThePublisherHasAPlanInTheBlock() external {
    SubmitEpochRootProofArgs memory args = makeProof(FIRST, FIRST + 3, prover);
    SubmissionPlan memory plan = makePlan(args, 1);
    uint256 snapshot = vm.snapshotState();
    submit(plan, args);
    args = makeProof(FIRST, LAST, prover);
    SubmissionPlan memory second = makePlan(args, 2);
    submitRejects(second, args, abi.encodeWithSelector(SubmissionGuard.SubmissionGuard__PlanInSameBlock.selector));

    // Another publisher can have one, which does not change the first.
    second.publisher = relayer;
    vm.prank(relayer);
    guard.submitProof(second, args);
    checkRejects(plan, abi.encodeWithSelector(SubmissionGuard.SubmissionGuard__NotEnough.selector, 0, 1));
    vm.revertToState(snapshot);

    // Nor does one that failed, or one of another block.
    plan.needed = 9;
    submitRejects(plan, args, abi.encodeWithSelector(SubmissionGuard.SubmissionGuard__InvalidNeeded.selector, 9, 1));
    args = makeProof(FIRST, FIRST + 3, prover);
    submit(makePlan(args, 1), args);
    vm.roll(block.number + 1);
    args = makeProof(FIRST, LAST, prover);
    submit(makePlan(args, 1), args);
  }

  function test_RevertWhen_TheProvenTipIsAnother() external {
    SubmitEpochRootProofArgs memory args = makeProof(FIRST, LAST, prover);
    SubmissionPlan memory plan = makePlan(args, 1);
    vm.expectCall(
      address(forwarder), abi.encodeWithSelector(IRelayProofForwarder.submitEpochRootProofGuarded.selector), 0
    );
    // A shorter proof of the same prover, a longer one of another, and one of the same range.
    address[3] memory provers = [prover, relayer, relayer];
    uint256[3] memory ends = [FIRST + 3, LAST + 1, LAST];
    for (uint256 i = 0; i < ends.length; i++) {
      uint256 snapshot = vm.snapshotState();
      rollup.submitEpochRootProof(makeProof(FIRST, ends[i], provers[i]));
      submitRejects(
        plan, args, abi.encodeWithSelector(SubmissionGuard.SubmissionGuard__WrongProven.selector, ends[i], PROVEN)
      );
      vm.revertToState(snapshot);
    }
  }

  function test_RevertWhen_TheProofAddsNothing() external {
    SubmitEpochRootProofArgs memory args = makeProof(FIRST, LAST, prover);
    rollup.submitEpochRootProof(makeProof(FIRST, LAST, relayer));
    SubmissionPlan memory plan = makePlan(args, 1);
    submitRejects(plan, args, abi.encodeWithSelector(SubmissionGuard.SubmissionGuard__NothingNew.selector, LAST, LAST));
    args.end = FIRST;
    submitRejects(plan, args, abi.encodeWithSelector(SubmissionGuard.SubmissionGuard__NothingNew.selector, FIRST, LAST));
  }

  function test_RevertWhen_TheProofIsNotTheOneOfThePlan() external {
    SubmissionPlan memory plan = makePlan(makeProof(FIRST, LAST, prover), 1);
    bytes memory reason =
      abi.encodeWithSelector(SubmissionGuard.SubmissionGuard__WrongProof.selector, plan.proofCallHash);
    submitRejects(plan, makeProof(FIRST, LAST, relayer), reason);
    submitRejects(plan, makeProof(FIRST, LAST - 1, prover), reason);
    SubmitEpochRootProofArgs memory args = makeProof(FIRST, LAST, prover);
    args.proof[100] = 0x01;
    submitRejects(plan, args, reason);
    args = makeProof(FIRST, LAST, prover);
    args.args.endArchive = "another";
    submitRejects(plan, args, reason);
  }

  function test_FailsWithTheErrorsOfTheForwarderAndTheRollup() external {
    SubmitEpochRootProofArgs memory args = makeProof(FIRST, LAST, prover);
    vm.mockCall(verifier, abi.encodeWithSelector(IVerifier.verify.selector), abi.encode(false));
    submitRejects(makePlan(args, 1), args, abi.encodeWithSelector(Errors.Rollup__InvalidProof.selector));
    vm.mockCallRevert(verifier, abi.encodeWithSelector(IVerifier.verify.selector), "");
    submitRejects(makePlan(args, 1), args, "");
    vm.clearMockedCalls();
    args.start = LAST + 1;
    submitRejects(
      makePlan(args, 1),
      args,
      abi.encodeWithSelector(RelayProofForwarder.RelayProofForwarder__InvalidRange.selector, LAST + 1, LAST)
    );
  }

  /// @dev The published rollup never answers like this, so these are the answers of a mock
  function test_RevertWhen_TheProofDoesNotEarnWhatItShould() external {
    SubmitEpochRootProofArgs memory args = makeProof(FIRST, LAST, prover);
    SubmissionPlan memory plan = makePlan(args, 1);
    vm.mockCall(address(rollup), abi.encodeCall(IAztecRollup.getFirstProvenBy, (FIRST)), abi.encode(relayer));
    submitRejects(plan, args, abi.encodeWithSelector(SubmissionGuard.SubmissionGuard__NotFirstProver.selector, relayer));
    vm.clearMockedCalls();

    vm.mockCall(
      address(forwarder), abi.encodeWithSelector(IRelayProofForwarder.submitEpochRootProofGuarded.selector), ""
    );
    submitRejects(
      plan, args, abi.encodeWithSelector(SubmissionGuard.SubmissionGuard__WrongProven.selector, PROVEN, LAST)
    );
  }

  function test_RevertWhen_TheVaultDidNotRecordTheProof() external {
    SubmitEpochRootProofArgs memory args = makeProof(FIRST, LAST, prover);
    SubmissionPlan memory plan = makePlan(args, 1);
    bytes memory reason = abi.encodeWithSelector(SubmissionGuard.SubmissionGuard__NotObserved.selector);
    // Each of them on its own, in the time and in the number.
    for (uint256 i = 0; i < 2; i++) {
      uint256 checkpoint = i == 0 ? FIRST : LAST;
      bytes memory data = abi.encodeCall(IRelayVault.getProofObservation, (1, checkpoint - FIRST));
      vm.mockCall(address(vault), data, abi.encode(checkpoint, block.timestamp - 1));
      submitRejects(plan, args, reason);
      vm.mockCall(address(vault), data, abi.encode(checkpoint - 1, block.timestamp));
      submitRejects(plan, args, reason);
      vm.clearMockedCalls();
    }

    vm.mockCallRevert(address(vault), abi.encodeWithSignature("recordProvenCheckpoint(uint8)"), "no");
    submitRejects(plan, args, reason);
    // Only the executions count then.
    plan.tipDeadline = 0;
    submit(plan, args);
    this.execute(0, payee);
    check(plan);
  }

  function test_RevertWhen_AContractDoesNotAnswer() external {
    SubmitEpochRootProofArgs memory args = makeProof(FIRST, LAST, prover);
    SubmissionPlan memory plan = makePlan(args, 1);
    (address[] memory accounts, bytes4[] memory selectors) = readsOfTheProof();
    for (uint256 i = 0; i < accounts.length; i++) {
      vm.mockCallRevert(accounts[i], abi.encodeWithSelector(selectors[i]), "no");
      submitRejects(plan, args, "no");
      vm.clearMockedCalls();
    }

    submit(plan, args);
    this.execute(0, payee);
    vm.mockCallRevert(address(rollup), abi.encodeCall(IAztecRollup.getEthPerFeeAsset, ()), "no");
    checkRejects(plan, "no");
    vm.clearMockedCalls();
    vm.mockCallRevert(address(executor), abi.encodeWithSelector(IRelayExecutor.getReceipt.selector), "no");
    checkRejects(plan, "no");
  }

  function test_RevertWhen_TheLastCheckIsForAnotherPlan() external {
    SubmitEpochRootProofArgs memory args = makeProof(FIRST, LAST, prover);
    SubmissionPlan memory plan = makePlan(args, 2);
    bytes memory reason = abi.encodeWithSelector(SubmissionGuard.SubmissionGuard__NoProof.selector);
    checkRejects(plan, reason);
    submit(plan, args);
    this.execute(0, payee);
    this.execute(1, payee);

    SubmissionPlan memory other = makePlan(args, 2);
    other.provenBefore = PROVEN;
    other.needed = 1;
    checkRejects(other, reason);
    other.needed = plan.needed;
    other.exits[0].weight = 2;
    checkRejects(other, reason);
    other.exits[0].weight = 1;
    other.payee = relayer;
    checkRejects(other, reason);
    other.payee = payee;
    check(other);
  }

  /// @dev The proof of another prover makes the executions possible too, but not the last check
  function test_RevertWhen_ThereIsNoProofOfThePlan() external {
    SubmitEpochRootProofArgs memory args = makeProof(FIRST, LAST, prover);
    SubmissionPlan memory plan = makePlan(args, 1);
    forwarder.submitEpochRootProof(args);
    this.execute(0, payee);
    checkRejects(plan, abi.encodeWithSelector(SubmissionGuard.SubmissionGuard__NoProof.selector));
  }

  function test_TakesNoFunds() external {
    vm.deal(address(this), 1 ether);
    (bool success,) = address(guard).call{value: 1}("");
    assertFalse(success);
  }

  /// @dev External, so that its errors can be expected
  function execute(uint256 _index, address _payee) external {
    vm.prank(relayer);
    executor.execute(calls[_index], _payee);
  }

  /// @dev Builds the requests, and puts their messages in the root of all the checkpoints that follow
  function buildExits() private {
    bytes32 domain = RelayRequestLib.computeDomain(block.chainid, ROLLUP_VERSION, LEDGER, address(vault));
    for (uint256 i = 0; i <= EXITS; i++) {
      calls.push(buildExit(bytes32(i + 1), i < EXITS ? REQUIRE_PROVEN_FLAG : 0));
      ids.push(requestId(domain, calls[i].request));
    }
    for (uint256 i = 1; i < EXITS; i++) {
      for (uint256 j = i; j > 0 && ids[j] < ids[j - 1]; j--) {
        (ids[j], ids[j - 1]) = (ids[j - 1], ids[j]);
        RelayCall memory moved = calls[j];
        calls[j] = calls[j - 1];
        calls[j - 1] = moved;
      }
    }

    for (uint256 i = 0; i < EXITS; i++) {
      bytes32[] memory leaves = new bytes32[](32);
      for (uint256 j = 0; j < EXITS; j++) {
        leaves[j] = Hash.sha256ToField(
          DataStructures.L2ToL1Msg({
            sender: DataStructures.L2Actor({actor: LEDGER, version: ROLLUP_VERSION}),
            recipient: DataStructures.L1Actor({actor: address(vault), chainId: block.chainid}),
            content: ids[j]
          })
        );
      }
      OutboxWitness memory witness =
        OutboxWitness({epoch: 1, numCheckpointsInEpoch: LAST - FIRST + 1, leafIndex: i, path: new bytes32[](5)});
      messageRoot = computeTree(leaves, i, witness.path);
      calls[i].requestWitness = packWitness(witness);
    }
  }

  function buildExit(bytes32 _salt, uint8 _flags) private view returns (RelayCall memory relayCall) {
    RelayTerms memory terms = defaultTerms();
    terms.deadline = uint40(block.timestamp + 6 days);
    terms.maxTotalGasLimit = TARGET_GAS + executor.getMaxOverheadGas(terms.maxArgsLen, 32, _flags, 0);
    relayCall.request.app = APP;
    relayCall.request.salt = _salt;
    relayCall.descriptor = packDescriptor(1, address(target), 0x11223344, _flags, 0);
    relayCall.messageDigest = Hash.sha256ToField("");
    relayCall.handlerDataHash = Hash.sha256ToField("");
    relayCall.fixedArgs = abi.encode(7);
    setTerms(relayCall, terms);
    seal(relayCall);
  }

  /// @dev A plan for this block that is right, and needs all of its executions
  function makePlan(SubmitEpochRootProofArgs memory _args, uint256 _count)
    private
    view
    returns (SubmissionPlan memory plan)
  {
    uint256 proven = rollup.getProvenCheckpointNumber();
    uint256 added = _args.end > proven ? _args.end - proven : 0;
    plan.targetBlock = block.number;
    plan.parentHash = blockhash(block.number - 1);
    plan.publisher = publisher;
    plan.payee = payee;
    plan.proofCallHash = keccak256(abi.encodeCall(IRelayProofForwarder.submitEpochRootProofGuarded, (_args, added)));
    plan.provenBefore = proven;
    plan.tipDeadline = uint40(block.timestamp);
    plan.minEthPerFeeAsset = PRICE;
    plan.needed = _count;
    plan.exits = new GuardedExit[](_count);
    for (uint256 i = 0; i < _count; i++) {
      plan.exits[i] = GuardedExit({requestId: ids[i], minGasPayment: 1, weight: 1});
    }
  }

  function submit(SubmissionPlan memory _plan, SubmitEpochRootProofArgs memory _args) private {
    vm.prank(publisher);
    guard.submitProof(_plan, _args);
  }

  function submitRejects(SubmissionPlan memory _plan, SubmitEpochRootProofArgs memory _args, bytes memory _reason)
    private
  {
    vm.prank(publisher);
    (bool success, bytes memory reason) =
      address(guard).call(abi.encodeCall(ISubmissionGuard.submitProof, (_plan, _args)));
    assertFalse(success);
    assertEq(reason, _reason);
  }

  function check(SubmissionPlan memory _plan) private {
    vm.prank(publisher);
    guard.assertTips(_plan);
  }

  function checkRejects(SubmissionPlan memory _plan, bytes memory _reason) private {
    vm.prank(publisher);
    (bool success, bytes memory reason) = address(guard).call(abi.encodeCall(ISubmissionGuard.assertTips, (_plan)));
    assertFalse(success);
    assertEq(reason, _reason);
  }

  /// @dev All that `submitProof` reads from other contracts
  function readsOfTheProof() private view returns (address[] memory accounts, bytes4[] memory selectors) {
    accounts = new address[](6);
    selectors = new bytes4[](6);
    (accounts[0], selectors[0]) = (address(rollup), IAztecRollup.getEthPerFeeAsset.selector);
    (accounts[1], selectors[1]) = (address(rollup), IAztecRollup.getProvenCheckpointNumber.selector);
    (accounts[2], selectors[2]) = (address(rollup), IAztecRollup.getFirstProvenBy.selector);
    (accounts[3], selectors[3]) = (address(rollup), IAztecRollup.getEpochForCheckpoint.selector);
    (accounts[4], selectors[4]) = (address(vault), IRelayVault.getProofObservation.selector);
    (accounts[5], selectors[5]) = (address(executor), IRelayExecutor.getReceipt.selector);
  }
}
