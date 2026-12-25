// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";

/**
 * @title RelayWithdrawalLib
 * @author Aztec Labs
 * @notice Computes the IDs of the withdrawals of apps from the ledger
 */
library RelayWithdrawalLib {
  bytes32 internal constant DOMAIN_TAG = "AZTEC_RELAY_WITHDRAWAL_V1";

  /**
   * @notice Computes the domain separator of the withdrawals of a deployment, which is not the one of its requests
   * @dev Hashes the values as given. It does not check that they are in range.
   * @param _l1ChainId - The chain ID of the L1
   * @param _rollupVersion - The version of the rollup that the ledger is deployed to
   * @param _ledger - The L2 contract that holds the balances of the apps
   * @param _vault - The L1 contract that pays the withdrawals
   * @return The domain separator, as a field element
   */
  function computeDomain(uint256 _l1ChainId, uint256 _rollupVersion, bytes32 _ledger, address _vault)
    internal
    pure
    returns (bytes32)
  {
    return Hash.sha256ToField(abi.encode(DOMAIN_TAG, _l1ChainId, _rollupVersion, _ledger, _vault));
  }

  /**
   * @notice Computes the ID of a withdrawal, which is also the content of the message from the ledger to the vault
   * @param _domain - The domain separator of the withdrawals of the deployment
   * @param _app - The L2 contract that withdraws
   * @param _salt - Chosen by the app to tell its withdrawals apart
   * @param _amount - The amount to withdraw
   * @param _recipient - The account to pay
   * @return The ID of the withdrawal, as a field element
   */
  function computeWithdrawalId(bytes32 _domain, bytes32 _app, bytes32 _salt, uint128 _amount, address _recipient)
    internal
    pure
    returns (bytes32)
  {
    return Hash.sha256ToField(abi.encode(_domain, _app, _salt, _amount, _recipient));
  }
}
