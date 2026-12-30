// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IAztecInbox} from "@aztec-node/relay/interfaces/IAztecInbox.sol";
import {IAztecOutbox} from "@aztec-node/relay/interfaces/IAztecOutbox.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";

/**
 * @title IAztecRollup
 * @author Aztec Labs
 * @notice The functions of the rollup that the relay contracts depend on
 */
interface IAztecRollup {
  function getVersion() external view returns (uint256);
  function getInbox() external view returns (IAztecInbox);
  function getOutbox() external view returns (IAztecOutbox);
  function getFeeAsset() external view returns (IERC20);
  function getEthPerFeeAsset() external view returns (uint256);
  function getEpochDuration() external view returns (uint256);
  function getProvenCheckpointNumber() external view returns (uint256);
  function getEpochForCheckpoint(uint256 _checkpointNumber) external view returns (uint256);
  function getFirstProvenBy(uint256 _checkpointNumber) external view returns (address);
}
