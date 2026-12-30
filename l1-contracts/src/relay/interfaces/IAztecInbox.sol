// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {DataStructures} from "@aztec/core/libraries/DataStructures.sol";

/**
 * @title IAztecInbox
 * @author Aztec Labs
 * @notice The functions of the Inbox that the relay contracts depend on
 */
interface IAztecInbox {
  function sendL2Message(DataStructures.L2Actor memory _recipient, bytes32 _content, bytes32 _secretHash)
    external
    returns (bytes32, uint256);
}
