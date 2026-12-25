// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IAztecOutbox} from "@aztec-node/relay/interfaces/IAztecOutbox.sol";
import {IAztecRollup} from "@aztec-node/relay/interfaces/IAztecRollup.sol";
import {IRelayExecutor, RelayCall} from "@aztec-node/relay/interfaces/IRelayExecutor.sol";
import {IRelayExecutorMetadata} from "@aztec-node/relay/interfaces/IRelayExecutorMetadata.sol";
import {CallDescriptor, RelayCallLib} from "@aztec-node/relay/libraries/RelayCallLib.sol";
import {GasPrices, OverheadParams, RelayGasLib} from "@aztec-node/relay/libraries/RelayGasLib.sol";
import {RelayRequestLib, RelayTerms} from "@aztec-node/relay/libraries/RelayRequestLib.sol";
import {REQUIRE_PROVEN_FLAG, RelayRequest, RESOLVED_ARGS_FLAG, WITNESSES_FLAG} from "@aztec-node/relay/RelayTypes.sol";
import {Constants} from "@aztec/core/libraries/ConstantsGen.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {Math} from "@oz/utils/math/Math.sol";

/**
 * @title RelayExecutor
 * @author Aztec Labs
 * @notice Executes the calls of relay requests, once each, and keeps for good a receipt of what to pay for their gas
 * @dev It has no owner, and makes any call that it is asked for. So it must never hold funds or have any permission,
 * since anyone could use them. It only knows if a request was made on L2 if the request asks to check that,
 * but the vault always does before it pays. Requests that expose their context to the target are not supported yet.
 */
contract RelayExecutor is IRelayExecutor, IRelayExecutorMetadata {
  struct Receipt {
    address payee;
    uint96 gasPayment;
  }

  /// @dev A request that passed all checks
  struct Execution {
    bytes32 requestId;
    RelayTerms terms;
    address target;
    uint256 targetGas;
    bytes targetCall;
    uint256 ethPerFeeAsset;
  }

  uint256 private constant PAYLOAD_HASH_BITS = 248;

  /// @dev Bound on the gas between the check of the gas left and the start of the target, besides what the target gets.
  /// Most of it is for a target that delegates to the code of another account, which can be cold.
  uint256 private constant CALL_GAS = 5000;
  /// @dev Bound on the gas from the end of the target call to the end of the execution. Writing the receipt takes most
  /// of it, and costs several times more after Amsterdam.
  uint256 private constant FINISH_GAS = 150_000;

  uint256 private constant MAX_REVERT_DATA_LENGTH = 256;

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

  bool private transient isExecuting;

  error RelayExecutor__InvalidRollup(address rollup);
  error RelayExecutor__InvalidVault();
  error RelayExecutor__InvalidLedger(bytes32 ledger);
  error RelayExecutor__AlreadyExecuting();
  error RelayExecutor__AlreadyExecuted(bytes32 requestId);
  error RelayExecutor__NonCanonicalField(bytes32 value);
  error RelayExecutor__InvalidPayloadHash(bytes32 payloadHash);
  error RelayExecutor__PayloadHashMismatch(bytes32 expected, bytes32 actual);
  error RelayExecutor__WrongAuthority(uint16 authorityId);
  error RelayExecutor__DeadlinePassed(uint40 deadline);
  error RelayExecutor__InvalidPayee(address payee);
  error RelayExecutor__InvalidTarget(address target);
  error RelayExecutor__UnsupportedFlags(uint8 flags);
  error RelayExecutor__UnexpectedRequestWitness();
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
    uint256 gasAtStart = gasleft();
    require(!isExecuting, RelayExecutor__AlreadyExecuting());
    isExecuting = true;

    Execution memory execution = prepare(_relayCall, _payee);

    // Two sections, so that rules that return gas during a call could not pay for the work before it. The ones of
    // Amsterdam only return it to a contract that paid for new storage, and this one writes none before the call.
    uint256 gasBeforeCall = gasleft();
    callTarget(execution);
    uint256 measuredGas = RelayGasLib.computeSectionGas(gasBeforeCall, gasleft())
      + RelayGasLib.computeSectionGas(gasAtStart, gasBeforeCall);

    storeReceipt(execution, _relayCall.request.app, _payee, measuredGas);
    isExecuting = false;
  }

  /// @inheritdoc IRelayExecutor
  function getReceipt(bytes32 _requestId)
    external
    view
    override(IRelayExecutor)
    returns (address payee, uint96 gasPayment)
  {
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
    requireSupportedFlags(_flags);
    uint256 maxOverheadGas = RelayGasLib.computeMaxOverheadGas(
      OverheadParams({
        maxArgsLen: _maxArgsLen, fixedArgsLength: _fixedArgsLength, flags: _flags, messageCount: _messageCount
      })
    );
    // The library bounds all the inputs, so that the result always fits.
    // forge-lint: disable-next-line(unsafe-typecast)
    return uint32(maxOverheadGas);
  }

  /// @dev The gas that this takes is not measured, so it is part of RelayGasCoefficients.UNMEASURED_GAS
  function storeReceipt(Execution memory _execution, bytes32 _app, address _payee, uint256 _measuredGas) private {
    uint32 reimbursableGas =
      RelayGasLib.computeReimbursableGas(_execution.terms.maxTotalGasLimit, msg.data.length, _measuredGas);
    uint96 gasPayment = RelayGasLib.computeGasPayment(
      reimbursableGas,
      GasPrices({
        gasPrice: tx.gasprice,
        baseFee: block.basefee,
        ethPerFeeAsset: _execution.ethPerFeeAsset,
        maxAztecPerGas: _execution.terms.maxAztecPerGas,
        maxPriorityAztecPerGas: _execution.terms.maxPriorityAztecPerGas
      })
    );
    receipts[_execution.requestId] = Receipt({payee: _payee, gasPayment: gasPayment});
    // Nothing can enter this contract during the call, except to read.
    // forge-lint: disable-next-line(reentrancy-events)
    emit CallExecuted(_execution.requestId, _app, msg.sender, _payee, reimbursableGas, gasPayment);
  }

  /// @dev Gives the target exactly its gas, or reverts. Ignores what the target returns, so that it cannot make this
  /// contract pay for a copy of it.
  function callTarget(Execution memory _execution) private {
    address target = _execution.target;
    uint256 targetGas = _execution.targetGas;
    bytes memory targetCall = _execution.targetCall;

    requireGasFor(targetGas);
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
  function prepare(RelayCall calldata _relayCall, address _payee) private view returns (Execution memory execution) {
    RelayCallLib.requireCanonicalCalldata();
    RelayRequest calldata request = _relayCall.request;
    RelayTerms memory terms = checkRequest(request);
    require(_payee != address(0) && _payee != VAULT, RelayExecutor__InvalidPayee(_payee));

    // Early, since losing the race against another relayer is the most common reason to revert.
    execution.requestId = RelayRequestLib.computeRequestId(DOMAIN, request);
    require(receipts[execution.requestId].payee == address(0), RelayExecutor__AlreadyExecuted(execution.requestId));

    CallDescriptor memory descriptor = RelayCallLib.unpackDescriptor(_relayCall.descriptor);
    requireSupportedFlags(descriptor.flags);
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
    if (requiresProven) {
      RelayCallLib.requireValidRequestWitness(_relayCall.requestWitness);
    } else {
      require(_relayCall.requestWitness.length == 0, RelayExecutor__UnexpectedRequestWitness());
    }
    // It has to be checked again before the call, but there is no point in going on without it.
    requireGasFor(execution.targetGas);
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
  function requireGasFor(uint256 _targetGas) private view {
    uint256 requiredGas = _targetGas + CALL_GAS + Math.max(Math.ceilDiv(_targetGas, 63), FINISH_GAS);
    uint256 availableGas = gasleft();
    require(availableGas >= requiredGas, RelayExecutor__InsufficientGas(availableGas, requiredGas));
  }

  function requireSupportedFlags(uint8 _flags) private pure {
    uint256 supported = WITNESSES_FLAG | RESOLVED_ARGS_FLAG | REQUIRE_PROVEN_FLAG;
    require(_flags & ~supported == 0, RelayExecutor__UnsupportedFlags(_flags));
  }

  function isCanonicalField(bytes32 _value) private pure returns (bool) {
    return uint256(_value) < Constants.P;
  }
}
