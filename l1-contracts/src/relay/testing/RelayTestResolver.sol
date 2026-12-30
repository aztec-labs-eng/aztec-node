// SPDX-License-Identifier: Apache-2.0
// solhint-disable comprehensive-interface
pragma solidity >=0.8.27;

import {
  ExecutionPayload,
  IRelayResolver,
  RelayContext,
  ResolvedMessage
} from "@aztec-node/relay/interfaces/IRelayResolver.sol";
import {RelayTestAnswerLib} from "@aztec-node/relay/testing/RelayTestAnswerLib.sol";

/**
 * @title RelayTestResolver
 * @author Aztec Labs
 * @notice Resolves the last argument of RelayTestAnswers with the answer of a gateway, as in ERC-3668
 * @dev The gateway cannot change. Its URL ends in the scenario of the request, so it needs a slash at the end, or a
 * request could choose another host.
 */
contract RelayTestResolver is IRelayResolver {
  string private gatewayUrl;

  /// @notice The error of ERC-3668
  error OffchainLookup(address sender, string[] urls, bytes callData, bytes4 callbackFunction, bytes extraData);

  error RelayTestResolver__InvalidGateway(string gatewayUrl);

  constructor(string memory _gatewayUrl) {
    bytes memory url = bytes(_gatewayUrl);
    require(url.length > 0 && url[url.length - 1] == "/", RelayTestResolver__InvalidGateway(_gatewayUrl));
    gatewayUrl = _gatewayUrl;
  }

  /// @inheritdoc IRelayResolver
  function resolveRelayRequestExtraArgs(
    ExecutionPayload calldata _payload,
    RelayContext calldata,
    ResolvedMessage[] calldata
  ) external view override(IRelayResolver) returns (bytes memory) {
    (bytes32 question, bytes32 scenario) = abi.decode(_payload.fixedArgs, (bytes32, bytes32));
    string[] memory urls = new string[](1);
    urls[0] = string.concat(gatewayUrl, string(bytes.concat(scenario)));
    revert OffchainLookup(address(this), urls, msg.data, this.resolveCallback.selector, abi.encode(question));
  }

  /// @notice Returns the URL that the scenarios come after
  function getGatewayUrl() external view returns (string memory) {
    return gatewayUrl;
  }

  /// @notice Returns the response of the gateway as the argument, if it is the answer to the question
  function resolveCallback(bytes calldata _response, bytes calldata _extraData) external pure returns (bytes memory) {
    RelayTestAnswerLib.requireAnswer(abi.decode(_extraData, (bytes32)), _response);
    return _response;
  }
}
