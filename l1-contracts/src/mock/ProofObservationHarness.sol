// SPDX-License-Identifier: Apache-2.0
// solhint-disable comprehensive-interface
pragma solidity >=0.8.27;

import {IAztecOutbox} from "@aztec-node/relay/interfaces/IAztecOutbox.sol";
import {IAztecRollup} from "@aztec-node/relay/interfaces/IAztecRollup.sol";
import {ProofObservationLib, ProofObservations} from "@aztec-node/relay/libraries/ProofObservationLib.sol";
import {OutboxWitness} from "@aztec-node/relay/RelayTypes.sol";

/**
 * @title ProofObservationHarness
 * @author Aztec Labs
 * @notice Exposes the functions of ProofObservationLib to tests, as the vault does
 */
contract ProofObservationHarness {
  using ProofObservationLib for ProofObservations;

  IAztecRollup public immutable ROLLUP;
  IAztecOutbox public immutable OUTBOX;

  ProofObservations private observations;

  constructor(IAztecRollup _rollup, IAztecOutbox _outbox) {
    ROLLUP = _rollup;
    OUTBOX = _outbox;
  }

  function recordProvenCheckpoint() external {
    observations.recordProvenCheckpoint(ROLLUP, OUTBOX, 0);
  }

  function recordProvenCheckpoint(uint8 _checkpointCount) external {
    observations.recordProvenCheckpoint(ROLLUP, OUTBOX, _checkpointCount);
  }

  function resolveProver(OutboxWitness calldata _witness, uint40 _deadline) external returns (address) {
    return observations.resolveProver(ROLLUP, OUTBOX, _witness, _deadline);
  }

  function getProofObservation(uint256 _epoch, uint256 _index) external view returns (uint256, uint40) {
    return observations.getObservation(_epoch, _index);
  }
}
