// SPDX-License-Identifier: Apache-2.0
// solhint-disable comprehensive-interface
pragma solidity >=0.8.27;

import {IAztecInbox} from "@aztec-node/relay/interfaces/IAztecInbox.sol";
import {IAztecOutbox} from "@aztec-node/relay/interfaces/IAztecOutbox.sol";
import {IAztecRollup} from "@aztec-node/relay/interfaces/IAztecRollup.sol";
import {OutboxWitness} from "@aztec-node/relay/RelayTypes.sol";
import {Constants} from "@aztec/core/libraries/ConstantsGen.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {DataStructures} from "@aztec/core/libraries/DataStructures.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";

/**
 * @title RelayTestPortal
 * @author Aztec Labs
 * @notice Keeps test tokens while they are on L2, and releases them to one recipient. A relay request can make the call
 * that releases them.
 * @dev The bridge on L2 has the address of this contract in its own, so this one gets to know the bridge later. Nothing
 * else works before that. It only works with the rollup that it was deployed for, also if there is a newer one.
 */
contract RelayTestPortal {
  using SafeERC20 for IERC20;

  /// @dev The protocol's hash of the secret [0], which is not zero. The bridge consumes all deposits with that secret.
  bytes32 private constant DEPOSIT_SECRET_HASH = 0x1f8eff65d91ed781c2e7a28a2ff99b7f7506b7293121b5ffcf3cd339c84d2250;

  /// @notice The token that the portal keeps
  IERC20 public immutable TOKEN;
  /// @notice The only account that exits pay
  address public immutable RECIPIENT;
  /// @notice The only account that can set the bridge
  address public immutable INITIALIZER;
  /// @notice The version of the rollup
  uint256 public immutable VERSION;
  /// @notice The Inbox of the rollup
  IAztecInbox public immutable INBOX;
  /// @notice The Outbox of the rollup
  IAztecOutbox public immutable OUTBOX;

  /// @notice The bridge on L2, or zero before it is set
  bytes32 public l2Bridge;

  event Initialized(bytes32 l2Bridge);
  event Deposited(uint256 amount, bytes32 messageHash, uint256 messageIndex);
  event Exited(bytes32 indexed exitId, address indexed caller, uint256 amount);

  error RelayTestPortal__InvalidConfig();
  error RelayTestPortal__NotInitializer(address caller);
  error RelayTestPortal__InvalidBridge(bytes32 l2Bridge);
  error RelayTestPortal__AlreadyInitialized();
  error RelayTestPortal__NotInitialized();
  error RelayTestPortal__InvalidAmount(uint256 amount);
  error RelayTestPortal__ExpectedOneWitness(uint256 count);

  /**
   * @param _token - The token to keep
   * @param _recipient - Who gets the tokens of every exit
   * @param _initializer - Who can set the bridge. The deployer may be a contract that anyone can call.
   * @param _rollup - The rollup of the bridge
   */
  constructor(IERC20 _token, address _recipient, address _initializer, IAztecRollup _rollup) {
    require(
      address(_token) != address(0) && _recipient != address(0) && _recipient != address(this)
        && _initializer != address(0),
      RelayTestPortal__InvalidConfig()
    );
    TOKEN = _token;
    RECIPIENT = _recipient;
    INITIALIZER = _initializer;
    VERSION = _rollup.getVersion();
    INBOX = _rollup.getInbox();
    OUTBOX = _rollup.getOutbox();
  }

  /// @notice Sets the bridge, for good
  function initialize(bytes32 _l2Bridge) external {
    require(msg.sender == INITIALIZER, RelayTestPortal__NotInitializer(msg.sender));
    require(l2Bridge == 0, RelayTestPortal__AlreadyInitialized());
    require(_l2Bridge != 0 && uint256(_l2Bridge) < Constants.P, RelayTestPortal__InvalidBridge(_l2Bridge));
    l2Bridge = _l2Bridge;
    emit Initialized(_l2Bridge);
  }

  /**
   * @notice Takes tokens from the caller, and sends the message with which the bridge mints them to its operator
   * @param _amount - How many tokens
   */
  function deposit(uint256 _amount) external {
    DataStructures.L2Actor memory bridge = getBridge();
    require(_amount > 0 && _amount <= type(uint128).max, RelayTestPortal__InvalidAmount(_amount));
    TOKEN.safeTransferFrom(msg.sender, address(this), _amount);
    (bytes32 messageHash, uint256 messageIndex) =
      INBOX.sendL2Message(bridge, computeDepositContent(_amount), DEPOSIT_SECRET_HASH);
    // The token and the Inbox are fixed, and neither calls back.
    // forge-lint: disable-next-line(reentrancy-events)
    emit Deposited(_amount, messageHash, messageIndex);
  }

  /**
   * @notice Releases the tokens of an exit to the recipient, whoever calls it
   * @param _exitId - Tells apart the exits of the bridge
   * @param _amount - How many tokens the exit burned on L2
   * @param _witnesses - Just the one of the message of the exit
   */
  function exit(bytes32 _exitId, uint256 _amount, OutboxWitness[] calldata _witnesses) external {
    DataStructures.L2Actor memory bridge = getBridge();
    require(_witnesses.length == 1, RelayTestPortal__ExpectedOneWitness(_witnesses.length));
    OutboxWitness calldata witness = _witnesses[0];
    // The Outbox accepts each message only once.
    OUTBOX.consume(
      DataStructures.L2ToL1Msg({
        sender: bridge,
        recipient: DataStructures.L1Actor({actor: address(this), chainId: block.chainid}),
        content: computeExitContent(_exitId, _amount)
      }),
      witness.epoch,
      witness.numCheckpointsInEpoch,
      witness.leafIndex,
      witness.path
    );
    // forge-lint: disable-next-line(reentrancy-events)
    emit Exited(_exitId, msg.sender, _amount);
    TOKEN.safeTransfer(RECIPIENT, _amount);
  }

  /// @notice Returns the content of the message that a deposit sends to the bridge
  function computeDepositContent(uint256 _amount) public pure returns (bytes32) {
    return Hash.sha256ToField(abi.encodeWithSignature("mint_to_private(uint256)", _amount));
  }

  /// @notice Returns the content of the message that the bridge sends for an exit
  function computeExitContent(bytes32 _exitId, uint256 _amount) public pure returns (bytes32) {
    return Hash.sha256ToField(abi.encodeWithSignature("exit(bytes32,uint256)", _exitId, _amount));
  }

  function getBridge() private view returns (DataStructures.L2Actor memory) {
    require(l2Bridge != 0, RelayTestPortal__NotInitialized());
    return DataStructures.L2Actor({actor: l2Bridge, version: VERSION});
  }
}
