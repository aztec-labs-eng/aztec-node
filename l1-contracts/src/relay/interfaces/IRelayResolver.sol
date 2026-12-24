// SPDX-License-Identifier: Apache-2.0
// The order of the fields is part of the ABI.
// solhint-disable gas-struct-packing
pragma solidity >=0.8.27;

import {OutboxWitness} from "@aztec-node/relay/RelayTypes.sol";

/**
 * @notice The L1 call that a request commits to
 * @param payloadType - Selects the off-chain handler of the request
 * @param target - The contract to call
 * @param selector - The function to call
 * @param flags - Which arguments the executor appends, and what it verifies
 * @param fixedArgs - The arguments of the call that the request commits to
 * @param messageHashes - The hashes of the L2 to L1 messages that the call depends on
 * @param handlerData - The data for the off-chain handler
 */
struct ExecutionPayload {
  uint32 payloadType;
  address target;
  uint32 selector;
  uint8 flags;
  bytes fixedArgs;
  bytes32[] messageHashes;
  bytes handlerData;
}

/**
 * @notice Position of a transaction in the L2 chain
 */
struct L2TxRef {
  bytes32 txHash;
  uint32 txIndexInBlock;
  bytes32 blockHash;
  uint32 blockNumber;
  uint32 checkpointNumber;
  uint64 slot;
  uint64 epoch;
}

/**
 * @notice The request that the arguments are for
 * @param relayRequestId - The ID of the request
 * @param app - The L2 contract that pays for the request
 * @param salt - The salt of the request
 * @param deadline - Last second at which the request can execute
 * @param maxArgsLen - Limit on the encoded arguments of the target call, in bytes
 * @param l1ChainId - The chain ID of the L1
 * @param rollup - The rollup that the request comes from
 * @param rollupVersion - The version of the rollup
 * @param executor - The contract that will make the call
 * @param requestTx - The L2 transaction that made the request
 */
struct RelayContext {
  bytes32 relayRequestId;
  bytes32 app;
  bytes32 salt;
  uint40 deadline;
  uint32 maxArgsLen;
  uint256 l1ChainId;
  address rollup;
  uint32 rollupVersion;
  address executor;
  L2TxRef requestTx;
}

/**
 * @notice An L2 to L1 message that the call depends on
 * @param sourceTx - The L2 transaction that sent the message
 * @param messageIndexInTx - The index of the message among the ones of the transaction
 * @param witness - The location of the message in the Outbox
 */
struct ResolvedMessage {
  L2TxRef sourceTx;
  uint8 messageIndexInTx;
  OutboxWitness witness;
}

/**
 * @title IRelayResolver
 * @author Aztec Labs
 * @notice Implemented by apps that compute on L1 some of the arguments of their relay requests
 */
interface IRelayResolver {
  /**
   * @notice Computes the arguments that the relayer adds to the call of a request
   * @dev Relayers call it off-chain. The request does not commit to the result, so the target has to validate it.
   * @param _payload - The call that the request commits to
   * @param _context - The request
   * @param _messages - The messages of the payload, in order
   * @return relayerResolvedArgs - The arguments to append to the call
   */
  function resolveRelayRequestExtraArgs(
    ExecutionPayload calldata _payload,
    RelayContext calldata _context,
    ResolvedMessage[] calldata _messages
  ) external view returns (bytes memory relayerResolvedArgs);
}
