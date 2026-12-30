// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IArchiveSource, OxidePortalMock} from "@aztec-node/mock/OxidePortalMock.sol";
import {OxideTeeRegistryMock} from "@aztec-node/mock/OxideTeeRegistryMock.sol";
import {RelayTargetMock} from "@aztec-node/mock/RelayTargetMock.sol";
import {OxideWithdrawalAdapter} from "@aztec-node/relay/OxideWithdrawalAdapter.sol";
import {IOxidePortal} from "@aztec-node/relay/interfaces/IOxidePortal.sol";
import {IOxideWithdrawalAdapter, WithdrawalInitiation} from "@aztec-node/relay/interfaces/IOxideWithdrawalAdapter.sol";
import {IRelayExecutor, RelayCall} from "@aztec-node/relay/interfaces/IRelayExecutor.sol";
import {OutboxWitness, RelayInputs} from "@aztec-node/relay/RelayTypes.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {Vm} from "forge-std/Vm.sol";
import {console} from "forge-std/console.sol";
import {ExecutorFixture} from "./ExecutorFixture.sol";
import {RelayFixtures} from "./RelayFixtures.sol";

/// @dev A cheatcode that this version of forge-std does not declare
interface ICool {
  function cool(address _target) external;
}

/// @dev What the shared fixtures say about a withdrawal
struct WithdrawalCase {
  string name;
  WithdrawalInitiation initiation;
  OutboxWitness witness;
  bytes32 outboxRoot;
  bytes32 archiveRoot;
  uint256 checkpointNumber;
  bytes resolvedArgs;
  bytes adapterCalldata;
  bytes portalCalldata;
}

contract OxideWithdrawalAdapterTest is ExecutorFixture, RelayFixtures {
  uint256 private constant PROVEN_CHECKPOINT = 10;
  /// @dev Length of the encoding of no witnesses and no resolved arguments, which the executor replaces
  uint256 private constant EMPTY_INPUTS_LENGTH = 128;

  OxideWithdrawalAdapter private adapter;
  WithdrawalCase[] private cases;
  address private portal;

  function setUp() external {
    deployExecutor();
    adapter = new OxideWithdrawalAdapter();

    string memory json = readFixture("oxide_withdrawals");
    assertEq(vm.parseJsonUint(json, ".deployment.l1ChainId"), block.chainid);
    assertEq(vm.parseJsonUint(json, ".deployment.rollupVersion"), ROLLUP_VERSION);
    portal = vm.parseJsonAddress(json, ".deployment.portal");
    OxideTeeRegistryMock registry = OxideTeeRegistryMock(vm.parseJsonAddress(json, ".deployment.teeRegistry"));
    deployCodeTo("OxideTeeRegistryMock.sol:OxideTeeRegistryMock", address(registry));
    registry.register(
      OxideTeeRegistryMock.TEEKeys({
        pubKeyX: vm.parseJsonBytes32(json, ".deployment.teePublicKey.x"),
        pubKeyY: vm.parseJsonBytes32(json, ".deployment.teePublicKey.y"),
        encPubKeyX: 0,
        encPubKeyY: 0
      }),
      OxideTeeRegistryMock.RegistrationMessage({key: bytes32(uint256(1)), index: 5})
    );
    bytes32 l2Token = vm.parseJsonBytes32(json, ".deployment.l2Token");
    deployCodeTo(
      "OxidePortalMock.sol:OxidePortalMock", abi.encode(rollup, ROLLUP_VERSION, outbox, l2Token, registry), portal
    );

    vm.mockCall(
      address(rollup), abi.encodeCall(IArchiveSource.getProvenCheckpointNumber, ()), abi.encode(PROVEN_CHECKPOINT)
    );
    uint256 count = countItems(json, ".withdrawals");
    for (uint256 i = 0; i < count; i++) {
      cases.push(parseCase(json, at(".withdrawals", i)));
    }
  }

  function test_MakesTheCallThatOxideMakes() external {
    deployCodeTo("RelayTargetMock.sol:RelayTargetMock", portal);
    for (uint256 i = 0; i < cases.length; i++) {
      WithdrawalCase memory withdrawal = cases[i];
      RelayInputs memory inputs = toInputs(withdrawal);
      assertEq(
        abi.encodeCall(IOxideWithdrawalAdapter.withdraw, (withdrawal.initiation, inputs)),
        withdrawal.adapterCalldata,
        withdrawal.name
      );
      vm.recordLogs();
      adapter.withdraw(withdrawal.initiation, inputs);
      (address sender,, bytes memory data) = abi.decode(vm.getRecordedLogs()[0].data, (address, uint256, bytes));
      assertEq(sender, address(adapter));
      assertEq(data, withdrawal.portalCalldata, withdrawal.name);
    }
  }

  function test_FinalizesAWithdrawalForAnyone() external {
    for (uint256 i = 0; i < cases.length; i++) {
      uint256 snapshot = vm.snapshotState();
      prove(cases[i]);
      expectWithdrawn(cases[i]);
      vm.prank(makeAddr("anyone"));
      adapter.withdraw(cases[i].initiation, toInputs(cases[i]));
      vm.revertToState(snapshot);
    }
  }

  function test_FinalizesAWithdrawalForARelayRequest() external {
    for (uint256 i = 0; i < cases.length; i++) {
      uint256 snapshot = vm.snapshotState();
      prove(cases[i]);
      RelayCall memory relayCall = buildRequest(cases[i]);
      expectWithdrawn(cases[i]);
      executor.execute(relayCall, payee);
      assertReceipt(relayCall, payee);
      vm.revertToState(snapshot);
    }
  }

  /// @dev Run it with -vv. The cost of a real portal comes on top: it also pays and calls the executor of Oxide.
  function test_TakesLittleGasForItself() external {
    deployCodeTo("RelayTargetMock.sol:RelayTargetMock", portal);
    for (uint256 i = 0; i < cases.length; i++) {
      uint256 direct = measureColdCall(portal, cases[i].portalCalldata);
      uint256 adapted = measureColdCall(address(adapter), cases[i].adapterCalldata);
      console.log("%s: %d of gas for the adapter", cases[i].name, adapted - direct);
      assertLt(adapted - direct, 25_000, cases[i].name);
    }
  }

  function test_RevertWhen_ThePortalRejectsTheWithdrawal() external {
    WithdrawalCase memory withdrawal = cases[0];
    prove(withdrawal);
    RelayCall memory first = buildRequest(withdrawal);
    RelayCall memory second = buildRequest(withdrawal);
    executor.execute(first, payee);

    bytes memory reason = abi.encodeWithSelector(OxidePortalMock.AlreadyClaimed.selector);
    vm.expectRevert(reason);
    adapter.withdraw(withdrawal.initiation, toInputs(withdrawal));
    expectError(second, abi.encodeWithSelector(IRelayExecutor.TargetCallFailed.selector, reason));
    assertNoReceipt(second);
  }

  function test_RevertWhen_AnotherWithdrawalHasTheSignature() external {
    WithdrawalCase memory withdrawal = cases[0];
    prove(withdrawal);
    withdrawal.initiation.amount++;
    vm.expectPartialRevert(OxidePortalMock.UnregisteredTEE.selector);
    adapter.withdraw(withdrawal.initiation, toInputs(withdrawal));
  }

  function test_RevertWhen_ThePortalHasNoCode() external {
    WithdrawalCase memory withdrawal = cases[0];
    withdrawal.initiation.portal = makeAddr("nothing");
    vm.expectRevert();
    adapter.withdraw(withdrawal.initiation, toInputs(withdrawal));
  }

  function test_RevertWhen_ThereIsNotOneWitness() external {
    WithdrawalCase memory withdrawal = cases[0];
    for (uint256 count = 0; count < 4; count++) {
      if (count == 1) continue;
      RelayInputs memory inputs = toInputs(withdrawal);
      inputs.witnesses = new OutboxWitness[](count);
      for (uint256 i = 0; i < count; i++) {
        inputs.witnesses[i] = withdrawal.witness;
      }
      vm.expectRevert(
        abi.encodeWithSelector(OxideWithdrawalAdapter.OxideWithdrawalAdapter__ExpectedOneWitness.selector, count)
      );
      adapter.withdraw(withdrawal.initiation, inputs);
    }
  }

  function testFuzz_RevertWhen_TheResolvedArgsHaveAnotherLength(bytes calldata _resolvedArgs) external {
    vm.assume(_resolvedArgs.length != 128);
    checkResolvedArgsLength(_resolvedArgs);
  }

  function test_RevertWhen_TheResolvedArgsHaveAnotherLength() external {
    checkResolvedArgsLength("");
    checkResolvedArgsLength(slice(cases[0].resolvedArgs, 0, 127));
    checkResolvedArgsLength(slice(cases[0].resolvedArgs, 0, 96));
    checkResolvedArgsLength(bytes.concat(cases[0].resolvedArgs, hex"00"));
  }

  function test_RevertWhen_ItGetsETH() external {
    vm.deal(address(this), 1 ether);
    (bool success,) = address(adapter).call{value: 1}(cases[0].adapterCalldata);
    assertFalse(success);
    (success,) = address(adapter).call{value: 1}("");
    assertFalse(success);
  }

  /// @dev Compares each value that the portal gets with the one that the adapter got
  function testFuzz_PassesEveryValue(
    WithdrawalInitiation memory _initiation,
    OutboxWitness memory _witness,
    uint256 _checkpointNumber,
    bytes32 _withdrawalId,
    bytes32 _r,
    uint256 _s,
    bool _isOdd
  ) external {
    vm.assume(_witness.path.length <= 32);
    _s &= (1 << 255) - 1;
    _initiation.portal = portal;
    deployCodeTo("RelayTargetMock.sol:RelayTargetMock", portal);
    RelayInputs memory inputs = RelayInputs({
      witnesses: new OutboxWitness[](1),
      relayerResolvedArgs: abi.encode(_checkpointNumber, _withdrawalId, _r, _isOdd ? _s | 1 << 255 : _s)
    });
    inputs.witnesses[0] = _witness;

    vm.recordLogs();
    adapter.withdraw(_initiation, inputs);
    Vm.Log[] memory logs = vm.getRecordedLogs();
    assertEq(logs.length, 1);
    (,, bytes memory data) = abi.decode(logs[0].data, (address, uint256, bytes));

    IOxidePortal.WithdrawArgs memory expected;
    expected.content = IOxidePortal.WithdrawContent({
      executor: _initiation.executor,
      userPayloadHash: Hash.sha256ToField(_initiation.userPayload),
      amount: _initiation.amount,
      proverTip: _initiation.proverTip,
      randomness: uint256(_initiation.randomness)
    });
    expected.userPayload = _initiation.userPayload;
    expected.relayerPayload = _initiation.relayerPayload;
    expected.epochNumber = _witness.epoch;
    expected.numCheckpointsInEpoch = _witness.numCheckpointsInEpoch;
    expected.leafIndex = _witness.leafIndex;
    expected.path = _witness.path;
    expected.checkpointNumber = _checkpointNumber;
    expected.withdrawalId = _withdrawalId;
    expected.teeSignature = abi.encodePacked(_r, _s, _isOdd ? bytes1(0x1c) : bytes1(0x1b));
    assertEq(data, abi.encodeCall(IOxidePortal.withdraw, (expected)));
  }

  function checkResolvedArgsLength(bytes memory _resolvedArgs) private {
    RelayInputs memory inputs = toInputs(cases[0]);
    inputs.relayerResolvedArgs = _resolvedArgs;
    vm.expectRevert(
      abi.encodeWithSelector(
        OxideWithdrawalAdapter.OxideWithdrawalAdapter__InvalidResolvedArgsLength.selector, _resolvedArgs.length
      )
    );
    adapter.withdraw(cases[0].initiation, inputs);
  }

  function measureColdCall(address _target, bytes memory _data) private returns (uint256 gasUsed) {
    ICool(address(vm)).cool(portal);
    ICool(address(vm)).cool(address(adapter));
    gasUsed = gasleft();
    (bool success,) = _target.call(_data);
    gasUsed -= gasleft();
    assertTrue(success);
  }

  /// @dev Puts on L1 what the portal needs for a withdrawal
  function prove(WithdrawalCase memory _withdrawal) private {
    insertRoot(_withdrawal.witness.epoch, _withdrawal.witness.numCheckpointsInEpoch, _withdrawal.outboxRoot);
    vm.mockCall(
      address(rollup),
      abi.encodeCall(IArchiveSource.archiveAt, (_withdrawal.checkpointNumber)),
      abi.encode(_withdrawal.archiveRoot)
    );
  }

  function expectWithdrawn(WithdrawalCase memory _withdrawal) private {
    bytes memory args = slice(_withdrawal.portalCalldata, 4, _withdrawal.portalCalldata.length);
    vm.expectEmit(portal);
    emit OxidePortalMock.Withdrawn(address(adapter), abi.decode(args, (IOxidePortal.WithdrawArgs)));
  }

  function buildRequest(WithdrawalCase memory _withdrawal) private returns (RelayCall memory relayCall) {
    RelayInputs memory noInputs;
    bytes memory empty = abi.encodeCall(IOxideWithdrawalAdapter.withdraw, (_withdrawal.initiation, noInputs));
    bytes memory fixedArgs = slice(empty, 4, empty.length - EMPTY_INPUTS_LENGTH);
    relayCall = buildCall(address(adapter), IOxideWithdrawalAdapter.withdraw.selector, 0x03, 1, fixedArgs);
    relayCall.packedWitnesses = packWitness(_withdrawal.witness);
    relayCall.relayerResolvedArgs = _withdrawal.resolvedArgs;
  }

  function parseCase(string memory _json, string memory _key) private pure returns (WithdrawalCase memory) {
    string memory finalization = string.concat(_key, ".finalization");
    string memory expected = string.concat(_key, ".expected");
    return WithdrawalCase({
      name: vm.parseJsonString(_json, string.concat(_key, ".name")),
      initiation: parseInitiation(_json, string.concat(_key, ".initiation")),
      witness: OutboxWitness({
        epoch: vm.parseJsonUint(_json, string.concat(_key, ".witness.epoch")),
        numCheckpointsInEpoch: vm.parseJsonUint(_json, string.concat(_key, ".witness.numCheckpointsInEpoch")),
        leafIndex: vm.parseJsonUint(_json, string.concat(_key, ".witness.leafIndex")),
        path: vm.parseJsonBytes32Array(_json, string.concat(_key, ".witness.path"))
      }),
      outboxRoot: vm.parseJsonBytes32(_json, string.concat(_key, ".outboxRoot")),
      archiveRoot: vm.parseJsonBytes32(_json, string.concat(finalization, ".archiveRoot")),
      checkpointNumber: vm.parseJsonUint(_json, string.concat(finalization, ".checkpointNumber")),
      resolvedArgs: vm.parseJsonBytes(_json, string.concat(expected, ".resolvedArgs")),
      adapterCalldata: vm.parseJsonBytes(_json, string.concat(expected, ".adapterCalldata")),
      portalCalldata: vm.parseJsonBytes(_json, string.concat(expected, ".portalCalldata"))
    });
  }

  function parseInitiation(string memory _json, string memory _key) private pure returns (WithdrawalInitiation memory) {
    // forge-lint: disable-next-item(unsafe-typecast)
    return WithdrawalInitiation({
      portal: vm.parseJsonAddress(_json, string.concat(_key, ".portal")),
      executor: vm.parseJsonAddress(_json, string.concat(_key, ".executor")),
      amount: uint128(vm.parseJsonUint(_json, string.concat(_key, ".amount"))),
      proverTip: uint128(vm.parseJsonUint(_json, string.concat(_key, ".proverTip"))),
      randomness: vm.parseJsonBytes32(_json, string.concat(_key, ".randomness")),
      signatureR: vm.parseJsonBytes32(_json, string.concat(_key, ".signatureR")),
      signatureS: vm.parseJsonBytes32(_json, string.concat(_key, ".signatureS")),
      userPayload: vm.parseJsonBytes(_json, string.concat(_key, ".userPayload")),
      relayerPayload: vm.parseJsonBytes(_json, string.concat(_key, ".relayerPayload"))
    });
  }

  function toInputs(WithdrawalCase memory _withdrawal) private pure returns (RelayInputs memory inputs) {
    inputs.witnesses = new OutboxWitness[](1);
    inputs.witnesses[0] = _withdrawal.witness;
    inputs.relayerResolvedArgs = _withdrawal.resolvedArgs;
  }
}
