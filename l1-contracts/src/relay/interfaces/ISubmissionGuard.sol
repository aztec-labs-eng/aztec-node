// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {SubmitEpochRootProofArgs} from "@aztec/core/interfaces/IRollup.sol";

/**
 * @notice An execution that a prover signed together with a proof
 * @param requestId - The ID of its request
 * @param minGasPayment - The least AZTEC that its receipt has to pay for the gas
 * @param weight - What it adds to the income of the plan, in wei. Zero if the proof does not depend on it.
 */
struct GuardedExit {
  bytes32 requestId;
  uint96 minGasPayment;
  uint128 weight;
}

/**
 * @notice A proof that is only worth its gas together with some executions in the same block
 * @param targetBlock - The only block in which the plan is valid
 * @param parentHash - The hash of the block before it
 * @param publisher - The account that sends the transactions of the plan
 * @param payee - The account that the receipts of the executions have to pay
 * @param proofCallHash - The hash of the call to `submitEpochRootProofGuarded` of the forwarder, with all the new
 * checkpoints as its minimum
 * @param provenBefore - The proven tip of the rollup before the proof
 * @param tipDeadline - The earliest deadline of the latency tips that the plan counts on, or zero if there are none
 * @param minEthPerFeeAsset - The price of AZTEC with which the plan was made, as the rollup gives it
 * @param needed - What the weights of the executions that count have to add up to, in wei
 * @param exits - All the executions of the plan, in ascending order of their request IDs
 */
struct SubmissionPlan {
  uint256 targetBlock;
  bytes32 parentHash;
  address publisher;
  address payee;
  bytes32 proofCallHash;
  uint256 provenBefore;
  uint40 tipDeadline;
  uint256 minEthPerFeeAsset;
  uint256 needed;
  GuardedExit[] exits;
}

/**
 * @title ISubmissionGuard
 * @author Aztec Labs
 * @notice Makes a proof and the executions that pay for it depend on each other, in one ordered bundle
 * @dev The bundle has `submitProof`, then the executions from other accounts, and `assertTips` last. **L1 does not undo
 * the proof if `assertTips` fails or is missing.** Only a builder that includes a bundle as a whole or not at all, and
 * drops it if either of these two transactions fails, protects the publisher from that. So never send any of them to a
 * public mempool.
 */
interface ISubmissionGuard {
  /**
   * @notice Submits the proof of a plan through the forwarder, and remembers the plan for `assertTips`
   * @dev Fails, before it verifies the proof, if anything is not as the plan says. After the proof it checks that the
   * prover was the first one for all the new checkpoints and, if the plan counts on latency tips, that the vault
   * recorded all of them now. Each publisher can only have one plan in each block.
   * @param _plan - The plan
   * @param _args - The arguments for the rollup
   */
  function submitProof(SubmissionPlan calldata _plan, SubmitEpochRootProofArgs calldata _args) external;

  /**
   * @notice Fails unless the proof of a plan is in this block, and enough of its executions pay the payee
   * @dev An execution without a receipt, or whose receipt pays another account, adds nothing. One that pays the payee
   * less than its minimum makes it fail, whatever the others add up to.
   * @param _plan - The same plan as in `submitProof`
   */
  function assertTips(SubmissionPlan calldata _plan) external view;

  // solhint-disable func-name-mixedcase
  /// @notice The forwarder that submits the proofs and records them in the vault
  function FORWARDER() external view returns (address);
  /// @notice The rollup of the forwarder
  function ROLLUP() external view returns (address);
  /// @notice The vault of the forwarder
  function VAULT() external view returns (address);
  /// @notice The executor with authority ID zero of the vault, which has the receipts
  function EXECUTOR() external view returns (address);
  // solhint-enable func-name-mixedcase
}
