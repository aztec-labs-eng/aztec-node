import { times } from '@aztec-labs/foundation/collection';
import { sha256ToField } from '@aztec-labs/foundation/crypto/sha256';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { Buffer } from 'buffer';

import { RelayCodecError } from './errors.js';
import { ARGS_FLAGS, assertRelayFlags } from './flags.js';
import { uintToBuffer } from './integers.js';
import { type MessageReference, assertMessageCount } from './references.js';
import { assertTargetArgsLength, computeTargetArgsLength } from './target_args.js';
import { MIN_WITNESS_PATH_LENGTH } from './witness.js';

/** Length of the serialized {@link RelayDescriptor}, in bytes. */
export const RELAY_DESCRIPTOR_LENGTH = 30;

/** The kind of handler that a payload needs. The upper 16 bits are the family and the lower 16 its version. */
export enum RelayPayloadType {
  /** A call with no arguments to resolve. */
  VANILLA = 0x00000001,
  /** An Oxide withdrawal, finalized with a signature from the fleet at a URL. */
  OXIDE_WITHDRAWAL = 0x00010001,
  /** Arguments resolved by a view call to an L1 contract. */
  L1_RESOLVER = 0x00020001,
  /** Arguments resolved by a POST to a URL. */
  PLAIN_HTTP = 0x00030001,
}

/** The fixed-size part of an execution payload. */
export type RelayDescriptor = {
  /** One of {@link RelayPayloadType}, or a type that this version does not know (uint32). */
  payloadType: number;
  /** The L1 contract to call. */
  target: EthAddress;
  /** The L1 function selector, read as a big-endian uint32. */
  selector: number;
  /** Combination of {@link RelayFlag} (uint8). */
  flags: number;
  /** Number of L2-to-L1 messages that the call depends on (uint8). */
  messageCount: number;
};

/** The L1 call that a request asks for, as the app publishes it on L2. */
export type ExecutionPayload = Omit<RelayDescriptor, 'messageCount'> & {
  /** ABI-encoded arguments of the call, without the ones that the executor appends. */
  fixedArgs: Buffer;
  /** The L2-to-L1 messages that the call depends on, in the order that the target expects. */
  messages: MessageReference[];
  /** Input for the handler. Its format depends on the payload type. */
  handlerData: Buffer;
};

/** The hashes that the payload hash commits to, besides the descriptor. */
export type PayloadDigests = {
  fixedArgsHash: Fr;
  messageDigest: Fr;
  handlerDataHash: Fr;
};

type HandlerRules = {
  /** Accepted values of the two lowest flags. */
  argsFlags: readonly number[];
  isValidHandlerData: (handlerData: Buffer) => boolean;
};

const HANDLER_RULES: Record<RelayPayloadType, HandlerRules> = {
  [RelayPayloadType.VANILLA]: { argsFlags: [0, 1], isValidHandlerData: data => data.length === 0 },
  [RelayPayloadType.OXIDE_WITHDRAWAL]: { argsFlags: [3], isValidHandlerData: isHttpsUrl },
  [RelayPayloadType.L1_RESOLVER]: { argsFlags: [2, 3], isValidHandlerData: isNonzeroAddress },
  [RelayPayloadType.PLAIN_HTTP]: { argsFlags: [2, 3], isValidHandlerData: isHttpsUrl },
};

/** Returns the descriptor of a payload. */
export function getRelayDescriptor(payload: ExecutionPayload): RelayDescriptor {
  const { payloadType, target, selector, flags, messages } = payload;
  return { payloadType, target, selector, flags, messageCount: messages.length };
}

/** Serializes a descriptor to its 30 bytes. */
export function serializeRelayDescriptor(descriptor: RelayDescriptor): Buffer {
  return Buffer.concat([
    uintToBuffer(descriptor.payloadType, 4, 'payloadType'),
    descriptor.target.toBuffer(),
    uintToBuffer(descriptor.selector, 4, 'selector'),
    uintToBuffer(descriptor.flags, 1, 'flags'),
    uintToBuffer(descriptor.messageCount, 1, 'messageCount'),
  ]);
}

/** Reads a descriptor from its 30 bytes. */
export function deserializeRelayDescriptor(bytes: Buffer): RelayDescriptor {
  if (bytes.length !== RELAY_DESCRIPTOR_LENGTH) {
    throw new RelayCodecError('truncated_payload', `Descriptor has ${bytes.length} bytes`);
  }
  return {
    payloadType: bytes.readUInt32BE(0),
    target: new EthAddress(Buffer.from(bytes.subarray(4, 24))),
    selector: bytes.readUInt32BE(24),
    flags: bytes.readUInt8(28),
    messageCount: bytes.readUInt8(29),
  };
}

/** Returns the descriptor as the word that the payload hash and the executor use. */
export function relayDescriptorToField(descriptor: RelayDescriptor): Fr {
  return Fr.fromBuffer(Buffer.concat([Buffer.alloc(2), serializeRelayDescriptor(descriptor)]));
}

/** Computes the hashes that the payload hash commits to. */
export function computePayloadDigests(payload: ExecutionPayload): PayloadDigests {
  return {
    fixedArgsHash: sha256ToField([payload.fixedArgs]),
    messageDigest: sha256ToField(payload.messages.map(message => message.hash)),
    handlerDataHash: sha256ToField([payload.handlerData]),
  };
}

/**
 * Computes the commitment to a payload. It covers the hash of each message but not the hints for finding it.
 *
 * This works for any payload that can be serialized. Use {@link validateDispatch} to check that a relayer can handle it.
 */
export function computePayloadHash(payload: ExecutionPayload): Fr {
  const { fixedArgsHash, messageDigest, handlerDataHash } = computePayloadDigests(payload);
  const descriptor = relayDescriptorToField(getRelayDescriptor(payload));
  return sha256ToField([descriptor, fixedArgsHash, messageDigest, handlerDataHash]);
}

/**
 * Rejects a payload that no v1 handler accepts, a limit above the one of the protocol, or a call that cannot fit in the
 * limit whatever the relayer appends to it. Rejection only means that the request cannot be executed: it can still be
 * settled.
 * @param maxArgsLen - Limit on the arguments of the target call, from the terms of the request.
 */
export function validateDispatch(payload: ExecutionPayload, maxArgsLen: number): void {
  const { payloadType, flags, fixedArgs, messages, handlerData } = payload;
  if (!isRelayPayloadType(payloadType)) {
    const reason = payloadType === 0 ? 'zero_payload_type' : 'unsupported_payload_type';
    throw new RelayCodecError(reason, `Unsupported payload type 0x${payloadType.toString(16).padStart(8, '0')}`);
  }
  assertMessageCount(messages.length);
  assertRelayFlags(flags, messages.length);

  const rules = HANDLER_RULES[payloadType];
  if (!rules.argsFlags.includes(flags & ARGS_FLAGS)) {
    throw new RelayCodecError(
      'invalid_handler_flags',
      `${RelayPayloadType[payloadType]} does not accept flags 0x${flags.toString(16)}`,
    );
  }
  if (!rules.isValidHandlerData(handlerData)) {
    throw new RelayCodecError(
      'invalid_handler_data',
      `Invalid handler data of ${handlerData.length} bytes for ${RelayPayloadType[payloadType]}`,
    );
  }

  const minLength = computeTargetArgsLength({
    flags,
    fixedArgsLength: fixedArgs.length,
    pathLengths: times(messages.length, () => MIN_WITNESS_PATH_LENGTH),
    resolvedArgsLength: 0,
  });
  assertTargetArgsLength(minLength, maxArgsLen);
}

function isRelayPayloadType(value: number): value is RelayPayloadType {
  return value in HANDLER_RULES;
}

function isNonzeroAddress(data: Buffer): boolean {
  return data.length === EthAddress.SIZE_IN_BYTES && data.some(byte => byte !== 0);
}

function isHttpsUrl(data: Buffer): boolean {
  try {
    const url = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
    // The URL parser accepts more than URLs: it drops whitespace, reads backslashes as slashes and tolerates a missing
    // host. Any of those would send the relayer to a URL other than the committed one.
    // eslint-disable-next-line no-control-regex
    return /^https:\/\/[^/?#]/i.test(url) && !/[\u0000-\u0020\u007f\\]/.test(url) && URL.canParse(url);
  } catch {
    return false;
  }
}
