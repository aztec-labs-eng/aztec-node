import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { bufferToHex } from '@aztec-labs/foundation/string';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import type { BlockHash } from '@aztec-labs/stdlib/block';
import type { TxHash } from '@aztec-labs/stdlib/tx';
import { type Hex, encodeFunctionData } from 'viem';

import { RELAY_RESOLVER_ABI } from './abi.js';
import { RelayCodecError } from './errors.js';
import { assertUint } from './integers.js';
import { type ExecutionPayload, RelayPayloadType, validateDispatch } from './payload.js';
import { type OutboxWitness, assertWitness } from './witness.js';

/** Where a transaction is in the L2 chain. */
export type L2TxRef = {
  txHash: TxHash;
  /** Index of the transaction in its block (uint32). */
  txIndexInBlock: number;
  blockHash: BlockHash;
  /** Number of the block (uint32). */
  blockNumber: number;
  /** Number of the checkpoint that has the block (uint32). */
  checkpointNumber: number;
  /** Slot of the block (uint64). */
  slot: bigint;
  /** Epoch of the slot (uint64). */
  epoch: bigint;
};

/** The request that the arguments are for. */
export type RelayContext = {
  relayRequestId: Fr;
  /** The L2 contract that pays for the request. */
  app: AztecAddress;
  salt: Fr;
  /** Last second at which the request can execute (uint40). */
  deadline: bigint;
  /** Limit on the encoded arguments of the target call, in bytes (uint32). */
  maxArgsLen: number;
  /** Chain ID of the L1 (uint256). */
  l1ChainId: bigint;
  /** The rollup that the request comes from. */
  rollup: EthAddress;
  /** Version of that rollup (uint32). */
  rollupVersion: number;
  /** The L1 contract that makes the call. */
  executor: EthAddress;
  /** The transaction that sent the request. */
  requestTx: L2TxRef;
};

/** An L2-to-L1 message that the call depends on. */
export type ResolvedMessage = {
  /** The transaction that sent the message. */
  sourceTx: L2TxRef;
  /** Index among all the L2-to-L1 messages of that transaction (uint8). */
  messageIndexInTx: number;
  witness: OutboxWitness;
};

/** What relayers give to a server or an L1 resolver to get the arguments of a request. */
export type LookupInputs = {
  payload: ExecutionPayload;
  context: RelayContext;
  /** One for each message of the payload, in the same order. */
  messages: readonly ResolvedMessage[];
};

/** Version of the body that {@link encodeServerRequest} returns. */
const SERVER_REQUEST_VERSION = 1;

/** Encodes the call to the resolver of a request, which is an L1 contract with {@link RELAY_RESOLVER_ABI}. */
export function encodeResolverCalldata(inputs: LookupInputs): Hex {
  const { payload, context, messages } = toAbi(inputs, RelayPayloadType.L1_RESOLVER);
  return encodeFunctionData({
    abi: RELAY_RESOLVER_ABI,
    functionName: 'resolveRelayRequestExtraArgs',
    args: [payload, context, messages],
  });
}

/**
 * Encodes the JSON body of the POST to the server of a request. It has the same values as the call to a resolver, with
 * integers above 40 bits as decimal strings, and the URL as text.
 */
export function encodeServerRequest(inputs: LookupInputs): string {
  const { payload, context, messages } = toAbi(inputs, RelayPayloadType.PLAIN_HTTP);
  const body = {
    version: SERVER_REQUEST_VERSION,
    payload: {
      ...payload,
      payloadType: toFixedHex(payload.payloadType, 4),
      selector: toFixedHex(payload.selector, 4),
      flags: toFixedHex(payload.flags, 1),
      handlerData: inputs.payload.handlerData.toString('utf8'),
    },
    context,
    messages,
  };
  return JSON.stringify(body, (_, value) => (typeof value === 'bigint' ? value.toString() : value));
}

/** Converts the inputs to the values of the ABI, after checking them. Both encodings start from the result. */
function toAbi({ payload, context, messages }: LookupInputs, payloadType: number) {
  if (payload.payloadType !== payloadType) {
    throw new RelayCodecError(
      'unsupported_payload_type',
      `Expected payload type ${toFixedHex(payloadType, 4)} and got ${toFixedHex(payload.payloadType, 4)}`,
    );
  }
  validateDispatch(payload, context.maxArgsLen);
  if (messages.length !== payload.messages.length) {
    throw new RelayCodecError(
      'witness_count_mismatch',
      `Got ${messages.length} messages for the ${payload.messages.length} of the payload`,
    );
  }
  assertUint(payload.selector, 32, 'selector');
  assertUint(context.deadline, 40, 'deadline');
  assertUint(context.maxArgsLen, 32, 'maxArgsLen');
  assertUint(context.l1ChainId, 256, 'l1ChainId');
  assertUint(context.rollupVersion, 32, 'rollupVersion');

  return {
    payload: {
      payloadType: payload.payloadType,
      target: payload.target.toString(),
      selector: payload.selector,
      flags: payload.flags,
      fixedArgs: bufferToHex(payload.fixedArgs),
      messageHashes: payload.messages.map(({ hash }) => hash.toString()),
      handlerData: bufferToHex(payload.handlerData),
    },
    context: {
      relayRequestId: context.relayRequestId.toString(),
      app: context.app.toString(),
      salt: context.salt.toString(),
      deadline: Number(context.deadline),
      maxArgsLen: context.maxArgsLen,
      l1ChainId: context.l1ChainId,
      rollup: context.rollup.toString(),
      rollupVersion: context.rollupVersion,
      executor: context.executor.toString(),
      requestTx: txRefToAbi(context.requestTx),
    },
    messages: messages.map(({ sourceTx, messageIndexInTx, witness }) => {
      assertUint(messageIndexInTx, 8, 'messageIndexInTx');
      assertWitness(witness);
      const { epoch, numCheckpointsInEpoch, leafIndex, path } = witness;
      return {
        sourceTx: txRefToAbi(sourceTx),
        messageIndexInTx,
        witness: { epoch, numCheckpointsInEpoch, leafIndex, path },
      };
    }),
  };
}

function txRefToAbi(tx: L2TxRef) {
  assertUint(tx.txIndexInBlock, 32, 'txIndexInBlock');
  assertUint(tx.blockNumber, 32, 'blockNumber');
  assertUint(tx.checkpointNumber, 32, 'checkpointNumber');
  assertUint(tx.slot, 64, 'slot');
  assertUint(tx.epoch, 64, 'epoch');
  return {
    txHash: tx.txHash.toString(),
    txIndexInBlock: tx.txIndexInBlock,
    blockHash: tx.blockHash.toString(),
    blockNumber: tx.blockNumber,
    checkpointNumber: tx.checkpointNumber,
    slot: tx.slot,
    epoch: tx.epoch,
  };
}

function toFixedHex(value: number, bytes: number): Hex {
  return `0x${value.toString(16).padStart(bytes * 2, '0')}`;
}
