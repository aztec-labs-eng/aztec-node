// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IOxidePortal} from "@aztec-node/relay/interfaces/IOxidePortal.sol";
import {IOxideWithdrawalAdapter, WithdrawalInitiation} from "@aztec-node/relay/interfaces/IOxideWithdrawalAdapter.sol";
import {OutboxWitness, RelayInputs} from "@aztec-node/relay/RelayTypes.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";

/**
 * @title OxideWithdrawalAdapter
 * @author Aztec Labs
 * @notice Turns the arguments of a relay request into the ones of an Oxide portal
 * @dev It has no state, no funds and no permissions, and must never get any. So it can be deployed at the same address
 * on every chain, by anyone, and it does not matter who calls it.
 */
contract OxideWithdrawalAdapter is IOxideWithdrawalAdapter {
  uint256 private constant RESOLVED_ARGS_LENGTH = 128;

  /// @dev The compact form of a signature has its parity in the highest bit of the second half
  uint256 private constant PARITY_BIT = 255;
  uint256 private constant S_MASK = (1 << PARITY_BIT) - 1;

  error OxideWithdrawalAdapter__ExpectedOneWitness(uint256 count);
  error OxideWithdrawalAdapter__InvalidResolvedArgsLength(uint256 length);

  /// @inheritdoc IOxideWithdrawalAdapter
  function withdraw(WithdrawalInitiation calldata _initiation, RelayInputs calldata _inputs)
    external
    override(IOxideWithdrawalAdapter)
  {
    require(_inputs.witnesses.length == 1, OxideWithdrawalAdapter__ExpectedOneWitness(_inputs.witnesses.length));
    require(
      _inputs.relayerResolvedArgs.length == RESOLVED_ARGS_LENGTH,
      OxideWithdrawalAdapter__InvalidResolvedArgsLength(_inputs.relayerResolvedArgs.length)
    );
    OutboxWitness calldata witness = _inputs.witnesses[0];
    (uint256 checkpointNumber, bytes32 withdrawalId, bytes32 r, uint256 yParityAndS) =
      abi.decode(_inputs.relayerResolvedArgs, (uint256, bytes32, bytes32, uint256));

    IOxidePortal(_initiation.portal)
      .withdraw(
        IOxidePortal.WithdrawArgs({
          content: IOxidePortal.WithdrawContent({
            executor: _initiation.executor,
            userPayloadHash: Hash.sha256ToField(_initiation.userPayload),
            amount: _initiation.amount,
            proverTip: _initiation.proverTip,
            randomness: uint256(_initiation.randomness)
          }),
          userPayload: _initiation.userPayload,
          relayerPayload: _initiation.relayerPayload,
          epochNumber: witness.epoch,
          numCheckpointsInEpoch: witness.numCheckpointsInEpoch,
          leafIndex: witness.leafIndex,
          path: witness.path,
          checkpointNumber: checkpointNumber,
          withdrawalId: withdrawalId,
          teeSignature: abi.encodePacked(r, yParityAndS & S_MASK, uint8(27 + (yParityAndS >> PARITY_BIT)))
        })
      );
  }
}
