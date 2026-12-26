// SPDX-License-Identifier: Apache-2.0
// The order of the fields is part of the ABI.
// solhint-disable gas-struct-packing
pragma solidity >=0.8.27;

import {RelayInputs} from "@aztec-node/relay/RelayTypes.sol";

/**
 * @notice A withdrawal as it was initiated on L2, which a relay request commits to
 * @param portal - The Oxide portal to withdraw from
 * @param executor - The contract that the portal pays and calls. It is part of Oxide, and not the executor of relay
 * requests.
 * @param amount - The amount that leaves L2, with the tip
 * @param proverTip - The part of the amount for the prover of its epoch
 * @param randomness - Makes the message unique
 * @param signatureR - First half of the signature with which an enclave authorized the withdrawal on L2
 * @param signatureS - Second half of that signature
 * @param userPayload - The data for the contract that gets the funds
 * @param relayerPayload - More data for that contract, which the message on L2 does not commit to
 */
struct WithdrawalInitiation {
  address portal;
  address executor;
  uint128 amount;
  uint128 proverTip;
  bytes32 randomness;
  bytes32 signatureR;
  bytes32 signatureS;
  bytes userPayload;
  bytes relayerPayload;
}

/**
 * @title IOxideWithdrawalAdapter
 * @author Aztec Labs
 * @notice Lets relay requests finalize withdrawals from any Oxide portal
 */
interface IOxideWithdrawalAdapter {
  /**
   * @notice Finalizes a withdrawal in its portal
   * @dev Anyone can call it, with any portal: the portal checks everything. Reverts with the error of the portal.
   * It ignores the signature of the initiation, which relayers need to get the one for the portal.
   * @param _initiation - The withdrawal
   * @param _inputs - The witness of the message to the portal, and what an enclave signed for this withdrawal: the ABI
   * encoding of the checkpoint number, the withdrawal ID, and the signature in the compact form of EIP-2098
   */
  function withdraw(WithdrawalInitiation calldata _initiation, RelayInputs calldata _inputs) external;
}
