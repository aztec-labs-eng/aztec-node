// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IAztecRollup} from "@aztec-node/relay/interfaces/IAztecRollup.sol";
import {RelayExecutor} from "@aztec-node/relay/RelayExecutor.sol";
import {RelayVault} from "@aztec-node/relay/RelayVault.sol";

/**
 * @title RelayDeployer
 * @author Aztec Labs
 * @notice Deploys a vault and its first executor in one transaction, from its constructor. It does nothing afterwards.
 * @dev The ledger, the vault and the executor know each other for good. The address of the ledger on L2 depends on the
 * one of the vault, so the address of the vault must not depend on the ledger. With plain CREATE, an address depends
 * only on the creator and its nonce. CREATE2 would also hash the arguments of the constructor, with the ledger in them.
 *
 * So an account must also deploy this contract with plain CREATE, that is, with a transaction without a recipient:
 * 1. Predict the addresses from the account and its next nonce.
 * 2. Compute the address of the ledger from the one of the vault.
 * 3. Deploy this contract. If that fails, the nonce is used, so start again: all the addresses change.
 * 4. Check the contracts on L1. Only then deploy the ledger on L2, and only after that deposit any funds.
 */
contract RelayDeployer {
  /// @notice The deployed vault
  address public immutable VAULT;
  /// @notice The deployed executor, which has ID zero in the vault
  address public immutable EXECUTOR;

  event RelayDeployed(address indexed vault, address indexed executor);

  error RelayDeployer__UnexpectedVault(address expected, address actual);

  /**
   * @param _rollup - The rollup that the requests come from
   * @param _ledger - The address that the ledger will have on L2
   * @param _governance - The account that can register executors and schedule fees. It cannot be changed.
   * @param _expectedVault - The address of the vault from which the one of the ledger was computed
   */
  constructor(IAztecRollup _rollup, bytes32 _ledger, address _governance, address _expectedVault) {
    address vault = computeVaultAddress();
    require(vault == _expectedVault, RelayDeployer__UnexpectedVault(_expectedVault, vault));

    // The order matters: the address of the vault is the one of the second contract created here.
    address executor = address(new RelayExecutor(_rollup, _ledger, vault, 0));
    address created = address(new RelayVault(_rollup, _ledger, _governance, executor));
    require(created == vault, RelayDeployer__UnexpectedVault(vault, created));

    VAULT = vault;
    EXECUTOR = executor;
    emit RelayDeployed(vault, executor);
  }

  /// @dev The address of a contract is the hash of the RLP encoding of its creator and nonce. The first nonce is one.
  function computeVaultAddress() private view returns (address) {
    return address(uint160(uint256(keccak256(abi.encodePacked(hex"d694", address(this), uint8(2))))));
  }
}
