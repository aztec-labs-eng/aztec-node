// SPDX-License-Identifier: Apache-2.0
// solhint-disable comprehensive-interface
pragma solidity >=0.8.27;

/**
 * @title OxideTeeRegistryMock
 * @author Aztec Labs
 * @notice Registers the keys of any enclave, without an attestation
 */
contract OxideTeeRegistryMock {
  struct TEEKeys {
    bytes32 pubKeyX;
    bytes32 pubKeyY;
    bytes32 encPubKeyX;
    bytes32 encPubKeyY;
  }

  struct RegistrationMessage {
    bytes32 key;
    uint256 index;
  }

  mapping(address tee => TEEKeys keys) public $teeKeys;
  mapping(address tee => RegistrationMessage message) public $registrationMessages;

  function register(TEEKeys calldata _keys, RegistrationMessage calldata _message) external {
    address tee = address(uint160(uint256(keccak256(abi.encode(_keys.pubKeyX, _keys.pubKeyY)))));
    $teeKeys[tee] = _keys;
    $registrationMessages[tee] = _message;
  }

  function isTeeRegistered(address _tee) external view returns (bool) {
    return $registrationMessages[_tee].key != 0;
  }
}
