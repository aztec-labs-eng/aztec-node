// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IAztecRollup} from "@aztec-node/relay/interfaces/IAztecRollup.sol";

/**
 * @title IRelayFactory
 * @author Aztec Labs
 * @notice Deploys vaults, each with its first executor, for anyone and for any rollup
 */
interface IRelayFactory {
  /**
   * @notice Emitted for each pair that the factory deploys. It does not say what the pair is for: anyone can deploy one
   * for another rollup, ledger or governance, so read those from the vault.
   */
  event RelayDeployed(address indexed vault, address indexed executor);

  /**
   * @notice Deploys a vault and its first executor, or nothing at all
   * @param _rollup - The rollup that the requests come from
   * @param _ledger - The address that the ledger will have on L2, computed from the one of the vault
   * @param _governance - The account that can register executors and schedule fees. It cannot be changed.
   * @param _expectedVault - The address of the vault from which the one of the ledger was computed. Reverts if the next
   * vault has another one, so a deployment that is sent twice can only happen once.
   * @param _executorCode - The creation code of `RelayExecutor`, without arguments
   * @param _vaultCode - The creation code of `RelayVault`, without arguments
   * @return vault - The deployed vault
   * @return executor - The deployed executor, which has ID zero in the vault
   */
  function deploy(
    IAztecRollup _rollup,
    bytes32 _ledger,
    address _governance,
    address _expectedVault,
    bytes calldata _executorCode,
    bytes calldata _vaultCode
  ) external returns (address vault, address executor);

  /**
   * @notice Returns the addresses of the next pair. They are not reserved: whoever deploys first gets them.
   * @return vault - The address of the next vault
   * @return executor - The address of its first executor
   */
  function predictNextDeployment() external view returns (address vault, address executor);

  // solhint-disable func-name-mixedcase
  /// @notice The hash of the only creation code that the factory accepts for executors
  function EXECUTOR_CODE_HASH() external view returns (bytes32);
  /// @notice The hash of the only creation code that the factory accepts for vaults
  function VAULT_CODE_HASH() external view returns (bytes32);
  // solhint-enable func-name-mixedcase
}
