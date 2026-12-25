// SPDX-License-Identifier: Apache-2.0
// solhint-disable comprehensive-interface
pragma solidity >=0.8.27;

import {GasPrices, OverheadParams, RelayGasLib} from "@aztec-node/relay/libraries/RelayGasLib.sol";

/**
 * @title RelayGasHarness
 * @author Aztec Labs
 * @notice Exposes the functions of RelayGasLib to tests
 */
contract RelayGasHarness {
  function computeSizeBounds(OverheadParams calldata _params)
    external
    pure
    returns (uint256 maxTargetArgsLength, uint256 maxCalldataLength)
  {
    return RelayGasLib.computeSizeBounds(_params);
  }

  function computeMaxOverheadGas(OverheadParams calldata _params) external pure returns (uint256) {
    return RelayGasLib.computeMaxOverheadGas(_params);
  }

  function computeTargetGas(OverheadParams calldata _params, uint32 _maxTotalGasLimit) external pure returns (uint256) {
    return RelayGasLib.computeTargetGas(_params, _maxTotalGasLimit);
  }

  function computeSectionGas(uint256 _gasBefore, uint256 _gasAfter) external pure returns (uint256) {
    return RelayGasLib.computeSectionGas(_gasBefore, _gasAfter);
  }

  function computeReimbursableGas(uint32 _maxTotalGasLimit, uint256 _calldataLength, uint256 _measuredGas)
    external
    pure
    returns (uint32)
  {
    return RelayGasLib.computeReimbursableGas(_maxTotalGasLimit, _calldataLength, _measuredGas);
  }

  function computeGasPayment(uint32 _reimbursableGas, GasPrices calldata _prices) external pure returns (uint96) {
    return RelayGasLib.computeGasPayment(_reimbursableGas, _prices);
  }
}
