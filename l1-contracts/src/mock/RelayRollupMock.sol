// SPDX-License-Identifier: Apache-2.0
// solhint-disable comprehensive-interface
pragma solidity >=0.8.27;

/**
 * @title RelayRollupMock
 * @author Aztec Labs
 * @notice Has the values that the executor reads from a rollup, for tests that have no rollup
 */
contract RelayRollupMock {
  uint256 private immutable VERSION;
  uint256 private immutable ETH_PER_FEE_ASSET;

  constructor(uint256 _version, uint256 _ethPerFeeAsset) {
    VERSION = _version;
    ETH_PER_FEE_ASSET = _ethPerFeeAsset;
  }

  function getVersion() external view returns (uint256) {
    return VERSION;
  }

  function getEthPerFeeAsset() external view returns (uint256) {
    return ETH_PER_FEE_ASSET;
  }

  /// @dev There is no Outbox either, so any address does
  function getOutbox() external view returns (address) {
    return address(this);
  }
}
