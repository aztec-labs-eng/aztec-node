// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IAztecOutbox} from "@aztec-node/relay/interfaces/IAztecOutbox.sol";
import {IAztecRollup} from "@aztec-node/relay/interfaces/IAztecRollup.sol";
import {IRelayExecutor, RelayCall} from "@aztec-node/relay/interfaces/IRelayExecutor.sol";
import {IRelayExecutorMetadata} from "@aztec-node/relay/interfaces/IRelayExecutorMetadata.sol";
import {IRelayVault, Settlement} from "@aztec-node/relay/interfaces/IRelayVault.sol";
import {CallDescriptor, RelayCallLib} from "@aztec-node/relay/libraries/RelayCallLib.sol";
import {RelayGasCoefficients} from "@aztec-node/relay/libraries/RelayGasCoefficients.sol";
import {GasPrices, OverheadParams, RelayGasLib} from "@aztec-node/relay/libraries/RelayGasLib.sol";
import {RelayRequestLib, RelayTerms} from "@aztec-node/relay/libraries/RelayRequestLib.sol";
import {RelayExecutionContext} from "@aztec-node/relay/RelayExecutionContext.sol";
import {EXPOSE_CONTEXT_FLAG, REQUIRE_PROVEN_FLAG, RelayRequest} from "@aztec-node/relay/RelayTypes.sol";
import {Constants} from "@aztec/core/libraries/ConstantsGen.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {Math} from "@oz/utils/math/Math.sol";

/**
 * @title RelayExecutor
 * @author Aztec Labs
 * @notice Executes the calls of relay requests, once each, and settles or stores a receipt for the vault
 * @dev It has no owner, and makes any call that it is asked for. So it must never hold funds or have any permission,
 * since anyone could use them. It only knows if a request was made on L2 if the request asks to check that,
 * but the vault always does before it pays.
 */
contract RelayExecutor is RelayExecutionContext, IRelayExecutor, IRelayExecutorMetadata {
  struct Receipt {
    address payee;
    uint96 gasPayment;
  }

  /// @dev A request that passed all checks
  struct Execution {
    bytes32 requestId;
    RelayTerms terms;
    address target;
    uint8 flags;
    uint256 targetGas;
    bytes targetCall;
    uint256 ethPerFeeAsset;
  }

  uint256 private constant PAYLOAD_HASH_BITS = 248;

  uint256 private constant MAX_REVERT_DATA_LENGTH = 256;

  /// @dev Together with FINISH_GAS, covers a singleton settlement with a latency tip and cold payment slots.
  uint256 private constant ATOMIC_SETTLE_GAS = 1_000_000;

  /// @inheritdoc IRelayExecutorMetadata
  uint16 public immutable override(IRelayExecutorMetadata) AUTHORITY_ID;
  /// @inheritdoc IRelayExecutorMetadata
  bytes32 public immutable override(IRelayExecutorMetadata) DOMAIN;
  /// @inheritdoc IRelayExecutorMetadata
  address public immutable override(IRelayExecutorMetadata) ROLLUP;
  /// @inheritdoc IRelayExecutorMetadata
  address public immutable override(IRelayExecutorMetadata) VAULT;

  /// @notice The version of the rollup
  uint256 public immutable VERSION;
  /// @notice The Outbox of the rollup
  IAztecOutbox public immutable OUTBOX;
  /// @notice The L2 contract that authorizes payments
  bytes32 public immutable LEDGER;

  mapping(bytes32 requestId => Receipt receipt) private receipts;

  /// @dev Temporary receipt published only while `executeAndSettle` calls into the vault
  bytes32 private transient transientReceiptId;
  address private transient transientReceiptPayee;
  uint96 private transient transientReceiptGasPayment;

  error RelayExecutor__InvalidRollup(address rollup);
  error RelayExecutor__InvalidVault();
  error RelayExecutor__InvalidLedger(bytes32 ledger);
  error RelayExecutor__AlreadyExecuted(bytes32 requestId);
  error RelayExecutor__NonCanonicalField(bytes32 value);
  error RelayExecutor__InvalidPayloadHash(bytes32 payloadHash);
  error RelayExecutor__PayloadHashMismatch(bytes32 expected, bytes32 actual);
  error RelayExecutor__WrongAuthority(uint16 authorityId);
  error RelayExecutor__DeadlinePassed(uint40 deadline);
  error RelayExecutor__InvalidPayee(address payee);
  error RelayExecutor__InvalidTarget(address target);
  error RelayExecutor__UnexpectedRequestWitness();
  error RelayExecutor__SettleRequiresProven();
  error RelayExecutor__TargetArgsTooLong(uint256 length, uint256 maxArgsLen);
  error RelayExecutor__InsufficientGas(uint256 available, uint256 required);

  /**
   * @param _rollup - The rollup that the requests come from
   * @param _ledger - The address of the ledger on L2
   * @param _vault - The address of the vault, which may have no code yet, since it needs to know this contract too
   * @param _authorityId - The ID that the vault will bind to this contract
   */
  constructor(IAztecRollup _rollup, bytes32 _ledger, address _vault, uint16 _authorityId) {
    require(address(_rollup).code.length > 0, RelayExecutor__InvalidRollup(address(_rollup)));
    require(_vault != address(0), RelayExecutor__InvalidVault());
    require(_ledger != 0 && isCanonicalField(_ledger), RelayExecutor__InvalidLedger(_ledger));

    ROLLUP = address(_rollup);
    VERSION = _rollup.getVersion();
    OUTBOX = _rollup.getOutbox();
    LEDGER = _ledger;
    VAULT = _vault;
    AUTHORITY_ID = _authorityId;
    DOMAIN = RelayRequestLib.computeDomain(block.chainid, VERSION, _ledger, _vault);
  }

  /// @inheritdoc IRelayExecutor
  function execute(RelayCall calldata _relayCall, address _payee) external override(IRelayExecutor) {
    run(_relayCall, _payee, false);
  }

  /// @inheritdoc IRelayExecutor
  function executeAndSettle(RelayCall calldata _relayCall, address _payee) external override(IRelayExecutor) {
    run(_relayCall, _payee, true);
  }

  /// @inheritdoc IRelayExecutor
  function getReceipt(bytes32 _requestId)
    external
    view
    override(IRelayExecutor)
    returns (address payee, uint96 gasPayment)
  {
    address transientPayee = transientReceiptPayee;
    if (transientPayee != address(0) && _requestId == transientReceiptId) {
      return (transientPayee, transientReceiptGasPayment);
    }
    Receipt storage receipt = receipts[_requestId];
    return (receipt.payee, receipt.gasPayment);
  }

  /// @inheritdoc IRelayExecutorMetadata
  function getMaxOverheadGas(uint32 _maxArgsLen, uint32 _fixedArgsLength, uint8 _flags, uint8 _messageCount)
    external
    pure
    override(IRelayExecutorMetadata)
    returns (uint32)
  {
    uint256 maxOverheadGas = RelayGasLib.computeMaxOverheadGas(
      OverheadParams({
        maxArgsLen: _maxArgsLen, fixedArgsLength: _fixedArgsLength, flags: _flags, messageCount: _messageCount
      })
    );
    // The library bounds all the inputs, so that the result always fits.
    // forge-lint: disable-next-line(unsafe-typecast)
    return uint32(maxOverheadGas);
  }

  function run(RelayCall calldata _relayCall, address _payee, bool _settle) private {
    uint256 gasAtStart = gasleft();
    lock();

    uint256 finishGas = _settle ? RelayGasCoefficients.FINISH_GAS + ATOMIC_SETTLE_GAS : RelayGasCoefficients.FINISH_GAS;
    Execution memory execution = prepare(_relayCall, _payee, _settle, finishGas);
    bool exposesContext = RelayGasLib.hasFlag(execution.flags, EXPOSE_CONTEXT_FLAG);
    if (exposesContext) {
      bool isProven = RelayGasLib.hasFlag(execution.flags, REQUIRE_PROVEN_FLAG);
      exposeContext(execution.requestId, _relayCall.request, _payee, isProven);
    }

    // Two sections, so that rules that return gas during a call could not pay for the work before it. The ones of
    // Amsterdam only return it to a contract that paid for new storage, and this one writes none before the call.
    uint256 gasBeforeCall = gasleft();
    callTarget(execution, finishGas);
    if (exposesContext) {
      hideContext();
    }
    GasPrices memory prices = GasPrices({
      gasPrice: tx.gasprice,
      baseFee: block.basefee,
      ethPerFeeAsset: execution.ethPerFeeAsset,
      maxAztecPerGas: execution.terms.maxAztecPerGas,
      maxPriorityAztecPerGas: execution.terms.maxPriorityAztecPerGas
    });
    uint256 measuredGas = RelayGasLib.computeSectionGas(gasBeforeCall, gasleft())
      + RelayGasLib.computeSectionGas(gasAtStart, gasBeforeCall);

    // Everything from here to the end of ordinary execution is covered by RelayGasCoefficients.UNMEASURED_GAS.
    (uint32 reimbursableGas, uint96 gasPayment) = computePayment(execution.terms.maxTotalGasLimit, measuredGas, prices);
    if (!_settle) {
      receipts[execution.requestId] = Receipt({payee: _payee, gasPayment: gasPayment});
    }
    // The execution lock covers both the target and settlement.
    // forge-lint: disable-next-line(reentrancy-events)
    emit CallExecuted(execution.requestId, _relayCall.request.app, msg.sender, _payee, reimbursableGas, gasPayment);
    if (_settle) {
      settleInVault(_relayCall, execution.requestId, _payee, gasPayment);
    }
    unlock();
  }

  /// @dev Publishes a temporary receipt in transient storage, settles in the vault, and clears it before returning
  function settleInVault(RelayCall calldata _relayCall, bytes32 _requestId, address _payee, uint96 _gasPayment)
    private
  {
    transientReceiptId = _requestId;
    transientReceiptPayee = _payee;
    transientReceiptGasPayment = _gasPayment;

    Settlement[] memory items = new Settlement[](1);
    items[0] =
      Settlement({request: _relayCall.request, paymentWitness: RelayCallLib.unpackWitness(_relayCall.requestWitness)});
    IRelayVault(VAULT).settle(items);

    transientReceiptId = 0;
    transientReceiptPayee = address(0);
    transientReceiptGasPayment = 0;
  }

  /// @dev Gives the target exactly its gas, or reverts. Ignores what the target returns, so that it cannot make this
  /// contract pay for a copy of it.
  function callTarget(Execution memory _execution, uint256 _finishGas) private {
    address target = _execution.target;
    uint256 targetGas = _execution.targetGas;
    bytes memory targetCall = _execution.targetCall;

    requireGasFor(targetGas, _finishGas);
    bool success;
    assembly ("memory-safe") {
      success := call(targetGas, target, 0, add(targetCall, 32), mload(targetCall), 0, 0)
    }
    if (!success) {
      uint256 length;
      assembly ("memory-safe") {
        length := returndatasize()
      }
      bytes memory revertData = new bytes(Math.min(length, MAX_REVERT_DATA_LENGTH));
      assembly ("memory-safe") {
        returndatacopy(add(revertData, 32), 0, mload(revertData))
      }
      revert TargetCallFailed(revertData);
    }
  }

  /// @dev Runs all checks, from the cheapest to the ones that depend on the length of the calldata
  function prepare(RelayCall calldata _relayCall, address _payee, bool _settle, uint256 _finishGas)
    private
    view
    returns (Execution memory execution)
  {
    RelayCallLib.requireCanonicalCalldata();
    RelayRequest calldata request = _relayCall.request;
    RelayTerms memory terms = checkRequest(request);
    require(_payee != address(0) && _payee != VAULT, RelayExecutor__InvalidPayee(_payee));

    // Early, since losing the race against another relayer is the most common reason to revert.
    execution.requestId = RelayRequestLib.computeRequestId(DOMAIN, request);
    require(receipts[execution.requestId].payee == address(0), RelayExecutor__AlreadyExecuted(execution.requestId));

    CallDescriptor memory descriptor = RelayCallLib.unpackDescriptor(_relayCall.descriptor);
    execution.targetGas = RelayGasLib.computeTargetGas(
      OverheadParams({
        maxArgsLen: terms.maxArgsLen,
        // It cannot exceed the length of the calldata.
        // forge-lint: disable-next-line(unsafe-typecast)
        fixedArgsLength: uint32(_relayCall.fixedArgs.length),
        flags: descriptor.flags,
        messageCount: descriptor.messageCount
      }),
      terms.maxTotalGasLimit
    );
    bool requiresProven = RelayGasLib.hasFlag(descriptor.flags, REQUIRE_PROVEN_FLAG);
    if (_settle) {
      require(requiresProven, RelayExecutor__SettleRequiresProven());
    }
    if (requiresProven) {
      RelayCallLib.requireValidRequestWitness(_relayCall.requestWitness);
    } else {
      require(_relayCall.requestWitness.length == 0, RelayExecutor__UnexpectedRequestWitness());
    }
    // It has to be checked again before the call, but there is no point in going on without it.
    requireGasFor(execution.targetGas, _finishGas);
    uint256 argsLength = RelayCallLib.computeTargetArgsLength(_relayCall, descriptor);
    require(argsLength <= terms.maxArgsLen, RelayExecutor__TargetArgsTooLong(argsLength, terms.maxArgsLen));
    require(
      descriptor.target != address(this) && descriptor.target.code.length > 0,
      RelayExecutor__InvalidTarget(descriptor.target)
    );

    bytes32 payloadHash = RelayCallLib.computePayloadHash(_relayCall);
    require(payloadHash == request.payloadHash, RelayExecutor__PayloadHashMismatch(request.payloadHash, payloadHash));

    if (requiresProven) {
      // Only the vault can consume the message, when it settles the request.
      bytes32 messageHash = Hash.sha256ToField(
        RelayRequestLib.buildRequestMessage(block.chainid, VERSION, LEDGER, VAULT, execution.requestId)
      );
      RelayCallLib.requireProvenMessage(OUTBOX, messageHash, _relayCall.requestWitness);
    }

    execution.flags = descriptor.flags;
    execution.terms = terms;
    execution.target = descriptor.target;
    execution.targetCall = RelayCallLib.encodeTargetCall(_relayCall, descriptor, argsLength);
    // Read it before the call, so that the target cannot change it.
    execution.ethPerFeeAsset = IAztecRollup(ROLLUP).getEthPerFeeAsset();
  }

  /// @dev The hash functions take any word, so an ID only identifies a request whose values are all in range
  function checkRequest(RelayRequest calldata _request) private view returns (RelayTerms memory terms) {
    require(isCanonicalField(_request.app), RelayExecutor__NonCanonicalField(_request.app));
    require(isCanonicalField(_request.salt), RelayExecutor__NonCanonicalField(_request.salt));
    require(
      _request.payloadHash != 0 && uint256(_request.payloadHash) >> PAYLOAD_HASH_BITS == 0,
      RelayExecutor__InvalidPayloadHash(_request.payloadHash)
    );
    terms = RelayRequestLib.unpackTerms(_request);
    require(terms.executionAuthorityId == AUTHORITY_ID, RelayExecutor__WrongAuthority(terms.executionAuthorityId));
    // The vault only returns the funds after the deadline, so a request cannot be both executed and refunded.
    require(block.timestamp <= terms.deadline, RelayExecutor__DeadlinePassed(terms.deadline));
  }

  /// @dev A call keeps 1/64 of the gas left, and silently gives the target less than asked if the rest is not enough
  function requireGasFor(uint256 _targetGas, uint256 _finishGas) private view {
    uint256 requiredGas =
      _targetGas + RelayGasCoefficients.CALL_GAS + Math.max(Math.ceilDiv(_targetGas, 63), _finishGas);
    uint256 availableGas = gasleft();
    require(availableGas >= requiredGas, RelayExecutor__InsufficientGas(availableGas, requiredGas));
  }

  function computePayment(uint32 _maxTotalGasLimit, uint256 _measuredGas, GasPrices memory _prices)
    private
    pure
    returns (uint32 reimbursableGas, uint96 gasPayment)
  {
    reimbursableGas = RelayGasLib.computeReimbursableGas(_maxTotalGasLimit, msg.data.length, _measuredGas);
    gasPayment = RelayGasLib.computeGasPayment(reimbursableGas, _prices);
  }

  function isCanonicalField(bytes32 _value) private pure returns (bool) {
    return uint256(_value) < Constants.P;
  }
}
