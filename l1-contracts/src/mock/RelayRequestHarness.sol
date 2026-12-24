// SPDX-License-Identifier: Apache-2.0
// solhint-disable comprehensive-interface
pragma solidity >=0.8.27;

import {RelayRequestLib, RelayTerms} from "@aztec-node/relay/libraries/RelayRequestLib.sol";
import {RelayRequest} from "@aztec-node/relay/RelayTypes.sol";

/**
 * @title RelayRequestHarness
 * @author Aztec Labs
 * @notice Exposes the functions of RelayRequestLib to tests, in Solidity and in TypeScript
 */
contract RelayRequestHarness {
  function unpackTerms(RelayRequest calldata _request) external pure returns (RelayTerms memory) {
    return RelayRequestLib.unpackTerms(_request);
  }

  function computeDomain(uint256 _l1ChainId, uint256 _rollupVersion, bytes32 _ledger, address _vault)
    external
    pure
    returns (bytes32)
  {
    return RelayRequestLib.computeDomain(_l1ChainId, _rollupVersion, _ledger, _vault);
  }

  function computeRequestId(bytes32 _domain, RelayRequest calldata _request) external pure returns (bytes32) {
    return RelayRequestLib.computeRequestId(_domain, _request);
  }
}
