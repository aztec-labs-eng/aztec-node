// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {RelayCall} from "@aztec-node/relay/interfaces/IRelayExecutor.sol";
import {RelayTerms} from "@aztec-node/relay/libraries/RelayRequestLib.sol";
import {OutboxWitness, RelayRequest} from "@aztec-node/relay/RelayTypes.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";

/// @notice Builds requests for the executor and their witnesses, without any contract
abstract contract RelayCallFixture {
  bytes32 internal constant APP = bytes32(uint256(0xa99));

  function defaultTerms() internal view returns (RelayTerms memory terms) {
    terms.maxTotalGasLimit = 5_000_000;
    terms.maxArgsLen = 4096;
    terms.maxAztecPerGas = type(uint64).max;
    terms.maxPriorityAztecPerGas = type(uint64).max;
    terms.deadline = uint40(block.timestamp + 1 hours);
  }

  function setTerms(RelayCall memory _relayCall, RelayTerms memory _terms) internal pure {
    _relayCall.request.a = uint256(_terms.maxTotalGasLimit) | uint256(_terms.maxArgsLen) << 32
      | uint256(_terms.maxAztecPerGas) << 64 | uint256(_terms.maxPriorityAztecPerGas) << 128
      | uint256(_terms.executionAuthorityId) << 192;
    _relayCall.request.b = uint256(_terms.relayTip) | uint256(_terms.deadline) << 80 | uint256(_terms.latencyTip) << 120
      | uint256(_terms.latencyDeadline) << 200;
  }

  function requestId(bytes32 _domain, RelayRequest memory _request) internal pure returns (bytes32) {
    return Hash.sha256ToField(
      bytes.concat(_domain, _request.app, _request.salt, _request.payloadHash, bytes32(_request.a), bytes32(_request.b))
    );
  }

  /// @dev Commits the request to the payload, after changing it
  function seal(RelayCall memory _relayCall) internal pure {
    _relayCall.request.payloadHash = Hash.sha256ToField(
      bytes.concat(
        _relayCall.descriptor,
        Hash.sha256ToField(_relayCall.fixedArgs),
        _relayCall.messageDigest,
        _relayCall.handlerDataHash
      )
    );
  }

  function computeRoot(bytes32 _leaf, OutboxWitness memory _witness) internal pure returns (bytes32 root) {
    root = _leaf;
    for (uint256 i = 0; i < _witness.path.length; i++) {
      bool isRight = (_witness.leafIndex >> i) & 1 == 1;
      root = isRight ? hashPair(_witness.path[i], root) : hashPair(root, _witness.path[i]);
    }
  }

  function hashPair(bytes32 _left, bytes32 _right) internal pure returns (bytes32) {
    return Hash.sha256ToField(bytes.concat(_left, _right));
  }

  function packDescriptor(uint32 _type, address _target, bytes4 _selector, uint8 _flags, uint8 _messageCount)
    internal
    pure
    returns (bytes32)
  {
    return bytes32(uint256(bytes32(abi.encodePacked(_type, _target, _selector, _flags, _messageCount))) >> 16);
  }

  function packWitness(OutboxWitness memory _witness) internal pure returns (bytes memory) {
    // forge-lint: disable-next-item(unsafe-typecast)
    return abi.encodePacked(
      uint32(_witness.epoch),
      uint8(_witness.numCheckpointsInEpoch),
      uint64(_witness.leafIndex),
      uint8(_witness.path.length),
      _witness.path
    );
  }

  function packWitnesses(OutboxWitness[] memory _witnesses) internal pure returns (bytes memory packed) {
    for (uint256 i = 0; i < _witnesses.length; i++) {
      packed = bytes.concat(packed, packWitness(_witnesses[i]));
    }
  }

  function makeWitness(uint256 _pathLength) internal pure returns (OutboxWitness memory witness) {
    witness = OutboxWitness({epoch: 17, numCheckpointsInEpoch: 8, leafIndex: 3, path: new bytes32[](_pathLength)});
    for (uint256 i = 0; i < _pathLength; i++) {
      witness.path[i] = keccak256(abi.encode("sibling", i));
    }
  }

  function slice(bytes memory _data, uint256 _start, uint256 _end) internal pure returns (bytes memory result) {
    result = new bytes(_end - _start);
    for (uint256 i = 0; i < result.length; i++) {
      result[i] = _data[_start + i];
    }
  }

  /// @dev Returns the root of a tree with these leaves, and writes the path of one of them
  function computeTree(bytes32[] memory _leaves, uint256 _index, bytes32[] memory _path)
    internal
    pure
    returns (bytes32)
  {
    bytes32[] memory nodes = _leaves;
    for (uint256 level = 0; level < _path.length; level++) {
      _path[level] = nodes[(_index >> level) ^ 1];
      bytes32[] memory parents = new bytes32[](nodes.length / 2);
      for (uint256 i = 0; i < parents.length; i++) {
        parents[i] = hashPair(nodes[2 * i], nodes[2 * i + 1]);
      }
      nodes = parents;
    }
    return nodes[0];
  }
}
