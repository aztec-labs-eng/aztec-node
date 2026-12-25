// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {RelayExecutor} from "@aztec-node/relay/RelayExecutor.sol";
import {RelayVault} from "@aztec-node/relay/RelayVault.sol";
import {IAztecRollup} from "@aztec-node/relay/interfaces/IAztecRollup.sol";
import {IRelayVault, Settlement} from "@aztec-node/relay/interfaces/IRelayVault.sol";
import {IInbox} from "@aztec/core/interfaces/messagebridge/IInbox.sol";
import {DataStructures} from "@aztec/core/libraries/DataStructures.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {StdStorage, stdStorage} from "forge-std/StdStorage.sol";
import {Vm} from "forge-std/Vm.sol";
import {ExecutorFixture} from "./ExecutorFixture.sol";

/// @notice The vault without settlement, which tests replace with `accrue`
contract PartialRelayVault is RelayVault {
  constructor(IAztecRollup _rollup, bytes32 _ledger, address _governance, address _executor)
    RelayVault(_rollup, _ledger, _governance, _executor)
  {}

  function settle(Settlement[] calldata) external pure override(IRelayVault) {
    revert("not implemented");
  }
}

/// @notice Deploys the vault and its executor, with the published Inbox, Outbox and token
abstract contract VaultFixture is ExecutorFixture {
  using stdStorage for StdStorage;

  uint256 private constant BUCKET_RING_SIZE = 4096;

  address internal governance = makeAddr("governance");
  IInbox internal inbox;
  TestERC20 internal token;
  RelayVault internal relayVault;

  function deployVault() internal {
    deployExecutor();
    token = TestERC20(
      deployCode(string.concat(ARTIFACTS, "TestERC20.sol/TestERC20.json"), abi.encode("", "", address(this)))
    );
    inbox = IInbox(
      deployCode(
        string.concat(ARTIFACTS, "Inbox.sol/Inbox.json"), abi.encode(rollup, token, ROLLUP_VERSION, BUCKET_RING_SIZE)
      )
    );
    // The fixture does not run the constructor of the rollup, which sets these too.
    vm.mockCall(address(rollup), abi.encodeCall(IAztecRollup.getInbox, ()), abi.encode(inbox));
    vm.mockCall(address(rollup), abi.encodeCall(IAztecRollup.getFeeAsset, ()), abi.encode(token));

    vault = vm.computeCreateAddress(address(this), vm.getNonce(address(this)) + 1);
    executor = new RelayExecutor(rollup, LEDGER, vault, 0);
    relayVault = new PartialRelayVault(rollup, LEDGER, governance, address(executor));
    assertEq(address(relayVault), vault, "address of the vault");
  }

  function mintAndApprove(address _account, uint256 _amount) internal {
    token.mint(_account, _amount);
    vm.prank(_account);
    token.approve(vault, _amount);
  }

  /// @dev Adds to the balances of an app and of a beneficiary, as a settlement does. It adds no tokens.
  function accrue(bytes32 _app, uint256 _credit, address _beneficiary, uint256 _reward) internal {
    uint256 pending = relayVault.pendingCredits(_app) + _credit;
    stdstore.target(vault).sig(IRelayVault.pendingCredits.selector).with_key(_app).checked_write(pending);
    uint256 claimable = relayVault.claimable(_beneficiary) + _reward;
    stdstore.target(vault).sig(IRelayVault.claimable.selector).with_key(_beneficiary).checked_write(claimable);
  }

  /// @dev Checks that the recorded logs have one message to the Inbox, and the event of the vault for the same credit
  function assertCreditSent(bytes32 _app, address _depositor, uint256 _amount, uint256 _index) internal {
    Vm.Log[] memory logs = vm.getRecordedLogs();
    uint256 messages = 0;
    uint256 credits = 0;
    bytes32 messageHash = Hash.sha256ToField(creditMessage(_app, _amount, _index));
    for (uint256 i = 0; i < logs.length; i++) {
      if (logs[i].topics[0] == IInbox.MessageSent.selector) {
        messages++;
        assertEq(logs[i].emitter, address(inbox));
        assertEq(logs[i].topics[1], messageHash, "message in the Inbox");
      } else if (logs[i].topics[0] == IRelayVault.CreditSent.selector) {
        credits++;
        assertEq(logs[i].emitter, vault);
        assertEq(logs[i].topics[1], _app, "app");
        assertEq(logs[i].topics[2], bytes32(uint256(uint160(_depositor))), "depositor");
        assertEq(logs[i].topics[3], messageHash, "message hash");
        assertEq(logs[i].data, abi.encode(_amount, _index), "amount and index");
      }
    }
    assertEq(messages, 1, "number of messages");
    assertEq(credits, 1, "number of credits");
  }

  function creditMessage(bytes32 _app, uint256 _amount, uint256 _index)
    internal
    view
    returns (DataStructures.L1ToL2Msg memory)
  {
    return DataStructures.L1ToL2Msg({
      sender: DataStructures.L1Actor({actor: vault, chainId: block.chainid}),
      recipient: DataStructures.L2Actor({actor: LEDGER, version: ROLLUP_VERSION}),
      content: Hash.sha256ToField(bytes.concat(_app, bytes32(_amount))),
      // The hash of the secret [0], which the shared fixture of credits has too
      secretHash: 0x1f8eff65d91ed781c2e7a28a2ff99b7f7506b7293121b5ffcf3cd339c84d2250,
      index: _index
    });
  }
}
