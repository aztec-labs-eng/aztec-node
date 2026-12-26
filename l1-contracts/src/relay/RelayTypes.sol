// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/// @dev Flag of a request whose target takes the Outbox witnesses of the referenced messages
uint8 constant WITNESSES_FLAG = 0x01;
/// @dev Flag of a request whose target takes arguments that the relayer resolves
uint8 constant RESOLVED_ARGS_FLAG = 0x02;
/// @dev Flag of a request that the executor exposes to the target during the call
uint8 constant EXPOSE_CONTEXT_FLAG = 0x04;
/// @dev Flag of a request whose own message to the vault the executor verifies before the call
uint8 constant REQUIRE_PROVEN_FLAG = 0x08;

/// @dev Limit on the encoded arguments of any target call, in bytes and without its selector
uint256 constant MAX_TARGET_ARGS_LENGTH = 65_536;
/// @dev Most messages that a request can reference
uint256 constant MAX_RELAY_MESSAGES = 8;

/// @dev Levels of an epoch tree above the trees of its checkpoints, however many it has
uint256 constant EPOCH_TREE_HEIGHT = 5;

/// @dev Length in bytes of a packed witness without its path
uint256 constant WITNESS_HEADER_LENGTH = 14;
/// @dev Bounds of the paths that the executor accepts. The Outbox itself accepts longer ones.
uint256 constant MIN_WITNESS_PATH_LENGTH = EPOCH_TREE_HEIGHT;
uint256 constant MAX_WITNESS_PATH_LENGTH = 28;

/**
 * @notice The payment core of a relay request, as the L2 ledger publishes it
 * @param app - The L2 contract that pays for the request
 * @param salt - Chosen by the app to tell its requests apart
 * @param payloadHash - Commitment to the L1 call to execute. Zero for a request that only rewards a fast proof.
 * @param a - Packed gas and execution terms
 * @param b - Packed tips and deadlines
 */
struct RelayRequest {
  bytes32 app;
  bytes32 salt;
  bytes32 payloadHash;
  uint256 a;
  uint256 b;
}

/**
 * @notice Location of an L2 to L1 message in the Outbox
 * @param epoch - The epoch that contains the message
 * @param numCheckpointsInEpoch - The number of checkpoints covered by the root that the path leads to
 * @param leafIndex - The index of the message at its level of the epoch tree
 * @param path - The siblings from the leaf to the root
 */
struct OutboxWitness {
  uint256 epoch;
  uint256 numCheckpointsInEpoch;
  uint256 leafIndex;
  bytes32[] path;
}

/**
 * @notice What the executor appends to a call whose target takes both the witnesses and the resolved arguments
 * @param witnesses - The witnesses of the messages of the request, in order
 * @param relayerResolvedArgs - The arguments that the relayer resolved. The request does not commit to them.
 */
struct RelayInputs {
  OutboxWitness[] witnesses;
  bytes relayerResolvedArgs;
}
