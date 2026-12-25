// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {RelayRequest} from "@aztec-node/relay/RelayTypes.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {DataStructures} from "@aztec/core/libraries/DataStructures.sol";

/**
 * @notice Payment terms of a relay request, unpacked from words A and B
 * @dev Prices and tips are in base units of AZTEC, and times in Unix seconds
 * @param maxTotalGasLimit - Gas for the target call and the maximum overhead of the executor
 * @param maxArgsLen - Limit on the encoded arguments of the target call, in bytes
 * @param maxAztecPerGas - Cap on the total reimbursement per gas
 * @param maxPriorityAztecPerGas - Cap on the reimbursement of the priority fee per gas
 * @param executionAuthorityId - Selects the executor. Zero is the initial one.
 * @param relayTip - Paid for a successful execution
 * @param deadline - Last second at which the request can execute. Zero if it carries no execution.
 * @param latencyTip - Paid to the first prover to cover the request in time
 * @param latencyDeadline - Last second at which a proof earns the latency tip. Zero if there is no latency tip.
 */
struct RelayTerms {
  uint32 maxTotalGasLimit;
  uint32 maxArgsLen;
  uint64 maxAztecPerGas;
  uint64 maxPriorityAztecPerGas;
  uint16 executionAuthorityId;
  uint80 relayTip;
  uint40 deadline;
  uint80 latencyTip;
  uint40 latencyDeadline;
}

/**
 * @title RelayRequestLib
 * @author Aztec Labs
 * @notice Reads the terms of version 1 relay requests and computes their IDs
 */
library RelayRequestLib {
  bytes32 internal constant DOMAIN_TAG = "AZTEC_RELAY_V1";

  uint256 private constant WORD_A_BITS = 208;
  uint256 private constant WORD_B_BITS = 240;

  error RelayRequest__UnusedBitsSet(uint256 a, uint256 b);

  /**
   * @notice Unpacks words A and B of a request
   * @dev Reverts if any unused high bit is set. It does not check that the terms are consistent with each other.
   * @param _request - The request to read
   * @return The terms of the request
   */
  function unpackTerms(RelayRequest calldata _request) internal pure returns (RelayTerms memory) {
    uint256 a = _request.a;
    uint256 b = _request.b;
    require(a >> WORD_A_BITS == 0 && b >> WORD_B_BITS == 0, RelayRequest__UnusedBitsSet(a, b));

    // The casts keep the low bits of the shifted words, which are the ones of each term.
    // forge-lint: disable-next-item(unsafe-typecast)
    return RelayTerms({
      maxTotalGasLimit: uint32(a),
      maxArgsLen: uint32(a >> 32),
      maxAztecPerGas: uint64(a >> 64),
      maxPriorityAztecPerGas: uint64(a >> 128),
      executionAuthorityId: uint16(a >> 192),
      relayTip: uint80(b),
      deadline: uint40(b >> 80),
      latencyTip: uint80(b >> 120),
      latencyDeadline: uint40(b >> 200)
    });
  }

  /**
   * @notice Computes the domain separator of the relay requests of a deployment
   * @dev Hashes the values as given. It does not check that they are in range.
   * @param _l1ChainId - The chain ID of the L1
   * @param _rollupVersion - The version of the rollup that the ledger is deployed to
   * @param _ledger - The L2 contract that holds the balances of the apps
   * @param _vault - The L1 contract that settles the requests
   * @return The domain separator, as a field element
   */
  function computeDomain(uint256 _l1ChainId, uint256 _rollupVersion, bytes32 _ledger, address _vault)
    internal
    pure
    returns (bytes32)
  {
    return Hash.sha256ToField(abi.encode(DOMAIN_TAG, _l1ChainId, _rollupVersion, _ledger, _vault));
  }

  /**
   * @notice Computes the ID of a request, which is also the content of the message from the ledger to the vault
   * @dev Hashes the words as given. It does not check that they are in range.
   * @param _domain - The domain separator of the deployment
   * @param _request - The request to identify
   * @return The ID of the request, as a field element
   */
  function computeRequestId(bytes32 _domain, RelayRequest calldata _request) internal pure returns (bytes32) {
    return Hash.sha256ToField(abi.encode(_domain, _request));
  }

  /**
   * @notice Builds the message by which the ledger authorizes a request
   * @param _l1ChainId - The chain ID of the L1
   * @param _rollupVersion - The version of the rollup that the ledger is deployed to
   * @param _ledger - The L2 contract that sends the message
   * @param _vault - The L1 contract that consumes it
   * @param _requestId - The ID of the request
   * @return The message, as the Outbox takes it
   */
  function buildRequestMessage(
    uint256 _l1ChainId,
    uint256 _rollupVersion,
    bytes32 _ledger,
    address _vault,
    bytes32 _requestId
  ) internal pure returns (DataStructures.L2ToL1Msg memory) {
    return DataStructures.L2ToL1Msg({
      sender: DataStructures.L2Actor({actor: _ledger, version: _rollupVersion}),
      recipient: DataStructures.L1Actor({actor: _vault, chainId: _l1ChainId}),
      content: _requestId
    });
  }
}
