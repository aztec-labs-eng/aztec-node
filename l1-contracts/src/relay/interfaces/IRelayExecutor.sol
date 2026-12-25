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
   * @notice Emitted once per executed request
   * @param requestId - The ID of the request
   * @param app - The L2 contract that pays for the request. Nobody has verified it, so anyone can make up a request of
   * any app. Only the vault checks that the app authorized the payment.
   * @param submitter - The caller of the executor
   * @param payee - The account that the vault has to pay
   * @param reimbursableGas - The gas that the execution charges
   * @param gasPayment - The gas reimbursement
   */
  event CallExecuted(
    bytes32 indexed requestId,
    bytes32 indexed app,
    address submitter,
    address indexed payee,
    uint32 reimbursableGas,
    uint96 gasPayment
  );

  /**
   * @notice Thrown when the target call reverts, to tell its errors from the ones of the executor
   * @param revertData - The first 256 bytes of what the target returned, which can be anything
   */
  error TargetCallFailed(bytes revertData);

  /**
   * @notice Executes the call of a request, and stores a receipt with the payment for its gas
   * @dev Reverts, with no receipt, if the request was already executed or if its call fails. The calldata has to be the
   * canonical ABI encoding of the arguments, with nothing after them.
   * @param _relayCall - The request and its inputs
   * @param _payee - The account that the vault has to pay
   */
  function execute(RelayCall calldata _relayCall, address _payee) external;

  /**
   * @notice Returns the receipt of a request
   * @dev A request without one can still be executed until its deadline, that second included. It has none during its
   * own call either. So its funds can only be returned after the deadline.
   * @param _requestId - The ID of the request
   * @return payee - The account to pay, or zero if the request was not executed
   * @return gasPayment - The gas reimbursement
   */
  function getReceipt(bytes32 _requestId) external view returns (address payee, uint96 gasPayment);

  // solhint-disable func-name-mixedcase
  function ROLLUP() external view returns (address);
  function VERSION() external view returns (uint256);
  function LEDGER() external view returns (bytes32);
  function VAULT() external view returns (address);
  function AUTHORITY_ID() external view returns (uint16);
  // solhint-enable func-name-mixedcase

  /**
   * @notice Returns the most gas that the executor can spend around the target call. The target gets the rest of the
   * total gas limit of the request.
   * @param _maxArgsLen - Limit on the encoded arguments of the target call, in bytes
   * @param _fixedArgsLength - Length of the arguments that the request commits to, in bytes
   * @param _flags - Flags of the request
   * @param _messageCount - Number of messages that the request references
   */
  function getMaxOverheadGas(uint32 _maxArgsLen, uint32 _fixedArgsLength, uint8 _flags, uint8 _messageCount)
    external
    pure
    returns (uint32);
}
