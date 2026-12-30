// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IAztecRollup} from "@aztec-node/relay/interfaces/IAztecRollup.sol";
import {IRelayFactory} from "@aztec-node/relay/interfaces/IRelayFactory.sol";

/**
 * @title RelayFactory
 * @author Aztec Labs
 * @notice Deploys vaults with their first executors. It has no owner and no rights over what it deploys.
 * @dev The ledger, the vault and the executor know each other for good. The address of the ledger on L2 depends on the
 * one of the vault, so the address of the vault must not depend on the ledger. With plain CREATE, an address depends
 * only on the creator and its nonce. CREATE2 would also hash the arguments of the constructor, with the ledger in them.
 *
 * The first nonce of a contract is one, and this one only creates contracts in pairs, so the executor and the vault of
 * the deployment number `n`, from zero, have the nonces `1 + 2n` and `2 + 2n`. A failed deployment reverts as a whole,
 * which also gives back its nonces.
 */
contract RelayFactory is IRelayFactory {
  /// @inheritdoc IRelayFactory
  bytes32 public constant override(IRelayFactory) EXECUTOR_CODE_HASH =
    0xdb0e772dc36ee3d5ff5043a1410627f338cee91b7f1ce226235941c674c8d819;
  /// @inheritdoc IRelayFactory
  bytes32 public constant override(IRelayFactory) VAULT_CODE_HASH =
    0xe3b3e0566d46e6f643b1345c8cbf334206e051b1219bb6c32e2a3df072e6f27a;

  uint256 private deploymentCount;

  error RelayFactory__UnexpectedVault(address expected, address actual);
  error RelayFactory__WrongCode(bytes32 expectedHash, bytes32 actualHash);
  error RelayFactory__CreationFailed();
  error RelayFactory__UnexpectedAddress(address expected, address actual);

  /// @inheritdoc IRelayFactory
  function deploy(
    IAztecRollup _rollup,
    bytes32 _ledger,
    address _governance,
    address _expectedVault,
    bytes calldata _executorCode,
    bytes calldata _vaultCode
  ) external override(IRelayFactory) returns (address vault, address executor) {
    (vault, executor) = predictNextDeployment();
    require(vault == _expectedVault, RelayFactory__UnexpectedVault(_expectedVault, vault));

    // The constructors call the rollup, which can be any contract. They only make static calls, so it cannot deploy
    // anything meanwhile. Even if it could, the count goes up first and both addresses are checked, so a deployment
    // inside of another one either has the addresses of the next number or reverts.
    deploymentCount++;
    create(_executorCode, EXECUTOR_CODE_HASH, abi.encode(_rollup, _ledger, vault, uint16(0)), executor);
    create(_vaultCode, VAULT_CODE_HASH, abi.encode(_rollup, _ledger, _governance, executor), vault);

    // forge-lint: disable-next-line(reentrancy-events)
    emit RelayDeployed(vault, executor);
  }

  /// @inheritdoc IRelayFactory
  function predictNextDeployment() public view override(IRelayFactory) returns (address vault, address executor) {
    uint256 executorNonce = 1 + 2 * deploymentCount;
    return (computeCreateAddress(executorNonce + 1), computeCreateAddress(executorNonce));
  }

  /// @dev Creates a contract, or reverts with the error of its constructor. There is none if it runs out of gas.
  function create(bytes calldata _code, bytes32 _codeHash, bytes memory _args, address _expected) private {
    bytes32 codeHash = keccak256(_code);
    require(codeHash == _codeHash, RelayFactory__WrongCode(_codeHash, codeHash));
    bytes memory initCode = bytes.concat(_code, _args);
    address created;
    assembly ("memory-safe") {
      created := create(0, add(initCode, 32), mload(initCode))
      if and(iszero(created), gt(returndatasize(), 0)) {
        let reason := mload(0x40)
        returndatacopy(reason, 0, returndatasize())
        revert(reason, returndatasize())
      }
    }
    require(created != address(0), RelayFactory__CreationFailed());
    require(created == _expected, RelayFactory__UnexpectedAddress(_expected, created));
  }

  /**
   * @dev The address of a contract is the hash of the RLP encoding of its creator and nonce. RLP encodes a nonce under
   * 128 as itself, and any other as its shortest bytes after their number. Four bytes are more than the factory can
   * ever use, since each deployment takes millions of gas.
   */
  function computeCreateAddress(uint256 _nonce) private view returns (address) {
    bytes memory nonce;
    // Each branch checks that the nonce fits.
    // forge-lint: disable-start(unsafe-typecast)
    if (_nonce < 0x80) nonce = abi.encodePacked(uint8(_nonce));
    else if (_nonce <= type(uint8).max) nonce = abi.encodePacked(hex"81", uint8(_nonce));
    else if (_nonce <= type(uint16).max) nonce = abi.encodePacked(hex"82", uint16(_nonce));
    else if (_nonce <= type(uint24).max) nonce = abi.encodePacked(hex"83", uint24(_nonce));
    else nonce = abi.encodePacked(hex"84", uint32(_nonce));
    // 0xc0 for a list, plus the length of its items: 21 bytes for the address and its prefix, and then the nonce.
    bytes1 prefix = bytes1(uint8(0xd5 + nonce.length));
    // forge-lint: disable-end(unsafe-typecast)
    return address(uint160(uint256(keccak256(abi.encodePacked(prefix, hex"94", address(this), nonce)))));
  }
}
