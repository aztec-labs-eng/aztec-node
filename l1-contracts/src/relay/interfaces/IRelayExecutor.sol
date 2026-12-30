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
 * @notice Executes the L1 calls of relay requests, and supplies the vault with receipts
 */
interface IRelayExecutor {
  /**
   * @notice Emitted once per executed request
   * @param requestId - The ID of the request
   * @param app - The L2 contract that pays for the request. The executor only verifies it if the request asks for that,
   * and the event does not tell, so anyone can make up a request of any app. The vault always checks that the app
   * authorized the payment.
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
   * @notice Executes the call of a proven request and settles it with the vault in one call, without storing a receipt
   * @dev Only accepts requests that committed to `REQUIRE_PROVEN_FLAG`, with a valid unconsumed payment witness.
   * Reverts atomically if execution or vault settlement fails. Leaves no persistent receipt, so `getReceipt` returns
   * zeros after it returns. The calldata has to be the canonical ABI encoding of the arguments, with nothing after
   * them. Replay protection relies on one payment message per request and stable Outbox leaf IDs across roots.
   * Reimbursement uses the same overhead allowance as `execute`. The caller pays for settlement.
   * @param _relayCall - The request and its inputs
   * @param _payee - The account that the vault has to pay
   */
  function executeAndSettle(RelayCall calldata _relayCall, address _payee) external;

  /**
   * @notice Returns the receipt of a request
   * @dev An empty receipt does not imply that the request was never executed. During the target call there is no
   * receipt yet. After `executeAndSettle` returns, only the Outbox records consumption. Use `CallExecuted` and
   * the vault's `RequestSettled` event for the payment details.
   * @param _requestId - The ID of the request
   * @return payee - The account to pay, or zero if the request has no stored receipt
   * @return gasPayment - The gas reimbursement
   */
  function getReceipt(bytes32 _requestId) external view returns (address payee, uint96 gasPayment);
}
