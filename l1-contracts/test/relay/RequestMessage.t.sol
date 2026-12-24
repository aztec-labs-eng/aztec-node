// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {RelayRequestHarness} from "@aztec-node/mock/RelayRequestHarness.sol";
import {IAztecOutbox} from "@aztec-node/relay/interfaces/IAztecOutbox.sol";
import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";
import {DataStructures} from "@aztec/core/libraries/DataStructures.sol";
import {Errors} from "@aztec/core/libraries/Errors.sol";
import {Epoch} from "@aztec/core/libraries/TimeLib.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {RelayFixtures, RequestCase} from "./RelayFixtures.sol";

/// @notice Checks the message by which the ledger authorizes a request against the Outbox of the pinned release
contract RequestMessageTest is RelayFixtures {
  // The published artifact, and not `new Outbox()`, so that it does not depend on the compiler settings of this
  // project.
  string private constant OUTBOX_ARTIFACT =
    "../yarn-project/node_modules/@aztec-foundation/l1-artifacts/l1-contracts/out/Outbox.sol/Outbox.json";

  uint256 private constant EPOCH = 7;
  uint256 private constant CHECKPOINTS = 3;
  uint256 private constant LEAF_INDEX = 2;

  RelayRequestHarness private harness = new RelayRequestHarness();

  function test_ConsumesTheMessageOfARequestOnce() external {
    string memory json = readFixture("spec_vectors");
    uint256 count = countItems(json, ".requests");
    for (uint256 i = 0; i < count; i++) {
      checkConsume(parseRequestCase(json, at(".requests", i)));
    }
  }

  function checkConsume(RequestCase memory _case) private {
    vm.chainId(_case.deployment.l1ChainId);
    DataStructures.L2ToL1Msg memory message = DataStructures.L2ToL1Msg({
      sender: DataStructures.L2Actor({actor: _case.deployment.ledger, version: _case.deployment.rollupVersion}),
      recipient: DataStructures.L1Actor({actor: _case.deployment.vault, chainId: _case.deployment.l1ChainId}),
      content: harness.computeRequestId(_case.domain, _case.request)
    });
    assertEq(Hash.sha256ToField(message), _case.leaf, _case.name);

    bytes32[] memory path = new bytes32[](5);
    bytes32 root = _case.leaf;
    for (uint256 i = 0; i < path.length; i++) {
      path[i] = Hash.sha256ToField(abi.encode("sibling", i));
      bool isRight = (LEAF_INDEX >> i) & 1 == 1;
      root = Hash.sha256ToField(isRight ? bytes.concat(path[i], root) : bytes.concat(root, path[i]));
    }

    address deployed = deployCode(OUTBOX_ARTIFACT, abi.encode(address(this), _case.deployment.rollupVersion));
    IOutbox(deployed).insert(Epoch.wrap(EPOCH), CHECKPOINTS, root);

    IAztecOutbox outbox = IAztecOutbox(deployed);
    assertEq(outbox.getRootData(EPOCH, CHECKPOINTS), root);
    assertEq(outbox.getRoots(EPOCH)[CHECKPOINTS - 1], root);

    vm.expectRevert(
      abi.encodeWithSelector(Errors.Outbox__InvalidRecipient.selector, _case.deployment.vault, address(this))
    );
    outbox.consume(message, EPOCH, CHECKPOINTS, LEAF_INDEX, path);

    vm.prank(_case.deployment.vault);
    outbox.consume(message, EPOCH, CHECKPOINTS, LEAF_INDEX, path);

    uint256 leafId = (1 << path.length) + LEAF_INDEX;
    vm.expectRevert(abi.encodeWithSelector(Errors.Outbox__AlreadyNullified.selector, EPOCH, leafId));
    vm.prank(_case.deployment.vault);
    outbox.consume(message, EPOCH, CHECKPOINTS, LEAF_INDEX, path);
  }
}
