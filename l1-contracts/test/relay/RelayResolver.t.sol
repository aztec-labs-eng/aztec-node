// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {RelayResolverMock} from "@aztec-node/mock/RelayResolverMock.sol";
import {
  ExecutionPayload,
  IRelayResolver,
  L2TxRef,
  RelayContext,
  ResolvedMessage
} from "@aztec-node/relay/interfaces/IRelayResolver.sol";
import {OutboxWitness} from "@aztec-node/relay/RelayTypes.sol";
import {RelayFixtures} from "./RelayFixtures.sol";

contract RelayResolverTest is RelayFixtures {
  RelayResolverMock private resolver = new RelayResolverMock();

  function test_TakesTheCalldataOfRelayers() external view {
    string memory json = readFixture("lookups");
    uint256 count = countItems(json, ".inputs");
    uint256 checkedCases = 0;
    for (uint256 i = 0; i < count; i++) {
      string memory key = at(".inputs", i);
      string memory calldataKey = string.concat(key, ".expected.resolverCalldata");
      if (!vm.keyExistsJson(json, calldataKey)) continue;
      checkCalldata(json, key, vm.parseJsonBytes(json, calldataKey));
      checkedCases++;
    }
    assertGt(checkedCases, 0, "no cases");
  }

  function test_LooksUpWhatRelayersDecode() external view {
    string memory json = readFixture("lookups");
    uint256 count = countItems(json, ".offchainLookups");
    for (uint256 i = 0; i < count; i++) {
      string memory key = at(".offchainLookups", i);
      string memory lookup = string.concat(key, ".lookup");
      string memory name = vm.parseJsonString(json, string.concat(key, ".name"));
      bytes4 callback = bytes4(vm.parseJsonBytes(json, string.concat(lookup, ".callbackFunction")));
      bytes memory extraData = vm.parseJsonBytes(json, string.concat(lookup, ".extraData"));
      bytes memory revertData = abi.encodeWithSelector(
        RelayResolverMock.OffchainLookup.selector,
        vm.parseJsonAddress(json, string.concat(lookup, ".sender")),
        vm.parseJsonStringArray(json, string.concat(lookup, ".urls")),
        vm.parseJsonBytes(json, string.concat(lookup, ".callData")),
        callback,
        extraData
      );
      assertEq(revertData, vm.parseJsonBytes(json, string.concat(key, ".expected.revertData")), name);
      bytes memory response = vm.parseJsonBytes(json, string.concat(key, ".response"));
      assertEq(
        abi.encodeWithSelector(callback, response, extraData),
        vm.parseJsonBytes(json, string.concat(key, ".expected.callbackCalldata")),
        name
      );
    }
  }

  function checkCalldata(string memory _json, string memory _key, bytes memory _calldata) private view {
    string memory name = vm.parseJsonString(_json, string.concat(_key, ".name"));
    ExecutionPayload memory payload = parsePayload(_json, string.concat(_key, ".payload"));
    RelayContext memory context = parseContext(_json, string.concat(_key, ".context"));
    ResolvedMessage[] memory messages = parseMessages(_json, string.concat(_key, ".messages"));
    assertEq(abi.encodeCall(IRelayResolver.resolveRelayRequestExtraArgs, (payload, context, messages)), _calldata, name);

    (bool success, bytes memory result) = address(resolver).staticcall(_calldata);
    assertTrue(success, name);
    assertEq(
      abi.decode(result, (bytes)),
      abi.encode(
        block.number, context.relayRequestId, context.requestTx.blockHash, payload.handlerData, messages.length
      ),
      name
    );
  }

  function parsePayload(string memory _json, string memory _key) private view returns (ExecutionPayload memory) {
    string memory messages = string.concat(_key, ".messages");
    bytes32[] memory messageHashes = new bytes32[](countOptionalItems(_json, messages));
    for (uint256 i = 0; i < messageHashes.length; i++) {
      messageHashes[i] = vm.parseJsonBytes32(_json, string.concat(at(messages, i), ".hash"));
    }
    return ExecutionPayload({
      payloadType: uint32(bytes4(vm.parseJsonBytes(_json, string.concat(_key, ".payloadType")))),
      target: vm.parseJsonAddress(_json, string.concat(_key, ".target")),
      selector: uint32(bytes4(vm.parseJsonBytes(_json, string.concat(_key, ".selector")))),
      flags: uint8(bytes1(vm.parseJsonBytes(_json, string.concat(_key, ".flags")))),
      fixedArgs: vm.parseJsonBytes(_json, string.concat(_key, ".fixedArgs")),
      messageHashes: messageHashes,
      handlerData: vm.parseJsonBytes(_json, string.concat(_key, ".handlerData"))
    });
  }

  function parseContext(string memory _json, string memory _key) private pure returns (RelayContext memory) {
    // forge-lint: disable-next-item(unsafe-typecast)
    return RelayContext({
      relayRequestId: vm.parseJsonBytes32(_json, string.concat(_key, ".relayRequestId")),
      app: vm.parseJsonBytes32(_json, string.concat(_key, ".app")),
      salt: vm.parseJsonBytes32(_json, string.concat(_key, ".salt")),
      deadline: uint40(vm.parseJsonUint(_json, string.concat(_key, ".deadline"))),
      maxArgsLen: uint32(vm.parseJsonUint(_json, string.concat(_key, ".maxArgsLen"))),
      l1ChainId: vm.parseJsonUint(_json, string.concat(_key, ".l1ChainId")),
      rollup: vm.parseJsonAddress(_json, string.concat(_key, ".rollup")),
      rollupVersion: uint32(vm.parseJsonUint(_json, string.concat(_key, ".rollupVersion"))),
      executor: vm.parseJsonAddress(_json, string.concat(_key, ".executor")),
      requestTx: parseTxRef(_json, string.concat(_key, ".requestTx"))
    });
  }

  function parseMessages(string memory _json, string memory _key)
    private
    view
    returns (ResolvedMessage[] memory messages)
  {
    messages = new ResolvedMessage[](countOptionalItems(_json, _key));
    for (uint256 i = 0; i < messages.length; i++) {
      string memory witness = string.concat(at(_key, i), ".witness");
      // forge-lint: disable-next-item(unsafe-typecast)
      messages[i] = ResolvedMessage({
        sourceTx: parseTxRef(_json, string.concat(at(_key, i), ".sourceTx")),
        messageIndexInTx: uint8(vm.parseJsonUint(_json, string.concat(at(_key, i), ".messageIndexInTx"))),
        witness: OutboxWitness({
          epoch: vm.parseJsonUint(_json, string.concat(witness, ".epoch")),
          numCheckpointsInEpoch: vm.parseJsonUint(_json, string.concat(witness, ".numCheckpointsInEpoch")),
          leafIndex: vm.parseJsonUint(_json, string.concat(witness, ".leafIndex")),
          path: vm.parseJsonBytes32Array(_json, string.concat(witness, ".path"))
        })
      });
    }
  }

  function parseTxRef(string memory _json, string memory _key) private pure returns (L2TxRef memory) {
    // forge-lint: disable-next-item(unsafe-typecast)
    return L2TxRef({
      txHash: vm.parseJsonBytes32(_json, string.concat(_key, ".txHash")),
      txIndexInBlock: uint32(vm.parseJsonUint(_json, string.concat(_key, ".txIndexInBlock"))),
      blockHash: vm.parseJsonBytes32(_json, string.concat(_key, ".blockHash")),
      blockNumber: uint32(vm.parseJsonUint(_json, string.concat(_key, ".blockNumber"))),
      checkpointNumber: uint32(vm.parseJsonUint(_json, string.concat(_key, ".checkpointNumber"))),
      slot: uint64(vm.parseJsonUint(_json, string.concat(_key, ".slot"))),
      epoch: uint64(vm.parseJsonUint(_json, string.concat(_key, ".epoch")))
    });
  }

  /// @dev Unlike `countItems`, accepts an empty list
  function countOptionalItems(string memory _json, string memory _list) private view returns (uint256) {
    return vm.keyExistsJson(_json, at(_list, 0)) ? countItems(_json, _list) : 0;
  }
}
