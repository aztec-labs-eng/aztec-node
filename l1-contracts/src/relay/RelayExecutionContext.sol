// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {ExecutionContext, IRelayExecutionContext} from "@aztec-node/relay/interfaces/IRelayExecutionContext.sol";
import {RelayRequest} from "@aztec-node/relay/RelayTypes.sol";

/**
 * @title RelayExecutionContext
 * @author Aztec Labs
 * @notice Lets an executor run one request at a time, and expose it to the target during its call
 * @dev All of it is transient storage, so a failed execution leaves nothing behind
 */
abstract contract RelayExecutionContext is IRelayExecutionContext {
  /// @dev An app is a field element, which leaves the two highest bits of its word for the state
  uint256 private constant APP_BITS = 254;
  uint256 private constant APP_MASK = (1 << APP_BITS) - 1;
  uint256 private constant IDLE = 0;
  uint256 private constant HIDDEN = 1;
  uint256 private constant EXPOSED = 2;
  uint256 private constant EXPOSED_PROVEN = 3;

  /// @dev The other words only mean something while the state is one of the exposed ones
  uint256 private transient stateAndApp;
  bytes32 private transient requestId;
  bytes32 private transient salt;
  bytes32 private transient payloadHash;
  uint256 private transient a;
  uint256 private transient b;
  address private transient submitter;
  address private transient payee;

  error RelayExecutionContext__AlreadyExecuting();

  /// @inheritdoc IRelayExecutionContext
  function getExecutionContext() external view override(IRelayExecutionContext) returns (ExecutionContext memory) {
    (uint256 state, bytes32 app) = loadExposed();
    return ExecutionContext({
      requestId: requestId,
      request: RelayRequest({app: app, salt: salt, payloadHash: payloadHash, a: a, b: b}),
      submitter: submitter,
      payee: payee,
      isProven: state == EXPOSED_PROVEN
    });
  }

  /// @inheritdoc IRelayExecutionContext
  function getProvenApp() external view override(IRelayExecutionContext) returns (bytes32) {
    (uint256 state, bytes32 app) = loadExposed();
    require(state == EXPOSED_PROVEN, RequestNotProven());
    return app;
  }

  /// @dev Starts an execution, and blocks any other until it ends
  function lock() internal {
    require(stateAndApp == IDLE, RelayExecutionContext__AlreadyExecuting());
    stateAndApp = HIDDEN << APP_BITS;
  }

  function unlock() internal {
    stateAndApp = IDLE;
  }

  /**
   * @dev Makes the context readable until it is hidden
   * @param _requestId - The ID of the request
   * @param _request - The payment core of the request, whose app has to be a canonical field element: with more bits,
   * it
   * would change the state that it shares a word with
   * @param _payee - The account that the vault has to pay
   * @param _isProven - Whether the message of the request to the vault is in the Outbox
   */
  function exposeContext(bytes32 _requestId, RelayRequest calldata _request, address _payee, bool _isProven) internal {
    requestId = _requestId;
    salt = _request.salt;
    payloadHash = _request.payloadHash;
    a = _request.a;
    b = _request.b;
    submitter = msg.sender;
    payee = _payee;
    stateAndApp = (_isProven ? EXPOSED_PROVEN : EXPOSED) << APP_BITS | uint256(_request.app);
  }

  function hideContext() internal {
    stateAndApp = HIDDEN << APP_BITS;
  }

  function loadExposed() private view returns (uint256 state, bytes32 app) {
    uint256 word = stateAndApp;
    state = word >> APP_BITS;
    require(state >= EXPOSED, ContextUnavailable());
    app = bytes32(word & APP_MASK);
  }
}
