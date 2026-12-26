// SPDX-License-Identifier: Apache-2.0
// solhint-disable comprehensive-interface
pragma solidity >=0.8.27;

import {
  ExecutionPayload,
  IRelayResolver,
  RelayContext,
  ResolvedMessage
} from "@aztec-node/relay/interfaces/IRelayResolver.sol";

/**
 * @title RelayResolverMock
 * @author Aztec Labs
 * @notice Resolves arguments that say which inputs and which block it saw, or asks gateways for them first
 */
contract RelayResolverMock is IRelayResolver {
  /**
   * @notice What the lookups of a resolution have so far
   * @param query - The calldata of the first call, which goes to the gateways
   * @param blockNumber - The block of the first call
   * @param pending - How many lookups are left
   * @param responses - The responses of the gateways, one after the other
   */
  struct Progress {
    bytes query;
    uint256 blockNumber;
    uint256 pending;
    bytes responses;
  }

  string[] private urls;
  uint256 private lookups;

  /// @notice The error of ERC-3668
  error OffchainLookup(address sender, string[] urls, bytes callData, bytes4 callbackFunction, bytes extraData);

  error RelayResolverMock__BlockChanged(uint256 expected, uint256 actual);

  /// @notice Makes each resolution ask these gateways, as many times as given
  function setGateways(string[] memory _urls, uint256 _lookups) external {
    urls = _urls;
    lookups = _lookups;
  }

  /// @inheritdoc IRelayResolver
  function resolveRelayRequestExtraArgs(
    ExecutionPayload calldata _payload,
    RelayContext calldata _context,
    ResolvedMessage[] calldata _messages
  ) external view override(IRelayResolver) returns (bytes memory) {
    if (lookups > 0) {
      lookUp(Progress({query: msg.data, blockNumber: block.number, pending: lookups, responses: ""}));
    }
    return abi.encode(
      block.number, _context.relayRequestId, _context.requestTx.blockHash, _payload.handlerData, _messages.length
    );
  }

  /// @notice Takes the response of a gateway, and returns all the responses after the last one
  function resolveCallback(bytes calldata _response, bytes calldata _extraData) external view returns (bytes memory) {
    Progress memory progress = abi.decode(_extraData, (Progress));
    require(progress.blockNumber == block.number, RelayResolverMock__BlockChanged(progress.blockNumber, block.number));
    progress.responses = bytes.concat(progress.responses, _response);
    progress.pending--;
    if (progress.pending > 0) {
      lookUp(progress);
    }
    return abi.encode(block.number, progress.responses);
  }

  function lookUp(Progress memory _progress) private view {
    revert OffchainLookup(address(this), urls, _progress.query, this.resolveCallback.selector, abi.encode(_progress));
  }
}
