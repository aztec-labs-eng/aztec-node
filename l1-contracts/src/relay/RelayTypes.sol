// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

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
