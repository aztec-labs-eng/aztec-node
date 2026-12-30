// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {RelayExecutor} from "@aztec-node/relay/RelayExecutor.sol";
import {RelayCall} from "@aztec-node/relay/interfaces/IRelayExecutor.sol";
import {RelayCallLib} from "@aztec-node/relay/libraries/RelayCallLib.sol";
import {MIN_WITNESS_PATH_LENGTH, OutboxWitness} from "@aztec-node/relay/RelayTypes.sol";
import {DataStructures} from "@aztec/core/libraries/DataStructures.sol";
import {Errors} from "@aztec/core/libraries/Errors.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {ExecutorFixture} from "./ExecutorFixture.sol";

/// @notice Requests that only execute once their own message to the vault is in the Outbox
contract RelayExecutorProofTest is ExecutorFixture {
  function setUp() external {
    deployExecutor();
  }

  function test_ExecutesAProvenRequest() external {
    for (uint256 pathLength = 5; pathLength <= 28; pathLength++) {
      RelayCall memory relayCall = buildProvenCall();
      proveRequest(relayCall, pathLength);
      (, bytes memory data) = executeAndRecord(relayCall);
      // The target does not get the witness.
      assertEq(data, bytes.concat(bytes4(0x11223344), abi.encode(7)));
      assertReceipt(relayCall, payee);
    }
  }

  function test_CombinesTheProofWithOtherInputs() external {
    RelayCall memory relayCall = buildCall(address(target), 0x11223344, 11, 2, abi.encode(32));
    relayCall.packedWitnesses = bytes.concat(packWitness(makeWitness(5)), packWitness(makeWitness(9)));
    relayCall.relayerResolvedArgs = "resolved";
    proveRequest(relayCall, 12);
    executor.execute(relayCall, payee);
    assertReceipt(relayCall, payee);
  }

  function test_LeavesTheMessageToTheVault() external {
    RelayCall memory relayCall = buildProvenCall();
    OutboxWitness memory witness = proveRequest(relayCall, 7);
    executor.execute(relayCall, payee);

    DataStructures.L2ToL1Msg memory message = requestMessage(relayCall);
    vm.prank(vault);
    outbox.consume(message, witness.epoch, witness.numCheckpointsInEpoch, witness.leafIndex, witness.path);
  }

  function test_RevertWhen_TheMessageWasAlreadyConsumed() external {
    RelayCall memory relayCall = buildProvenCall();
    OutboxWitness memory witness = proveRequest(relayCall, 7);
    DataStructures.L2ToL1Msg memory message = requestMessage(relayCall);
    vm.prank(vault);
    outbox.consume(message, witness.epoch, witness.numCheckpointsInEpoch, witness.leafIndex, witness.path);

    uint256 leafId = (1 << witness.path.length) + witness.leafIndex;
    expectError(
      relayCall, abi.encodeWithSelector(RelayCallLib.RelayCall__MessageAlreadyConsumed.selector, witness.epoch, leafId)
    );
    assertNoReceipt(relayCall);

    // Membership is authenticated before checking consumption.
    RelayCall memory other = buildProvenCall();
    other.requestWitness = relayCall.requestWitness;
    expectPartialError(other, Errors.MerkleLib__InvalidRoot.selector);
  }

  function test_RevertWhen_TheOutboxHasNoRoot() external {
    RelayCall memory relayCall = buildProvenCall();
    OutboxWitness memory witness = proveRequest(relayCall, 7);
    witness.numCheckpointsInEpoch++;
    checkMissingRoot(relayCall, witness);
    witness.numCheckpointsInEpoch -= 2;
    checkMissingRoot(relayCall, witness);
    witness.numCheckpointsInEpoch++;
    witness.epoch++;
    checkMissingRoot(relayCall, witness);
  }

  /// @dev The epoch has a proof of two checkpoints, and later one of three. The message is in the third.
  function test_RevertWhen_TheRootCoversTooFewCheckpoints() external {
    RelayCall memory relayCall = buildProvenCall();
    bytes32[] memory checkpoints = new bytes32[](32);
    checkpoints[0] = Hash.sha256ToField("first");
    checkpoints[1] = Hash.sha256ToField("second");
    OutboxWitness memory witness = OutboxWitness(17, 2, 2, new bytes32[](MIN_WITNESS_PATH_LENGTH));
    insertRoot(17, 2, computeTree(checkpoints, 2, witness.path));

    relayCall.requestWitness = packWitness(witness);
    expectPartialError(relayCall, Errors.MerkleLib__InvalidRoot.selector);

    checkpoints[2] = requestMessageHash(relayCall);
    bytes32 root = computeTree(checkpoints, 2, witness.path);
    relayCall.requestWitness = packWitness(witness);
    expectPartialError(relayCall, Errors.MerkleLib__InvalidRoot.selector);
    witness.numCheckpointsInEpoch = 3;
    checkMissingRoot(relayCall, witness);

    insertRoot(17, 3, root);
    relayCall.requestWitness = packWitness(witness);
    executor.execute(relayCall, payee);
    assertReceipt(relayCall, payee);
  }

  function test_RevertWhen_TheWitnessLeadsElsewhere() external {
    RelayCall memory relayCall = buildProvenCall();
    OutboxWitness memory witness = proveRequest(relayCall, 7);
    bytes memory right = relayCall.requestWitness;

    witness.leafIndex ^= 1;
    relayCall.requestWitness = packWitness(witness);
    expectPartialError(relayCall, Errors.MerkleLib__InvalidRoot.selector);
    witness.leafIndex ^= 1;
    witness.path[6] ^= bytes32(uint256(1));
    relayCall.requestWitness = packWitness(witness);
    expectPartialError(relayCall, Errors.MerkleLib__InvalidRoot.selector);

    // The witness of a request proves no other.
    RelayCall memory other = buildProvenCall();
    other.requestWitness = right;
    expectPartialError(other, Errors.MerkleLib__InvalidRoot.selector);
    assertNoReceipt(other);
    relayCall.requestWitness = right;
    executor.execute(relayCall, payee);
  }

  /// @dev Anyone can send the same content from another contract, or to another one
  function test_RevertWhen_TheMessageIsNotFromTheLedgerToTheVault() external {
    RelayCall memory relayCall = buildProvenCall();
    OutboxWitness memory witness = makeWitness(7);
    relayCall.requestWitness = packWitness(witness);
    for (uint256 i = 0; i <= 5; i++) {
      DataStructures.L2ToL1Msg memory message = requestMessage(relayCall);
      if (i == 0) message.sender.actor = APP;
      if (i == 1) message.sender.version++;
      if (i == 2) message.recipient.actor = address(executor);
      if (i == 3) message.recipient.chainId++;
      if (i == 4) message.content = relayCall.request.payloadHash;
      insertRoot(witness.epoch, witness.numCheckpointsInEpoch, computeRoot(Hash.sha256ToField(message), witness));
      if (i < 5) {
        expectPartialError(relayCall, Errors.MerkleLib__InvalidRoot.selector);
      } else {
        executor.execute(relayCall, payee);
      }
    }
  }

  function test_RevertWhen_TheRequestWitnessIsNotExactlyOne() external {
    RelayCall memory relayCall = buildProvenCall();
    proveRequest(relayCall, 7);
    bytes memory right = relayCall.requestWitness;
    OutboxWitness memory zeroCheckpoints = makeWitness(7);
    zeroCheckpoints.numCheckpointsInEpoch = 0;
    OutboxWitness memory tooManyCheckpoints = makeWitness(7);
    tooManyCheckpoints.numCheckpointsInEpoch = 33;
    OutboxWitness memory highIndex = makeWitness(7);
    highIndex.leafIndex += 128;
    bytes[9] memory wrong = [
      bytes(""),
      hex"00",
      bytes.concat(right, hex"00"),
      bytes.concat(right, right),
      new bytes(14),
      packWitness(makeWitness(4)),
      packWitness(makeWitness(29)),
      packWitness(zeroCheckpoints),
      packWitness(tooManyCheckpoints)
    ];
    for (uint256 i = 0; i < wrong.length; i++) {
      relayCall.requestWitness = wrong[i];
      expectError(relayCall, abi.encodeWithSelector(RelayCallLib.RelayCall__InvalidRequestWitness.selector));
    }
    relayCall.requestWitness = packWitness(highIndex);
    expectError(relayCall, abi.encodeWithSelector(RelayCallLib.RelayCall__InvalidRequestWitness.selector));
    assertNoReceipt(relayCall);
  }

  function test_RevertWhen_ThereIsAWitnessWithoutTheFlag() external {
    RelayCall memory relayCall = buildSimpleCall(address(target));
    proveRequest(relayCall, 7);
    expectError(relayCall, abi.encodeWithSelector(RelayExecutor.RelayExecutor__UnexpectedRequestWitness.selector));
  }

  function buildProvenCall() private returns (RelayCall memory) {
    return buildCall(address(target), 0x11223344, 8, 0, abi.encode(7));
  }

  function checkMissingRoot(RelayCall memory _relayCall, OutboxWitness memory _witness) private {
    _relayCall.requestWitness = packWitness(_witness);
    expectError(
      _relayCall,
      abi.encodeWithSelector(
        RelayCallLib.RelayCall__MissingRoot.selector, _witness.epoch, _witness.numCheckpointsInEpoch
      )
    );
  }
}
