// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IAztecInbox} from "@aztec-node/relay/interfaces/IAztecInbox.sol";
import {IAztecOutbox} from "@aztec-node/relay/interfaces/IAztecOutbox.sol";
import {IAztecRollup} from "@aztec-node/relay/interfaces/IAztecRollup.sol";
import {IRelayExecutor} from "@aztec-node/relay/interfaces/IRelayExecutor.sol";
import {IRelayExecutorMetadata} from "@aztec-node/relay/interfaces/IRelayExecutorMetadata.sol";
import {IRelayVault} from "@aztec-node/relay/interfaces/IRelayVault.sol";
import {FeePolicy, FeeSchedule, FeeScheduleLib} from "@aztec-node/relay/libraries/FeeScheduleLib.sol";
import {ProofObservationLib, ProofObservations} from "@aztec-node/relay/libraries/ProofObservationLib.sol";
import {RelayRequestLib} from "@aztec-node/relay/libraries/RelayRequestLib.sol";
import {Constants} from "@aztec/core/libraries/ConstantsGen.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {DataStructures} from "@aztec/core/libraries/DataStructures.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@oz/utils/math/Math.sol";

/**
 * @title RelayVault
 * @author Aztec Labs
 * @notice Holds the AZTEC with which apps pay for relay requests. The ledger on L2 keeps the balance of each app.
 * @dev Its token balance covers what the ledger holds or has reserved, the credits on their way to L2, the pending
 * credits and the claimable balances. That assumes a token that transfers exact amounts, as AZTEC does.
 *
 * Not finished: it has no `settle`, and no way to withdraw from L2. It is abstract because of that, since deposits to a
 * deployed copy would be lost.
 */
abstract contract RelayVault is IRelayVault {
  using SafeERC20 for IERC20;
  using FeeScheduleLib for FeeSchedule;
  using ProofObservationLib for ProofObservations;

  /// @dev The protocol's hash of the secret [0], which is not zero. The secret is public, so that anyone can deliver a
  /// credit on L2.
  bytes32 private constant CREDIT_SECRET_HASH = 0x1f8eff65d91ed781c2e7a28a2ff99b7f7506b7293121b5ffcf3cd339c84d2250;

  // Read once, at deployment. Later changes of the rollup or of the chain ID do not affect them.
  address public immutable override(IRelayVault) ROLLUP;
  uint256 public immutable override(IRelayVault) VERSION;
  bytes32 public immutable override(IRelayVault) LEDGER;
  address public immutable override(IRelayVault) INBOX;
  address public immutable override(IRelayVault) OUTBOX;
  address public immutable override(IRelayVault) AZTEC;
  address public immutable override(IRelayVault) GOVERNANCE;
  /// @notice The domain of the request IDs. It covers the L1 chain, the rollup version, the ledger and this contract.
  bytes32 public immutable DOMAIN;

  mapping(bytes32 app => uint256 amount) public override(IRelayVault) pendingCredits;
  mapping(address beneficiary => uint256 amount) public override(IRelayVault) claimable;

  mapping(uint16 id => address executor) private executors;
  FeeSchedule private feeSchedule;
  ProofObservations private observations;

  error RelayVault__InvalidLedger(bytes32 ledger);
  error RelayVault__InvalidGovernance();
  error RelayVault__UnsupportedRollup(uint256 version, uint256 epochDuration);
  error RelayVault__OnlyGovernance(address caller);
  error RelayVault__InvalidApp(bytes32 app);
  error RelayVault__InvalidAmount(uint256 amount);
  error RelayVault__NoPendingCredits(bytes32 app);
  error RelayVault__AuthorityAlreadyRegistered(uint16 id, address executor);
  error RelayVault__InvalidExecutor(address executor);
  error RelayVault__ExecutorMismatch(uint16 id, address executor);
  error RelayVault__UnexpectedReceipt(address executor);

  modifier onlyGovernance() {
    require(msg.sender == GOVERNANCE, RelayVault__OnlyGovernance(msg.sender));
    _;
  }

  /**
   * @param _rollup - The rollup that the requests come from
   * @param _ledger - The address of the ledger on L2. It depends on the address of this contract.
   * @param _governance - The account that can register executors and schedule fees
   * @param _executor - The executor with ID zero, already deployed for the address of this contract
   */
  constructor(IAztecRollup _rollup, bytes32 _ledger, address _governance, address _executor) {
    require(isL2Address(_ledger), RelayVault__InvalidLedger(_ledger));
    require(_governance != address(0), RelayVault__InvalidGovernance());
    uint256 version = _rollup.getVersion();
    uint256 epochDuration = _rollup.getEpochDuration();
    // Longer epochs would have checkpoints whose proofs cannot be observed.
    require(
      version <= type(uint32).max && epochDuration > 0 && epochDuration <= Constants.MAX_CHECKPOINTS_PER_EPOCH,
      RelayVault__UnsupportedRollup(version, epochDuration)
    );

    ROLLUP = address(_rollup);
    VERSION = version;
    LEDGER = _ledger;
    INBOX = address(_rollup.getInbox());
    OUTBOX = address(_rollup.getOutbox());
    AZTEC = address(_rollup.getFeeAsset());
    GOVERNANCE = _governance;
    DOMAIN = RelayRequestLib.computeDomain(block.chainid, version, _ledger, address(this));

    registerExecutor(0, _executor);
  }

  /// @inheritdoc IRelayVault
  function deposit(bytes32 _app, uint256 _amount) external override(IRelayVault) {
    require(isL2Address(_app), RelayVault__InvalidApp(_app));
    require(_amount > 0 && _amount <= type(uint128).max, RelayVault__InvalidAmount(_amount));
    IERC20(AZTEC).safeTransferFrom(msg.sender, address(this), _amount);
    // Checked above.
    // forge-lint: disable-next-line(unsafe-typecast)
    sendCredit(_app, msg.sender, uint128(_amount));
  }

  /// @inheritdoc IRelayVault
  function pushCredits(bytes32 _app) external override(IRelayVault) {
    uint256 pending = pendingCredits[_app];
    require(pending > 0, RelayVault__NoPendingCredits(_app));
    uint256 amount = Math.min(pending, type(uint128).max);
    pendingCredits[_app] = pending - amount;
    // forge-lint: disable-next-line(unsafe-typecast)
    sendCredit(_app, address(0), uint128(amount));
  }

  /// @inheritdoc IRelayVault
  function collect(address _beneficiary) external override(IRelayVault) {
    uint256 amount = claimable[_beneficiary];
    if (amount == 0) {
      return;
    }
    claimable[_beneficiary] = 0;
    emit Collected(_beneficiary, amount);
    IERC20(AZTEC).safeTransfer(_beneficiary, amount);
  }

  /// @inheritdoc IRelayVault
  function recordProvenCheckpoint() external override(IRelayVault) {
    observations.recordProvenCheckpoint(IAztecRollup(ROLLUP), IAztecOutbox(OUTBOX), 0);
  }

  /// @inheritdoc IRelayVault
  function recordProvenCheckpoint(uint8 _checkpointCount) external override(IRelayVault) {
    observations.recordProvenCheckpoint(IAztecRollup(ROLLUP), IAztecOutbox(OUTBOX), _checkpointCount);
  }

  /// @inheritdoc IRelayVault
  function registerExecutionAuthority(uint16 _id, address _executor) external override(IRelayVault) onlyGovernance {
    registerExecutor(_id, _executor);
  }

  /// @inheritdoc IRelayVault
  function scheduleFeePolicy(uint40 _effectiveAt, uint16 _bps, address _recipient)
    external
    override(IRelayVault)
    onlyGovernance
  {
    feeSchedule.append(FeePolicy({effectiveAt: _effectiveAt, bps: _bps, recipient: _recipient}));
    emit FeePolicyScheduled(_effectiveAt, _bps, _recipient);
  }

  /// @inheritdoc IRelayVault
  function getExecutionAuthority(uint16 _id) external view override(IRelayVault) returns (address) {
    return executors[_id];
  }

  /// @inheritdoc IRelayVault
  function getFeePolicy(uint40 _deadline)
    external
    view
    override(IRelayVault)
    returns (uint40 effectiveAt, uint16 bps, address recipient)
  {
    FeePolicy memory policy = feeSchedule.getPolicy(_deadline);
    return (policy.effectiveAt, policy.bps, policy.recipient);
  }

  /// @inheritdoc IRelayVault
  function getProofObservation(uint256 _epoch, uint256 _index)
    external
    view
    override(IRelayVault)
    returns (uint256 checkpointNumber, uint40 observedAt)
  {
    return observations.getObservation(_epoch, _index);
  }

  /// @dev Tells the ledger to credit an app. The tokens must be in this contract already, and in no other balance.
  function sendCredit(bytes32 _app, address _depositor, uint128 _amount) private {
    (bytes32 messageHash, uint256 messageIndex) = IAztecInbox(INBOX)
      .sendL2Message(
        DataStructures.L2Actor({actor: LEDGER, version: VERSION}),
        Hash.sha256ToField(abi.encode(_app, uint256(_amount))),
        CREDIT_SECRET_HASH
      );
    // The event needs what the Inbox returns, and the Inbox calls nobody.
    // forge-lint: disable-next-line(reentrancy-events)
    emit CreditSent(_app, _depositor, messageHash, _amount, messageIndex);
  }

  /// @dev These checks only catch mistakes. An executor can answer them with anything. It can never be the governance,
  /// since it makes any call that it is asked for.
  function registerExecutor(uint16 _id, address _executor) private {
    require(executors[_id] == address(0), RelayVault__AuthorityAlreadyRegistered(_id, executors[_id]));
    require(
      _executor.code.length > 0 && _executor != address(this) && _executor != ROLLUP && _executor != INBOX
        && _executor != OUTBOX && _executor != AZTEC && _executor != GOVERNANCE,
      RelayVault__InvalidExecutor(_executor)
    );
    IRelayExecutorMetadata metadata = IRelayExecutorMetadata(_executor);
    require(
      metadata.AUTHORITY_ID() == _id && metadata.DOMAIN() == DOMAIN && metadata.ROLLUP() == ROLLUP
        && metadata.VAULT() == address(this),
      RelayVault__ExecutorMismatch(_id, _executor)
    );
    (address payee, uint96 gasPayment) = IRelayExecutor(_executor).getReceipt(0);
    require(payee == address(0) && gasPayment == 0, RelayVault__UnexpectedReceipt(_executor));

    executors[_id] = _executor;
    emit ExecutionAuthorityRegistered(_id, _executor);
  }

  /// @dev Whether a word can be the address of a contract on L2, which is a field element
  function isL2Address(bytes32 _value) private pure returns (bool) {
    return _value != 0 && uint256(_value) <= Constants.MAX_FIELD_VALUE;
  }
}
