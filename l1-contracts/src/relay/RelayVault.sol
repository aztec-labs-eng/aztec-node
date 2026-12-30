// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IAztecInbox} from "@aztec-node/relay/interfaces/IAztecInbox.sol";
import {IAztecOutbox} from "@aztec-node/relay/interfaces/IAztecOutbox.sol";
import {IAztecRollup} from "@aztec-node/relay/interfaces/IAztecRollup.sol";
import {IRelayExecutor} from "@aztec-node/relay/interfaces/IRelayExecutor.sol";
import {IRelayExecutorMetadata} from "@aztec-node/relay/interfaces/IRelayExecutorMetadata.sol";
import {IRelayVault, RelayTipKind, Settlement} from "@aztec-node/relay/interfaces/IRelayVault.sol";
import {FeePolicy, FeeSchedule, FeeScheduleLib} from "@aztec-node/relay/libraries/FeeScheduleLib.sol";
import {OffsetBalance, OffsetBalanceLib} from "@aztec-node/relay/libraries/OffsetBalanceLib.sol";
import {ProofObservationLib, ProofObservations} from "@aztec-node/relay/libraries/ProofObservationLib.sol";
import {RelayRequestLib, RelayTerms} from "@aztec-node/relay/libraries/RelayRequestLib.sol";
import {RelayWithdrawalLib} from "@aztec-node/relay/libraries/RelayWithdrawalLib.sol";
import {OutboxWitness, RelayRequest} from "@aztec-node/relay/RelayTypes.sol";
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
 * @dev Its token balance covers what the ledger holds or has reserved, the withdrawals that are not paid yet, the
 * credits on their way to L2, the pending credits and the claimable balances. That assumes a token that transfers exact
 * amounts, as AZTEC does.
 */
contract RelayVault is IRelayVault {
  using SafeERC20 for IERC20;
  using FeeScheduleLib for FeeSchedule;
  using OffsetBalanceLib for OffsetBalance;
  using ProofObservationLib for ProofObservations;

  /// @dev A transfer to make at the end of a settlement
  struct Payment {
    address payee;
    uint256 amount;
  }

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
  /// @notice The domain of the withdrawal IDs, which covers the same values
  bytes32 public immutable WITHDRAWAL_DOMAIN;
  address private immutable INITIAL_EXECUTOR;

  mapping(bytes32 app => OffsetBalance balance) private credits;
  mapping(address beneficiary => OffsetBalance balance) private claims;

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
  error RelayVault__OutcomePending(bytes32 requestId, uint40 deadline);
  error RelayVault__InvalidReceipt(bytes32 requestId, address payee, uint96 gasPayment);
  error RelayVault__InvalidWitnessCount(uint256 count);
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
    WITHDRAWAL_DOMAIN = RelayWithdrawalLib.computeDomain(block.chainid, version, _ledger, address(this));

    registerExecutor(0, _executor);
    INITIAL_EXECUTOR = _executor;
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
    OffsetBalance storage balance = credits[_app];
    uint256 pending = balance.get();
    require(pending > 0, RelayVault__NoPendingCredits(_app));
    uint256 amount = Math.min(pending, type(uint128).max);
    balance.sub(amount);
    // forge-lint: disable-next-line(unsafe-typecast)
    sendCredit(_app, address(0), uint128(amount));
  }

  /// @inheritdoc IRelayVault
  function settle(Settlement[] calldata _items) external override(IRelayVault) {
    uint256 length = _items.length;
    if (length == 1) {
      (address payee, uint256 amount) = settleRequest(_items[0]);
      if (amount > 0) {
        IERC20(AZTEC).safeTransfer(payee, amount);
      }
      return;
    }

    Payment[] memory payments = new Payment[](length);
    uint256 count = 0;
    for (uint256 i = 0; i < length; i++) {
      (address payee, uint256 amount) = settleRequest(_items[i]);
      if (amount == 0) {
        continue;
      }
      if (count > 0 && payments[count - 1].payee == payee) {
        payments[count - 1].amount += amount;
      } else {
        payments[count++] = Payment({payee: payee, amount: amount});
      }
    }
    // Only once all the requests are settled, so that no tokens move while the balances are changing.
    for (uint256 i = 0; i < count; i++) {
      IERC20(AZTEC).safeTransfer(payments[i].payee, payments[i].amount);
    }
  }

  /// @inheritdoc IRelayVault
  function collect(address _beneficiary) external override(IRelayVault) {
    OffsetBalance storage balance = claims[_beneficiary];
    uint256 amount = balance.get();
    if (amount == 0) {
      return;
    }
    balance.sub(amount);
    emit Collected(_beneficiary, amount);
    IERC20(AZTEC).safeTransfer(_beneficiary, amount);
  }

  /// @inheritdoc IRelayVault
  function finalizeWithdrawal(
    bytes32 _app,
    bytes32 _salt,
    uint128 _amount,
    address _recipient,
    OutboxWitness[] calldata _witnesses
  ) external override(IRelayVault) {
    require(_witnesses.length == 1, RelayVault__InvalidWitnessCount(_witnesses.length));
    bytes32 withdrawalId = RelayWithdrawalLib.computeWithdrawalId(WITHDRAWAL_DOMAIN, _app, _salt, _amount, _recipient);
    // Only this tells that the ledger authorized these values, and that it was not paid before.
    consumeMessage(withdrawalId, _witnesses[0]);
    // The Outbox calls nobody.
    // forge-lint: disable-next-line(reentrancy-events)
    emit WithdrawalFinalized(withdrawalId, _app, _recipient, _amount);
    IERC20(AZTEC).safeTransfer(_recipient, _amount);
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
  function pendingCredits(bytes32 _app) external view override(IRelayVault) returns (uint256) {
    return credits[_app].get();
  }

  /// @inheritdoc IRelayVault
  function claimable(address _beneficiary) external view override(IRelayVault) returns (uint256) {
    return claims[_beneficiary].get();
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

  /**
   * @dev Splits what the ledger reserved for a request between the relayer, the prover, the protocol and the app
   * @return payee - The account to pay for the execution, or zero if there is none
   * @return payment - What to pay it now. All other shares are already in the balances of this contract.
   */
  function settleRequest(Settlement calldata _item) private returns (address payee, uint256 payment) {
    RelayRequest calldata request = _item.request;
    RelayTerms memory terms = RelayRequestLib.unpackTerms(request);
    bytes32 requestId = RelayRequestLib.computeRequestId(DOMAIN, request);
    // First, since only this tells that the request and its witness are authentic, and that it was not settled before.
    consumeMessage(requestId, _item.paymentWitness);

    uint256 maxGasPayment = uint256(terms.maxTotalGasLimit) * terms.maxAztecPerGas;
    uint256 unused = maxGasPayment + terms.relayTip + terms.latencyTip;

    uint96 gasPayment = 0;
    uint80 netRelayTip = 0;
    // A request without a payload only rewards a proof. The ledger reserves nothing else for it, so no executor counts.
    if (request.payloadHash != 0) {
      (payee, gasPayment) = readReceipt(requestId, terms, maxGasPayment);
    }
    if (payee != address(0)) {
      unused -= uint256(gasPayment) + terms.relayTip;
      netRelayTip = chargeFee(requestId, RelayTipKind.Relay, terms.relayTip, terms.deadline);
      payment = uint256(gasPayment) + netRelayTip;
    }

    address prover = resolveProver(terms, _item.paymentWitness);
    if (prover != address(0)) {
      unused -= terms.latencyTip;
      uint80 netTip = chargeFee(requestId, RelayTipKind.Latency, terms.latencyTip, terms.latencyDeadline);
      claims[prover].add(netTip);
      emit LatencyTipAccrued(requestId, prover, netTip);
    }

    credits[request.app].add(unused);
    // The largest reservation has 97 bits.
    // forge-lint: disable-next-line(unsafe-typecast)
    emit RequestSettled(requestId, request.app, payee, gasPayment, netRelayTip, uint128(unused));
  }

  /// @dev Reverts if the ledger did not send a message with the ID of a request or withdrawal, or if it was consumed
  function consumeMessage(bytes32 _id, OutboxWitness calldata _witness) private {
    IAztecOutbox(OUTBOX)
      .consume(
        RelayRequestLib.buildRequestMessage(block.chainid, VERSION, LEDGER, address(this), _id),
        _witness.epoch,
        _witness.numCheckpointsInEpoch,
        _witness.leafIndex,
        _witness.path
      );
  }

  /// @dev Returns who earned the latency tip, or zero if nobody did and nobody can any more
  function resolveProver(RelayTerms memory _terms, OutboxWitness calldata _witness) private returns (address) {
    if (_terms.latencyTip == 0) {
      return address(0);
    }
    address prover =
      observations.resolveProver(IAztecRollup(ROLLUP), IAztecOutbox(OUTBOX), _witness, _terms.latencyDeadline);
    // A proof can name any address, and this contract could not collect a tip.
    return prover == address(this) ? address(0) : prover;
  }

  /// @dev Takes the protocol fee of an earned tip, and returns the rest
  function chargeFee(bytes32 _requestId, RelayTipKind _kind, uint80 _tip, uint40 _deadline) private returns (uint80) {
    FeePolicy memory policy = feeSchedule.getPolicy(_deadline);
    // At most the tip, since the share is at most 100%.
    // forge-lint: disable-next-line(unsafe-typecast)
    uint80 fee = uint80(uint256(_tip) * policy.bps / FeeScheduleLib.MAX_BPS);
    if (fee > 0) {
      claims[policy.recipient].add(fee);
      emit ProtocolFeeAccrued(_requestId, _kind, policy.recipient, fee);
    }
    return _tip - fee;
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

  /**
   * @dev Returns the outcome of a request with an execution: its receipt, or zeros if it can no longer be executed.
   * Reverts if it still can, and if the read fails or makes no sense, since then it may have a receipt.
   */
  function readReceipt(bytes32 _requestId, RelayTerms memory _terms, uint256 _maxGasPayment)
    private
    view
    returns (address payee, uint96 gasPayment)
  {
    address executor = _terms.executionAuthorityId == 0 ? INITIAL_EXECUTOR : executors[_terms.executionAuthorityId];
    if (executor != address(0)) {
      // Never catch a failure here. It could be for lack of gas, which the caller chooses.
      (payee, gasPayment) = IRelayExecutor(executor).getReceipt(_requestId);
      if (payee != address(0) || gasPayment != 0) {
        require(
          payee != address(0) && payee != address(this) && gasPayment <= _maxGasPayment,
          RelayVault__InvalidReceipt(_requestId, payee, gasPayment)
        );
        return (payee, gasPayment);
      }
    }
    // Executors accept requests until their deadline, that second included.
    // forge-lint: disable-next-line(block-timestamp)
    require(block.timestamp > _terms.deadline, RelayVault__OutcomePending(_requestId, _terms.deadline));
  }

  /// @dev Whether a word can be the address of a contract on L2, which is a field element
  function isL2Address(bytes32 _value) private pure returns (bool) {
    return _value != 0 && uint256(_value) <= Constants.MAX_FIELD_VALUE;
  }
}
