// SPDX-License-Identifier: Apache-2.0
// solhint-disable comprehensive-interface, var-name-mixedcase
pragma solidity >=0.8.27;

import {OxideTeeRegistryMock} from "@aztec-node/mock/OxideTeeRegistryMock.sol";
import {IAztecOutbox} from "@aztec-node/relay/interfaces/IAztecOutbox.sol";
import {IOxidePortal} from "@aztec-node/relay/interfaces/IOxidePortal.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {DataStructures} from "@aztec/core/libraries/DataStructures.sol";
import {ECDSA} from "@oz/utils/cryptography/ECDSA.sol";

/// @notice What an Oxide portal reads from the rollup
interface IArchiveSource {
  function archiveAt(uint256 _checkpointNumber) external view returns (bytes32);
  function getProvenCheckpointNumber() external view returns (uint256);
}

/**
 * @title OxidePortalMock
 * @author Aztec Labs
 * @notice Makes the checks of an Oxide portal that has no limits, and logs what it got instead of paying
 */
contract OxidePortalMock is IOxidePortal {
  /// @dev What the enclave signs starts with it, for a withdrawal
  uint8 private constant SIGNATURE_DOMAIN = 2;

  IArchiveSource public immutable ROLLUP;
  uint256 public immutable ROLLUP_VERSION;
  IAztecOutbox public immutable OUTBOX;
  bytes32 public immutable L2_TOKEN;
  OxideTeeRegistryMock public immutable TEE_REGISTRY;

  bool public $frozen;
  uint256 public $freezeCheckpointNumber;
  uint256 public $freezeEpochNumber;
  uint256 public $freezeCheckpointCount;
  bytes32 public $freezeArchive;
  mapping(bytes32 withdrawalId => bool spent) public $isWithdrawalSpent;

  event Withdrawn(address indexed caller, WithdrawArgs args);

  error InvalidUserPayload();
  error ProverTipExceedsAmount();
  error PastFreeze();
  error AlreadyClaimed();
  error UnprovenCheckpoint();
  error UnregisteredTEE(address signer);

  constructor(
    IArchiveSource _rollup,
    uint256 _version,
    IAztecOutbox _outbox,
    bytes32 _l2Token,
    OxideTeeRegistryMock _teeRegistry
  ) {
    ROLLUP = _rollup;
    ROLLUP_VERSION = _version;
    OUTBOX = _outbox;
    L2_TOKEN = _l2Token;
    TEE_REGISTRY = _teeRegistry;
  }

  function freeze(uint256 _checkpointNumber, uint256 _epochNumber, uint256 _checkpointCount) external {
    $frozen = true;
    $freezeCheckpointNumber = _checkpointNumber;
    $freezeEpochNumber = _epochNumber;
    $freezeCheckpointCount = _checkpointCount;
    $freezeArchive = ROLLUP.archiveAt(_checkpointNumber);
  }

  /// @inheritdoc IOxidePortal
  function withdraw(WithdrawArgs calldata _args) external override(IOxidePortal) {
    WithdrawContent calldata content = _args.content;
    require(Hash.sha256ToField(_args.userPayload) == content.userPayloadHash, InvalidUserPayload());
    require(content.proverTip <= content.amount, ProverTipExceedsAmount());
    requireNotPastFreeze(_args);
    require(!$isWithdrawalSpent[_args.withdrawalId], AlreadyClaimed());
    $isWithdrawalSpent[_args.withdrawalId] = true;

    bytes32 archive = ROLLUP.archiveAt(_args.checkpointNumber);
    require(archive != 0 && _args.checkpointNumber <= ROLLUP.getProvenCheckpointNumber(), UnprovenCheckpoint());

    DataStructures.L2ToL1Msg memory message = DataStructures.L2ToL1Msg({
      sender: DataStructures.L2Actor({actor: L2_TOKEN, version: ROLLUP_VERSION}),
      recipient: DataStructures.L1Actor({actor: address(this), chainId: block.chainid}),
      content: Hash.sha256ToField(abi.encodeWithSignature("withdraw(address,bytes32,uint256,uint256,uint256)", content))
    });
    bytes32 digest = sha256(
      abi.encodePacked(
        SIGNATURE_DOMAIN, address(TEE_REGISTRY), archive, _args.withdrawalId, Hash.sha256ToField(message)
      )
    );
    address signer = ECDSA.recover(digest, _args.teeSignature);
    require(TEE_REGISTRY.isTeeRegistered(signer), UnregisteredTEE(signer));

    OUTBOX.consume(message, _args.epochNumber, _args.numCheckpointsInEpoch, _args.leafIndex, _args.path);
    emit Withdrawn(msg.sender, _args);
  }

  function requireNotPastFreeze(WithdrawArgs calldata _args) private view {
    if ($frozen) {
      bool isInEpoch = _args.epochNumber < $freezeEpochNumber
        || (_args.epochNumber == $freezeEpochNumber && _args.numCheckpointsInEpoch <= $freezeCheckpointCount);
      require(_args.checkpointNumber <= $freezeCheckpointNumber && isInEpoch, PastFreeze());
    }
  }
}
