// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {RelayRequest} from "@aztec-node/relay/RelayTypes.sol";

/**
 * @notice A request to execute, with the parts of its payload and the inputs that the relayer adds
 * @param request - The payment core of the request
 * @param descriptor - Payload type, target, selector, flags and message count, packed after two zero bytes
 * @param messageDigest - The hash of the ordered message hashes of the payload
 * @param handlerDataHash - The hash of the data for the off-chain handler
 * @param fixedArgs - The arguments of the target call that the request commits to
 * @param packedWitnesses - The packed Outbox witnesses of the messages, in order
 * @param relayerResolvedArgs - The arguments of the target call that the relayer resolved
 * @param requestWitness - The packed Outbox witness of the request itself. Empty unless the request requires it.
 */
struct RelayCall {
  RelayRequest request;
  bytes32 descriptor;
  bytes32 messageDigest;
  bytes32 handlerDataHash;
  bytes fixedArgs;
  bytes packedWitnesses;
  bytes relayerResolvedArgs;
  bytes requestWitness;
}

/**
 * @title IRelayExecutor
 * @author Aztec Labs
 * @notice Executes the L1 calls of relay requests, and keeps a receipt of each one for the vault to pay
 */
interface IRelayExecutor {
  /**
   * @notice Executes the call of a request
   * @param _relayCall - The request and its inputs
   * @param _payee - The account that the vault has to pay
   */
  function execute(RelayCall calldata _relayCall, address _payee) external;

  /**
   * @notice Returns the receipt of a request
   * @param _requestId - The ID of the request
   * @return payee - The account to pay, or zero if the request was not executed
   * @return gasPayment - The gas reimbursement
   */
  function getReceipt(bytes32 _requestId) external view returns (address payee, uint96 gasPayment);
}
