// SPDX-License-Identifier: Apache-2.0
// solhint-disable comprehensive-interface
pragma solidity >=0.8.27;

import {IAztecOutbox} from "@aztec-node/relay/interfaces/IAztecOutbox.sol";
import {OutboxWitness} from "@aztec-node/relay/RelayTypes.sol";
import {DataStructures} from "@aztec/core/libraries/DataStructures.sol";

/**
 * @title RelayPortalMock
 * @author Aztec Labs
 * @notice The L1 side of an app whose exits send two messages to L1
 */
contract RelayPortalMock {
  IAztecOutbox private immutable OUTBOX;
  uint256 private immutable VERSION;
  bytes32 private immutable L2_APP;

  event ExitFinalized(address indexed caller, bytes32[2] contents);

  constructor(IAztecOutbox _outbox, uint256 _version, bytes32 _l2App) {
    OUTBOX = _outbox;
    VERSION = _version;
    L2_APP = _l2App;
  }

  /// @notice Consumes both messages of an exit. Takes their contents and their witnesses in the same order.
  function finalizeExit(bytes32[2] calldata _contents, OutboxWitness[] calldata _witnesses) external {
    for (uint256 i = 0; i < _contents.length; i++) {
      OutboxWitness calldata witness = _witnesses[i];
      OUTBOX.consume(
        DataStructures.L2ToL1Msg({
          sender: DataStructures.L2Actor({actor: L2_APP, version: VERSION}),
          recipient: DataStructures.L1Actor({actor: address(this), chainId: block.chainid}),
          content: _contents[i]
        }),
        witness.epoch,
        witness.numCheckpointsInEpoch,
        witness.leafIndex,
        witness.path
      );
    }
    emit ExitFinalized(msg.sender, _contents);
  }
}
