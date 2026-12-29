// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {RelayTargetMock} from "@aztec-node/mock/RelayTargetMock.sol";
import {RelayExecutor} from "@aztec-node/relay/RelayExecutor.sol";
import {IAztecRollup} from "@aztec-node/relay/interfaces/IAztecRollup.sol";
import {IRelayExecutor, RelayCall} from "@aztec-node/relay/interfaces/IRelayExecutor.sol";
import {RelayRequestLib, RelayTerms} from "@aztec-node/relay/libraries/RelayRequestLib.sol";
import {OutboxWitness, RelayRequest} from "@aztec-node/relay/RelayTypes.sol";
import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";
import {DataStructures} from "@aztec/core/libraries/DataStructures.sol";
import {Epoch} from "@aztec/core/libraries/TimeLib.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {Vm} from "forge-std/Vm.sol";
import {RelayCallFixture} from "./RelayCallFixture.sol";
import {RollupFixture} from "./RollupFixture.sol";

/// @notice Deploys the executor on a rollup, and builds requests for it
abstract contract ExecutorFixture is RollupFixture, RelayCallFixture {
  bytes32 internal constant LEDGER = bytes32(uint256(0x1ed6e4));
  uint32 internal constant TARGET_GAS = 400_000;

  address internal vault = makeAddr("vault");
  address internal payee = makeAddr("payee");
  RelayExecutor internal executor;
  RelayTargetMock internal target = new RelayTargetMock();

  uint256 private salt;
  uint256 private provenEpoch = 1000;

  function deployExecutor() internal {
    vm.warp(1_800_000_000);
    vm.fee(1 gwei);
    vm.txGasPrice(2 gwei);
    deployRollup();
    // The fixture does not run the constructor of the rollup, which sets the version and the Outbox.
    vm.mockCall(address(rollup), abi.encodeCall(IAztecRollup.getVersion, ()), abi.encode(ROLLUP_VERSION));
    vm.mockCall(address(rollup), abi.encodeCall(IAztecRollup.getOutbox, ()), abi.encode(outbox));
    executor = new RelayExecutor(rollup, LEDGER, vault, 0);
  }

  /// @dev Builds a request that gives `TARGET_GAS` to its target. Each one has another salt.
  function buildCall(address _target, bytes4 _selector, uint8 _flags, uint8 _messageCount, bytes memory _fixedArgs)
    internal
    returns (RelayCall memory relayCall)
  {
    RelayTerms memory terms = defaultTerms();
    // The shortest arguments may not fit if there are many messages.
    if (_messageCount > 3) terms.maxArgsLen = 16_384;
    terms.maxTotalGasLimit =
      TARGET_GAS + executor.getMaxOverheadGas(terms.maxArgsLen, uint32(_fixedArgs.length), _flags, _messageCount);

    relayCall.request.app = APP;
    relayCall.request.salt = bytes32(++salt);
    relayCall.descriptor = packDescriptor(1, _target, _selector, _flags, _messageCount);
    relayCall.messageDigest = Hash.sha256ToField("messages");
    relayCall.handlerDataHash = Hash.sha256ToField("");
    relayCall.fixedArgs = _fixedArgs;
    setTerms(relayCall, terms);
    seal(relayCall);
  }

  /// @dev A request that calls the target with one word
  function buildSimpleCall(address _target) internal returns (RelayCall memory) {
    return buildCall(_target, 0x11223344, 0, 0, abi.encode(7));
  }

  /// @dev Puts the message of the request in the Outbox, in an epoch of its own, and its witness in the call
  function proveRequest(RelayCall memory _relayCall, uint256 _pathLength)
    internal
    returns (OutboxWitness memory witness)
  {
    witness = proveMessage(requestMessageHash(_relayCall), _pathLength);
    _relayCall.requestWitness = packWitness(witness);
  }

  /// @dev Puts a message in the Outbox, in an epoch of its own
  function proveMessage(bytes32 _messageHash, uint256 _pathLength) internal returns (OutboxWitness memory witness) {
    witness = makeWitness(_pathLength);
    witness.epoch = ++provenEpoch;
    insertRoot(witness.epoch, witness.numCheckpointsInEpoch, computeRoot(_messageHash, witness));
  }

  function insertRoot(uint256 _epoch, uint256 _numCheckpointsInEpoch, bytes32 _root) internal {
    vm.prank(address(rollup));
    IOutbox(address(outbox)).insert(Epoch.wrap(_epoch), _numCheckpointsInEpoch, _root);
  }

  function requestMessage(RelayCall memory _relayCall) internal view returns (DataStructures.L2ToL1Msg memory) {
    return ledgerMessage(requestId(_relayCall));
  }

  /// @dev The message by which the ledger sends an ID to the vault
  function ledgerMessage(bytes32 _id) internal view returns (DataStructures.L2ToL1Msg memory) {
    return DataStructures.L2ToL1Msg({
      sender: DataStructures.L2Actor({actor: LEDGER, version: ROLLUP_VERSION}),
      recipient: DataStructures.L1Actor({actor: vault, chainId: block.chainid}),
      content: _id
    });
  }

  function requestMessageHash(RelayCall memory _relayCall) internal view returns (bytes32) {
    return Hash.sha256ToField(requestMessage(_relayCall));
  }

  /// @dev Executes a request, and returns what the mock target got
  function executeAndRecord(RelayCall memory _relayCall) internal returns (uint256 gasLeft, bytes memory data) {
    vm.recordLogs();
    executor.execute(_relayCall, payee);
    Vm.Log[] memory logs = vm.getRecordedLogs();
    assertEq(logs.length, 2, "one call and one receipt");
    assertEq(logs[0].topics[0], RelayTargetMock.Called.selector);
    address sender;
    (sender, gasLeft, data) = abi.decode(logs[0].data, (address, uint256, bytes));
    assertEq(sender, address(executor));
  }

  /// @dev Executes a request, and returns the gas that it charged
  function execute(RelayCall memory _relayCall) internal returns (uint256 reimbursableGas) {
    vm.recordLogs();
    executor.execute(_relayCall, payee);
    Vm.Log[] memory logs = vm.getRecordedLogs();
    Vm.Log memory last = logs[logs.length - 1];
    assertEq(last.topics[0], IRelayExecutor.CallExecuted.selector);
    (, reimbursableGas,) = abi.decode(last.data, (address, uint32, uint96));
  }

  function expectError(RelayCall memory _relayCall, bytes memory _error) internal {
    vm.expectRevert(_error);
    executor.execute(_relayCall, payee);
  }

  function expectPartialError(RelayCall memory _relayCall, bytes4 _selector) internal {
    vm.expectPartialRevert(_selector);
    executor.execute(_relayCall, payee);
  }

  function assertNoReceipt(RelayCall memory _relayCall) internal view {
    (address storedPayee, uint96 gasPayment) = executor.getReceipt(requestId(_relayCall));
    assertEq(storedPayee, address(0), "payee of a request without receipt");
    assertEq(gasPayment, 0, "payment of a request without receipt");
  }

  function assertReceipt(RelayCall memory _relayCall, address _payee) internal view {
    (address storedPayee,) = executor.getReceipt(requestId(_relayCall));
    assertEq(storedPayee, _payee, "payee of the receipt");
  }

  function requestId(RelayCall memory _relayCall) internal view returns (bytes32) {
    return requestId(RelayRequestLib.computeDomain(block.chainid, ROLLUP_VERSION, LEDGER, vault), _relayCall.request);
  }
}
