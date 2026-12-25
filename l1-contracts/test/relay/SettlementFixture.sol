// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IRelayVault, Settlement} from "@aztec-node/relay/interfaces/IRelayVault.sol";
import {RelayCall} from "@aztec-node/relay/interfaces/IRelayExecutor.sol";
import {RelayTerms} from "@aztec-node/relay/libraries/RelayRequestLib.sol";
import {OutboxWitness} from "@aztec-node/relay/RelayTypes.sol";
import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";
import {Errors} from "@aztec/core/libraries/Errors.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {Epoch} from "@aztec/core/libraries/TimeLib.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {Vm} from "forge-std/Vm.sol";
import {VaultFixture} from "./VaultFixture.sol";

/// @notice An executor that passes the checks of the vault, and then answers with anything
contract FakeExecutor {
  enum Mode {
    Return,
    Revert,
    TakeAllGas
  }

  uint16 public immutable AUTHORITY_ID;
  bytes32 public immutable DOMAIN;
  address public immutable ROLLUP;
  address public immutable VAULT;

  Mode private mode;
  uint256 private gasToTake;
  mapping(bytes32 requestId => bytes response) private responses;

  constructor(uint16 _id, IRelayVault _vault, bytes32 _domain) {
    AUTHORITY_ID = _id;
    DOMAIN = _domain;
    ROLLUP = _vault.ROLLUP();
    VAULT = address(_vault);
  }

  function setMode(Mode _mode) external {
    mode = _mode;
  }

  function setGasToTake(uint256 _gas) external {
    gasToTake = _gas;
  }

  function setReceipt(bytes32 _requestId, address _payee, uint256 _gasPayment) external {
    responses[_requestId] = abi.encode(_payee, _gasPayment);
  }

  /// @dev The exact data to return for a request
  function setResponse(bytes32 _requestId, bytes calldata _response) external {
    responses[_requestId] = _response;
  }

  function getReceipt(bytes32 _requestId) external view returns (address, uint96) {
    if (_requestId != 0) {
      uint256 gasAtStart = gasleft();
      while (mode == Mode.TakeAllGas || gasAtStart - gasleft() < gasToTake) {}
      require(mode != Mode.Revert, "broken");
      bytes memory response = responses[_requestId];
      if (response.length > 0) {
        assembly {
          return(add(response, 32), mload(response))
        }
      }
    }
    return (address(0), 0);
  }
}

/// @notice A withdrawal that an app requested on L2
struct Withdrawal {
  bytes32 app;
  bytes32 salt;
  uint128 amount;
  address recipient;
}

/// @notice Puts requests and withdrawals in the Outbox, and settles and finalizes them
abstract contract SettlementFixture is VaultFixture {
  /// @dev The authority of the fake executor
  uint16 internal constant FAKE_ID = 1;

  FakeExecutor internal fakeExecutor;

  uint256 private saltCount = 1 << 128;

  function deploySettlement() internal {
    deployVault();
    fakeExecutor = registerFakeExecutor(FAKE_ID);
    // As if apps had deposited it, for the reservations of all requests.
    token.mint(vault, 1e30);
  }

  function registerFakeExecutor(uint16 _id) internal returns (FakeExecutor created) {
    created = new FakeExecutor(_id, relayVault, relayVault.DOMAIN());
    vm.prank(governance);
    relayVault.registerExecutionAuthority(_id, address(created));
  }

  /// @dev Terms with round numbers: a gas budget of 1000, a relay tip of 100, and the fake executor
  function fakeTerms() internal view returns (RelayTerms memory terms) {
    terms.maxTotalGasLimit = 100;
    terms.maxAztecPerGas = 10;
    terms.executionAuthorityId = FAKE_ID;
    terms.relayTip = 100;
    terms.deadline = uint40(block.timestamp + 1 hours);
  }

  /// @dev A request that only the vault can handle, since its payload does not exist
  function makeRequest(bytes32 _app, RelayTerms memory _terms) internal returns (RelayCall memory relayCall) {
    relayCall.request.app = _app;
    relayCall.request.salt = bytes32(++saltCount);
    relayCall.request.payloadHash = bytes32(uint256(0xbeef));
    setTerms(relayCall, _terms);
  }

  /// @dev Puts the message of a request in an epoch of its own, which has a root but no checkpoints
  function prove(RelayCall memory _relayCall) internal returns (Settlement memory) {
    return Settlement({request: _relayCall.request, paymentWitness: proveRequest(_relayCall, 7)});
  }

  function proveWithdrawal(Withdrawal memory _withdrawal) internal returns (OutboxWitness memory) {
    return proveMessage(withdrawalMessageHash(_withdrawal), 7);
  }

  function finalize(Withdrawal memory _withdrawal, OutboxWitness memory _witness) internal {
    relayVault.finalizeWithdrawal(
      _withdrawal.app, _withdrawal.salt, _withdrawal.amount, _withdrawal.recipient, listOf(_witness)
    );
  }

  function encodeFinalize(Withdrawal memory _withdrawal, OutboxWitness[] memory _witnesses)
    internal
    pure
    returns (bytes memory)
  {
    return abi.encodeCall(
      IRelayVault.finalizeWithdrawal,
      (_withdrawal.app, _withdrawal.salt, _withdrawal.amount, _withdrawal.recipient, _witnesses)
    );
  }

  function withdrawalMessageHash(Withdrawal memory _withdrawal) internal view returns (bytes32) {
    return Hash.sha256ToField(ledgerMessage(withdrawalId(_withdrawal)));
  }

  /// @dev Computed here from its definition, and not with the library that the vault uses
  function withdrawalId(Withdrawal memory _withdrawal) internal view returns (bytes32) {
    bytes32 domain = Hash.sha256ToField(
      bytes.concat(
        bytes32("AZTEC_RELAY_WITHDRAWAL_V1"),
        bytes32(block.chainid),
        bytes32(ROLLUP_VERSION),
        LEDGER,
        bytes32(uint256(uint160(vault)))
      )
    );
    return Hash.sha256ToField(
      bytes.concat(
        domain,
        _withdrawal.app,
        _withdrawal.salt,
        bytes32(uint256(_withdrawal.amount)),
        bytes32(uint256(uint160(_withdrawal.recipient)))
      )
    );
  }

  function alreadyConsumed(OutboxWitness memory _witness) internal pure returns (bytes memory) {
    return abi.encodeWithSelector(Errors.Outbox__AlreadyNullified.selector, _witness.epoch, leafIdOf(_witness));
  }

  function isConsumed(OutboxWitness memory _witness) internal view returns (bool) {
    return IOutbox(address(outbox)).hasMessageBeenConsumedAtEpoch(Epoch.wrap(_witness.epoch), leafIdOf(_witness));
  }

  function leafIdOf(OutboxWitness memory _witness) private pure returns (uint256) {
    return (1 << _witness.path.length) + _witness.leafIndex;
  }

  function setReceipt(RelayCall memory _relayCall, address _payee, uint256 _gasPayment) internal {
    fakeExecutor.setReceipt(requestId(_relayCall), _payee, _gasPayment);
  }

  /// @dev A proven request with a receipt
  function makeExecuted(bytes32 _app, address _payee, uint256 _gasPayment) internal returns (Settlement memory) {
    RelayCall memory relayCall = makeRequest(_app, fakeTerms());
    setReceipt(relayCall, _payee, _gasPayment);
    return prove(relayCall);
  }

  function settle(Settlement memory _item) internal {
    relayVault.settle(listOf(_item));
  }

  function expectSettleError(Settlement memory _item, bytes memory _error) internal {
    Settlement[] memory items = listOf(_item);
    vm.expectRevert(_error);
    relayVault.settle(items);
  }

  function listOf(Settlement memory _item) internal pure returns (Settlement[] memory items) {
    items = new Settlement[](1);
    items[0] = _item;
  }

  function listOf(OutboxWitness memory _witness) internal pure returns (OutboxWitness[] memory witnesses) {
    witnesses = new OutboxWitness[](1);
    witnesses[0] = _witness;
  }

  /// @dev The amounts of the token transfers in the recorded logs, in order
  function getTransfers() internal returns (address[] memory recipients, uint256[] memory amounts) {
    Vm.Log[] memory logs = vm.getRecordedLogs();
    recipients = new address[](logs.length);
    amounts = new uint256[](logs.length);
    uint256 count = 0;
    for (uint256 i = 0; i < logs.length; i++) {
      if (logs[i].emitter == address(token) && logs[i].topics[0] == IERC20.Transfer.selector) {
        recipients[count] = address(uint160(uint256(logs[i].topics[2])));
        amounts[count++] = abi.decode(logs[i].data, (uint256));
      }
    }
    assembly {
      mstore(recipients, count)
      mstore(amounts, count)
    }
  }

  /// @dev Builds the root and the witnesses of an epoch with one message, or none, in each checkpoint
  function buildEpoch(uint256 _epoch, bytes32[32] memory _leaves, uint256 _count)
    internal
    pure
    returns (bytes32 root, OutboxWitness[] memory witnesses)
  {
    witnesses = new OutboxWitness[](_count);
    for (uint256 i = 0; i < _count; i++) {
      witnesses[i] = OutboxWitness({epoch: _epoch, numCheckpointsInEpoch: _count, leafIndex: i, path: new bytes32[](5)});
    }
    bytes32[] memory nodes = new bytes32[](32);
    for (uint256 i = 0; i < _count; i++) {
      nodes[i] = _leaves[i];
    }
    for (uint256 level = 0; level < 5; level++) {
      for (uint256 i = 0; i < _count; i++) {
        witnesses[i].path[level] = nodes[(i >> level) ^ 1];
      }
      for (uint256 i = 0; i < 32 >> (level + 1); i++) {
        nodes[i] = hashPair(nodes[2 * i], nodes[2 * i + 1]);
      }
    }
    root = nodes[0];
  }
}
