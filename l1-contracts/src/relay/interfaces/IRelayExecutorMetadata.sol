// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/**
 * @title IRelayExecutorMetadata
 * @author Aztec Labs
 * @notice What an executor is deployed for, so that the vault can check it before it trusts its receipts, and how much
 * gas it needs. Settlement does not use it.
 */
interface IRelayExecutorMetadata {
  // solhint-disable func-name-mixedcase
  /// @notice The ID by which requests select the executor
  function AUTHORITY_ID() external view returns (uint16);
  /// @notice The domain of its request IDs. It covers the L1 chain, the rollup version, the ledger and the vault.
  function DOMAIN() external view returns (bytes32);
  /// @notice The rollup that sets the price of AZTEC
  function ROLLUP() external view returns (address);
  /// @notice The contract that pays for the receipts
  function VAULT() external view returns (address);
  // solhint-enable func-name-mixedcase

  /**
   * @notice Returns the most gas that the executor can spend around the target call. The target gets the rest of the
   * total gas limit of the request. The caller separately budgets for vault settlement in `executeAndSettle`.
   * @param _maxArgsLen - Limit on the encoded arguments of the target call, in bytes
   * @param _fixedArgsLength - Length of the arguments that the request commits to, in bytes
   * @param _flags - Flags of the request
   * @param _messageCount - Number of messages that the request references
   */
  function getMaxOverheadGas(uint32 _maxArgsLen, uint32 _fixedArgsLength, uint8 _flags, uint8 _messageCount)
    external
    pure
    returns (uint32);
}
