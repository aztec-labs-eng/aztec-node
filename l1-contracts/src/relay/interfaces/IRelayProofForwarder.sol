// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {SubmitEpochRootProofArgs} from "@aztec/core/interfaces/IRollup.sol";

/**
 * @title IRelayProofForwarder
 * @author Aztec Labs
 * @notice Submits a proof to the rollup, and tells the vault about it in the same transaction
 */
interface IRelayProofForwarder {
  /**
   * @notice Emitted if the rollup accepted a proof but the vault did not record it. Anyone can still record it.
   * @param start - The first checkpoint of the proof
   * @param end - The last checkpoint of the proof
   */
  event ProofNotRecorded(uint256 indexed start, uint256 indexed end);

  /**
   * @notice Submits a proof to the rollup, and then records it in the vault if it can
   * @dev Anyone can call it. It has the same arguments as the function of the rollup, and fails with the same errors.
   * An empty proof at the current tip needs no observation. A recording failure never undoes the proof.
   * @param _args - The arguments for the rollup. They name the prover, so it does not matter who calls.
   */
  function submitEpochRootProof(SubmitEpochRootProofArgs calldata _args) external;

  /**
   * @notice Does the same, but only if the proof moves the proven tip of the rollup by enough checkpoints
   * @dev For a proof that is only worth its gas if it proves something new. Another prover can always prove the same
   * first, and then this fails early, without verifying the proof.
   * @param _args - The arguments for the rollup
   * @param _minimumNew - How many of the checkpoints of the proof, at least one, must not be proven yet
   */
  function submitEpochRootProofGuarded(SubmitEpochRootProofArgs calldata _args, uint256 _minimumNew) external;

  // solhint-disable func-name-mixedcase
  /// @notice The rollup that verifies the proofs, which is the one of the vault
  function ROLLUP() external view returns (address);
  /// @notice The vault that records them
  function VAULT() external view returns (address);
  // solhint-enable func-name-mixedcase
}
