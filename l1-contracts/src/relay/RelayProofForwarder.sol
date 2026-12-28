// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IAztecRollup} from "@aztec-node/relay/interfaces/IAztecRollup.sol";
import {IRelayProofForwarder} from "@aztec-node/relay/interfaces/IRelayProofForwarder.sol";
import {IRelayVault} from "@aztec-node/relay/interfaces/IRelayVault.sol";
import {IRollupCore, SubmitEpochRootProofArgs} from "@aztec/core/interfaces/IRollup.sol";

/**
 * @title RelayProofForwarder
 * @author Aztec Labs
 * @notice Submits a proof to the rollup, and tells the vault about it in the same transaction
 * @dev The proof is what matters. The gas for everything after it is set aside before it starts. So if a proof
 * succeeds, there is always enough gas to record it, and to finish even if the vault uses all the gas that it gets.
 * A gas estimate cannot settle on a limit at which the proof succeeds and there is too little gas to record it.
 * It has no storage, no funds and no permissions, and must never get any. So it does not matter who calls it, nor
 * whether the vault calls it back.
 */
contract RelayProofForwarder is IRelayProofForwarder {
  /// @dev What IRelayVault asks callers to forward
  uint256 private constant RECORDING_GAS = 350_000;
  /// @dev A call gets at most 63/64 of the gas that is left, so the vault only gets all of its gas if there is more.
  /// The rest pays for starting both calls and for the event.
  uint256 private constant RESERVED_GAS = RECORDING_GAS * 64 / 63 + 15_000;

  /// @inheritdoc IRelayProofForwarder
  address public immutable override(IRelayProofForwarder) ROLLUP;
  /// @inheritdoc IRelayProofForwarder
  address public immutable override(IRelayProofForwarder) VAULT;

  error RelayProofForwarder__NotEnoughGas(uint256 available, uint256 reserved);
  error RelayProofForwarder__InvalidRange(uint256 start, uint256 end);
  error RelayProofForwarder__InvalidMinimum(uint256 minimumNew, uint256 start, uint256 end);
  error RelayProofForwarder__NotNextToProven(uint256 start, uint256 proven);
  error RelayProofForwarder__TooFewNewCheckpoints(uint256 added, uint256 minimumNew);

  /// @param _vault - The vault that records the proofs. The rollup is the one that it was deployed for.
  constructor(IRelayVault _vault) {
    ROLLUP = _vault.ROLLUP();
    VAULT = address(_vault);
  }

  /// @inheritdoc IRelayProofForwarder
  function submitEpochRootProof(SubmitEpochRootProofArgs calldata _args) external override(IRelayProofForwarder) {
    forward(msg.data, _args.start, _args.end);
  }

  /// @inheritdoc IRelayProofForwarder
  function submitEpochRootProofGuarded(SubmitEpochRootProofArgs calldata _args, uint256 _minimumNew)
    external
    override(IRelayProofForwarder)
  {
    assertCheckpointsProven(_args.start, _args.end, _minimumNew);
    forward(abi.encodeCall(IRollupCore.submitEpochRootProof, (_args)), _args.start, _args.end);
  }

  /**
   * @dev Submits a proof and records it
   * @param _data - The call for the rollup. It is already in memory, since memory for a proof is not free
   */
  function forward(bytes memory _data, uint256 _start, uint256 _end) private {
    uint256 available = gasleft();
    require(available > RESERVED_GAS, RelayProofForwarder__NotEnoughGas(available, RESERVED_GAS));
    // The rollup is trusted not to return huge data.
    // solhint-disable avoid-low-level-calls
    // forge-lint: disable-next-line(return-bomb)
    (bool accepted, bytes memory reason) = ROLLUP.call{gas: available - RESERVED_GAS}(_data);
    // solhint-enable avoid-low-level-calls
    if (!accepted) {
      assembly {
        revert(add(reason, 32), mload(reason))
      }
    }

    // From here on, nothing can fail. A wrong count is harmless, and the rollup already checked the range.
    uint8 count;
    unchecked {
      // forge-lint: disable-next-line(unsafe-typecast)
      count = uint8(_end - _start + 1);
    }
    if (!record(count)) {
      // Only the rollup and the vault are called, and this event says nothing about their state.
      // forge-lint: disable-next-line(reentrancy-events)
      emit ProofNotRecorded(_start, _end);
    }
  }

  /// @dev Ignores what the vault returns, without copying it, since that could take all the gas that is left
  function record(uint8 _checkpointCount) private returns (bool success) {
    address vault = VAULT;
    bytes memory data = abi.encodeWithSignature("recordProvenCheckpoint(uint8)", _checkpointCount);
    assembly {
      success := call(RECORDING_GAS, vault, 0, add(data, 32), mload(data), 0, 0)
    }
  }

  /// @dev Fails unless a proof of a range would move the proven tip by at least a minimum of checkpoints
  function assertCheckpointsProven(uint256 _start, uint256 _end, uint256 _minimumNew) private view {
    require(_start > 0 && _start <= _end, RelayProofForwarder__InvalidRange(_start, _end));
    require(
      _minimumNew > 0 && _minimumNew - 1 <= _end - _start,
      RelayProofForwarder__InvalidMinimum(_minimumNew, _start, _end)
    );
    uint256 proven = IAztecRollup(ROLLUP).getProvenCheckpointNumber();
    require(_start - 1 <= proven, RelayProofForwarder__NotNextToProven(_start, proven));
    // A proof starts where its epoch does, so some of its checkpoints can be proven already.
    uint256 added = _end > proven ? _end - proven : 0;
    require(added >= _minimumNew, RelayProofForwarder__TooFewNewCheckpoints(added, _minimumNew));
  }
}
