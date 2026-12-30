import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { bufferToHex, hexToBuffer } from '@aztec-labs/foundation/string';
import { Buffer } from 'buffer';
import { type Hex, encodeFunctionData } from 'viem';

import { RELAY_EXECUTOR_ABI } from './abi.js';
import { type AbiRelayRequest, type RelayCore, getRelayMode, relayCoreToAbi, unpackRelayTerms } from './core.js';
import { RelayCodecError } from './errors.js';
import { RelayFlag, hasFlag } from './flags.js';
import { parseWord } from './integers.js';
import {
  type ExecutionPayload,
  computePayloadDigests,
  getRelayDescriptor,
  relayDescriptorToField,
  validateDispatch,
} from './payload.js';
import { assertPayloadHash } from './payload_stream.js';
import { assertTargetArgsLength, computeTargetArgsLength } from './target_args.js';
import { type OutboxWitness, packWitness, packWitnesses, unpackWitnesses } from './witness.js';

/** The executor entrypoints supported by the relayer and SDK. */
export const RELAY_EXECUTION_MODES = ['execute', 'execute-and-settle'] as const;

/** Selects `RelayExecutor.execute` or atomic `RelayExecutor.executeAndSettle`. */
export type RelayExecutionMode = (typeof RELAY_EXECUTION_MODES)[number];

/** The struct that the executor takes, as viem encodes it. */
export type AbiRelayCall = {
  request: AbiRelayRequest;
  descriptor: Hex;
  messageDigest: Hex;
  handlerDataHash: Hex;
  fixedArgs: Hex;
  packedWitnesses: Hex;
  relayerResolvedArgs: Hex;
  requestWitness: Hex;
};

/** What the relayer adds to a request to execute it. */
export type RelayerInputs = {
  /** Witnesses of the referenced messages, in order. */
  witnesses: readonly OutboxWitness[];
  /** Must be set, even if empty, exactly when the flags have `RESOLVED_ARGS`. */
  relayerResolvedArgs?: Buffer;
  /** Witness of the request's own ledger-to-vault message. Must be set exactly when the flags have `REQUIRE_PROVEN`. */
  requestWitness?: OutboxWitness;
};

/** Builds the struct that the executor takes, checking the inputs against a request that a v1 handler accepts. */
export function buildRelayCall(core: RelayCore, payload: ExecutionPayload, inputs: RelayerInputs): AbiRelayCall {
  if (getRelayMode(core) === 'proof-only') {
    throw new RelayCodecError('proof_only_not_executable', 'A proof-only request cannot be executed');
  }
  assertPayloadHash(core, payload);
  const { maxArgsLen } = unpackRelayTerms(core);
  validateDispatch(payload, maxArgsLen);
  assertRelayerInputs(payload, inputs);

  const { witnesses, relayerResolvedArgs = Buffer.alloc(0), requestWitness } = inputs;
  const length = computeTargetArgsLength({
    flags: payload.flags,
    fixedArgsLength: payload.fixedArgs.length,
    pathLengths: witnesses.map(witness => witness.path.length),
    resolvedArgsLength: relayerResolvedArgs.length,
  });
  assertTargetArgsLength(length, maxArgsLen);

  const { messageDigest, handlerDataHash } = computePayloadDigests(payload);
  return {
    request: relayCoreToAbi(core),
    descriptor: relayDescriptorToField(getRelayDescriptor(payload)).toString(),
    messageDigest: messageDigest.toString(),
    handlerDataHash: handlerDataHash.toString(),
    fixedArgs: bufferToHex(payload.fixedArgs),
    packedWitnesses: bufferToHex(packWitnesses(witnesses)),
    relayerResolvedArgs: bufferToHex(relayerResolvedArgs),
    requestWitness: requestWitness ? bufferToHex(packWitness(requestWitness)) : '0x',
  };
}

/**
 * Encodes a call to `RelayExecutor.execute`.
 * @param payee - Receives the payment. The executor rejects the zero address and the vault.
 */
export function encodeExecuteCalldata(relayCall: AbiRelayCall, payee: EthAddress): Hex {
  return encodeFunctionData({
    abi: RELAY_EXECUTOR_ABI,
    functionName: 'execute',
    args: [relayCall, payee.toString()],
  });
}

/**
 * Encodes a call to `RelayExecutor.executeAndSettle`, rejecting any call that did not commit `REQUIRE_PROVEN` in its
 * descriptor or lacks a valid packed payment witness.
 * @param payee - Receives the payment. The executor rejects the zero address and the vault.
 */
export function encodeExecuteAndSettleCalldata(relayCall: AbiRelayCall, payee: EthAddress): Hex {
  const descriptorWord = parseWord(relayCall.descriptor);
  if (descriptorWord === undefined || descriptorWord >> 240n !== 0n) {
    throw new RelayCodecError(
      'value_out_of_range',
      `Descriptor is not a valid relay descriptor: ${relayCall.descriptor}`,
    );
  }
  const flags = Number((descriptorWord >> 8n) & 0xffn);
  if (!hasFlag(flags, RelayFlag.REQUIRE_PROVEN)) {
    throw new RelayCodecError(
      'settle_requires_proven',
      'Atomic execution via executeAndSettle requires the REQUIRE_PROVEN flag in the descriptor',
    );
  }
  const requestWitness = hexToBuffer(relayCall.requestWitness);
  if (requestWitness.length === 0) {
    throw new RelayCodecError(
      'missing_request_witness',
      'Atomic execution via executeAndSettle requires a witness of the request payment message',
    );
  }
  unpackWitnesses(requestWitness, 1);
  return encodeFunctionData({
    abi: RELAY_EXECUTOR_ABI,
    functionName: 'executeAndSettle',
    args: [relayCall, payee.toString()],
  });
}

/** Encodes a call to the executor for the selected execution mode. */
export function encodeRelayExecutionCalldata(
  mode: RelayExecutionMode,
  relayCall: AbiRelayCall,
  payee: EthAddress,
): Hex {
  return mode === 'execute-and-settle'
    ? encodeExecuteAndSettleCalldata(relayCall, payee)
    : encodeExecuteCalldata(relayCall, payee);
}

function assertRelayerInputs(payload: ExecutionPayload, inputs: RelayerInputs): void {
  const { witnesses, relayerResolvedArgs, requestWitness } = inputs;
  if (witnesses.length !== payload.messages.length) {
    throw new RelayCodecError(
      'witness_count_mismatch',
      `Got ${witnesses.length} witnesses for ${payload.messages.length} messages`,
    );
  }
  const takesResolvedArgs = hasFlag(payload.flags, RelayFlag.RESOLVED_ARGS);
  if (takesResolvedArgs !== (relayerResolvedArgs !== undefined)) {
    throw new RelayCodecError(
      takesResolvedArgs ? 'missing_resolved_args' : 'unexpected_resolved_args',
      `The target call ${takesResolvedArgs ? 'takes' : 'does not take'} resolved arguments`,
    );
  }
  const takesRequestWitness = hasFlag(payload.flags, RelayFlag.REQUIRE_PROVEN);
  if (takesRequestWitness !== (requestWitness !== undefined)) {
    throw new RelayCodecError(
      takesRequestWitness ? 'missing_request_witness' : 'unexpected_request_witness',
      `The request ${takesRequestWitness ? 'needs' : 'does not need'} a witness of its own message`,
    );
  }
}
