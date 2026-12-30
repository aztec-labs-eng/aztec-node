// SPDX-License-Identifier: Apache-2.0
// solhint-disable comprehensive-interface, payable-fallback
pragma solidity >=0.8.27;

/**
 * @title RelayTargetMock
 * @author Aztec Labs
 * @notice Accepts any call, and logs what it got
 */
contract RelayTargetMock {
  event Called(address sender, uint256 gasLeft, bytes data);

  fallback() external {
    emit Called(msg.sender, gasleft(), msg.data);
  }
}
