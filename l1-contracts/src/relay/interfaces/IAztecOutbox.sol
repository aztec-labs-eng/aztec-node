// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {DataStructures} from "@aztec/core/libraries/DataStructures.sol";

/**
 * @title IAztecOutbox
 * @author Aztec Labs
 * @notice The functions of the Outbox that the relay contracts depend on
 */
interface IAztecOutbox {
  function consume(
    DataStructures.L2ToL1Msg calldata _message,
    uint256 _epoch,
    uint256 _numCheckpointsInEpoch,
    uint256 _leafIndex,
    bytes32[] calldata _path
  ) external;

  function getRootData(uint256 _epoch, uint256 _numCheckpointsInEpoch) external view returns (bytes32);
  function getRoots(uint256 _epoch) external view returns (bytes32[32] memory);
  function hasMessageBeenConsumedAtEpoch(uint256 _epoch, uint256 _leafId) external view returns (bool);
}
