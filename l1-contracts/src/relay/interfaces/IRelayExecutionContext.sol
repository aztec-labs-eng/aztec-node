// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {RelayRequest} from "@aztec-node/relay/RelayTypes.sol";

/**
 * @notice The request that an executor is running
 * @param requestId - The ID of the request
 * @param request - The payment core of the request
 * @param submitter - The caller of the executor
 * @param payee - The account that the vault has to pay
 * @param isProven - Whether the executor checked that the app made the request. If not, anyone can have made it up.
 */
struct ExecutionContext {
  bytes32 requestId;
  RelayRequest request;
  address submitter;
  address payee;
  bool isProven;
}

/**
 * @title IRelayExecutionContext
 * @author Aztec Labs
 * @notice What an executor tells about the request that it is running, for targets that depend on who made it
 * @dev Only requests with the flag for it expose their context, and only during the call to their target. That includes
 * the calls that the target makes, so any contract that they reach can read it too. A target that acts for the app has
 * to check that its caller is an executor that it trusts, and then that `getProvenApp` returns the app that it expects.
 * Anyone can make up a request of any app, so the app in the context is only authentic if `isProven` is set.
 */
interface IRelayExecutionContext {
  /// @notice Thrown when there is no context to read, whether there is no execution or it does not expose it
  error ContextUnavailable();
  /// @notice Thrown when nobody checked that the app of the context made the request
  error RequestNotProven();

  /**
   * @notice Returns the request that is running
   * @return The context, whose `isProven` tells if its app is authentic
   */
  function getExecutionContext() external view returns (ExecutionContext memory);

  /**
   * @notice Returns the app that made the request that is running, which the executor has verified
   * @return The address of the app on L2
   */
  function getProvenApp() external view returns (bytes32);
}
