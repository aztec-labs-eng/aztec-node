// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
// The types and their order are the ones of IOxidePortal in https://github.com/aztec-labs-eng/oxide.
// solhint-disable gas-struct-packing
pragma solidity >=0.8.27;

/**
 * @title IOxidePortal
 * @author Aztec Labs
 * @notice The function of an Oxide portal that finalizes withdrawals
 */
interface IOxidePortal {
  /**
   * @notice The withdrawal that the L2 token sent to the portal
   * @param executor - The contract that gets the funds, and that the portal then calls
   * @param userPayloadHash - The hash of the data for that contract
   * @param amount - The amount that leaves L2, with the tip
   * @param proverTip - The part of the amount for the prover of its epoch
   * @param randomness - Makes the message unique
   */
  struct WithdrawContent {
    address executor;
    bytes32 userPayloadHash;
    uint256 amount;
    uint256 proverTip;
    uint256 randomness;
  }

  /**
   * @notice A withdrawal, with the proofs of its message and of what enclaves checked
   * @param content - The withdrawal
   * @param userPayload - The data for the contract that gets the funds
   * @param relayerPayload - More data for that contract, which the withdrawal does not commit to
   * @param epochNumber - The epoch that contains the message
   * @param numCheckpointsInEpoch - The number of checkpoints covered by the root that the path leads to
   * @param leafIndex - The index of the message at its level of the epoch tree
   * @param path - The siblings from the leaf to the root
   * @param checkpointNumber - The checkpoint whose archive root the enclave signed
   * @param withdrawalId - The ID that the portal marks as spent
   * @param teeSignature - The signature of the enclave: 65 bytes, with a recovery byte of 27 or 28
   */
  struct WithdrawArgs {
    WithdrawContent content;
    bytes userPayload;
    bytes relayerPayload;
    uint256 epochNumber;
    uint256 numCheckpointsInEpoch;
    uint256 leafIndex;
    bytes32[] path;
    uint256 checkpointNumber;
    bytes32 withdrawalId;
    bytes teeSignature;
  }

  function withdraw(WithdrawArgs calldata _args) external;
}
