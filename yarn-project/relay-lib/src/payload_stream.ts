import { sum, times } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { Buffer } from 'buffer';

import { type RelayCore, getRelayMode } from './core.js';
import { RelayCodecError } from './errors.js';
import { uintToBuffer } from './integers.js';
import {
  type ExecutionPayload,
  RELAY_DESCRIPTOR_LENGTH,
  computePayloadHash,
  deserializeRelayDescriptor,
  getRelayDescriptor,
  serializeRelayDescriptor,
} from './payload.js';
import {
  MAX_RELAY_MESSAGES,
  type MessageReference,
  messageReferenceToFields,
  readMessageReference,
} from './references.js';

/** Sizes in fields of the payloads that a debit call can carry. The ledger has one debit function for each. */
export const PAYLOAD_BUCKETS = [4, 8, 16, 32, 64, 128, 256, 512, 1024, 2048] as const;

/** Size in fields of a payload. */
export type PayloadBucket = (typeof PAYLOAD_BUCKETS)[number];

const BYTES_PER_FIELD = 31;
/** The descriptor and the lengths of the fixed arguments and of the handler data. */
const HEADER_LENGTH = RELAY_DESCRIPTOR_LENGTH + 4;

/** Returns the smallest bucket that holds a number of fields. */
export function getPayloadBucket(usedFields: number): PayloadBucket {
  const bucket = PAYLOAD_BUCKETS.find(size => usedFields <= size);
  if (bucket === undefined) {
    throw new RelayCodecError(
      'payload_too_large',
      `Payload needs ${usedFields} fields but the limit is ${PAYLOAD_BUCKETS.at(-1)}`,
    );
  }
  return bucket;
}

/** Returns how many fields a payload takes before padding. */
export function countPayloadFields(payload: ExecutionPayload): number {
  return (
    countStreamFields(payload.fixedArgs.length, payload.handlerData.length) +
    sum(payload.messages.map(message => (message.txHash === undefined ? 1 : 2)))
  );
}

/** Serializes a payload to the fields that follow the core in a debit call, padded to the smallest bucket. */
export function encodeExecutionPayload(payload: ExecutionPayload): Fr[] {
  const { payloadType, fixedArgs, handlerData, messages } = payload;
  if (payloadType === 0) {
    throw new RelayCodecError('zero_payload_type', 'Payload type cannot be zero');
  }
  assertMessageCount(messages.length);
  const bucket = getPayloadBucket(countPayloadFields(payload));

  const stream = Buffer.concat([
    serializeRelayDescriptor(getRelayDescriptor(payload)),
    uintToBuffer(fixedArgs.length, 2, 'fixedArgs length'),
    uintToBuffer(handlerData.length, 2, 'handlerData length'),
    fixedArgs,
    handlerData,
  ]);
  const fields = [
    ...times(countStreamFields(fixedArgs.length, handlerData.length), i => {
      const field = Buffer.alloc(Fr.SIZE_IN_BYTES);
      stream.copy(field, 1, i * BYTES_PER_FIELD, (i + 1) * BYTES_PER_FIELD);
      return Fr.fromBuffer(field);
    }),
    ...messages.flatMap(messageReferenceToFields),
  ];
  return [...fields, ...times(bucket - fields.length, () => Fr.ZERO)];
}

/**
 * Reads a payload from the fields that follow the core in a debit call. This checks its encoding, but neither that the
 * request commits to it (see {@link decodeRequestPayload}) nor that a handler accepts it (see `validateDispatch`).
 */
export function decodeExecutionPayload(fields: Fr[]): ExecutionPayload {
  if (fields.length === 0) {
    throw new RelayCodecError('missing_payload', 'Payload is empty');
  }
  if (!PAYLOAD_BUCKETS.some(size => size === fields.length)) {
    throw new RelayCodecError('invalid_bucket', `Payload has ${fields.length} fields, which is not a bucket size`);
  }

  const header = readStream(fields, HEADER_LENGTH);
  const { messageCount, ...descriptor } = deserializeRelayDescriptor(header.subarray(0, RELAY_DESCRIPTOR_LENGTH));
  if (descriptor.payloadType === 0) {
    throw new RelayCodecError('zero_payload_type', 'Payload type is zero');
  }
  assertMessageCount(messageCount);
  const fixedArgsLength = header.readUInt16BE(RELAY_DESCRIPTOR_LENGTH);
  const handlerDataLength = header.readUInt16BE(RELAY_DESCRIPTOR_LENGTH + 2);
  const streamLength = HEADER_LENGTH + fixedArgsLength + handlerDataLength;
  const streamFields = countStreamFields(fixedArgsLength, handlerDataLength);

  // Reads whole chunks, so that the unused bytes of the last one are checked too.
  const stream = readStream(fields, streamFields * BYTES_PER_FIELD);
  if (stream.subarray(streamLength).some(byte => byte !== 0)) {
    throw new RelayCodecError('nonzero_padding', 'The last chunk of the payload has nonzero padding');
  }

  const messages: MessageReference[] = [];
  let usedFields = streamFields;
  while (messages.length < messageCount) {
    const reference = readMessageReference(fields, usedFields);
    messages.push(reference);
    usedFields += reference.txHash === undefined ? 1 : 2;
  }

  if (fields.slice(usedFields).some(field => !field.isZero())) {
    throw new RelayCodecError('nonzero_padding', `Payload has nonzero fields after the ${usedFields} that it uses`);
  }
  if (getPayloadBucket(usedFields) !== fields.length) {
    throw new RelayCodecError(
      'bucket_not_minimal',
      `Payload uses ${usedFields} fields but is padded to ${fields.length}`,
    );
  }

  const argsEnd = HEADER_LENGTH + fixedArgsLength;
  return {
    ...descriptor,
    fixedArgs: stream.subarray(HEADER_LENGTH, argsEnd),
    messages,
    handlerData: stream.subarray(argsEnd, streamLength),
  };
}

/**
 * Reads the payload of a request and checks it against the payload hash in its core. Returns undefined for a proof-only
 * request, which has none. A missing payload is an error for any other request, and never turns it into a proof-only one.
 */
export function decodeRequestPayload(core: RelayCore, payloadFields: Fr[]): ExecutionPayload | undefined {
  if (getRelayMode(core) === 'proof-only') {
    if (payloadFields.length > 0) {
      throw new RelayCodecError('unexpected_payload', 'A proof-only request cannot have a payload');
    }
    return undefined;
  }
  const payload = decodeExecutionPayload(payloadFields);
  assertPayloadHash(core, payload);
  return payload;
}

/** Rejects a payload other than the one that a core commits to. */
export function assertPayloadHash(core: RelayCore, payload: ExecutionPayload): void {
  const payloadHash = computePayloadHash(payload);
  if (!payloadHash.equals(core.payloadHash)) {
    throw new RelayCodecError(
      'payload_hash_mismatch',
      `Payload hashes to ${payloadHash} but the request commits to ${core.payloadHash}`,
    );
  }
}

function countStreamFields(fixedArgsLength: number, handlerDataLength: number): number {
  return Math.ceil((HEADER_LENGTH + fixedArgsLength + handlerDataLength) / BYTES_PER_FIELD);
}

function assertMessageCount(count: number): void {
  if (count > MAX_RELAY_MESSAGES) {
    throw new RelayCodecError(
      'too_many_messages',
      `Payload has ${count} messages but the limit is ${MAX_RELAY_MESSAGES}`,
    );
  }
}

/** Joins the 31-byte chunks that hold the first `length` bytes of the stream. */
function readStream(fields: Fr[], length: number): Buffer {
  const count = Math.ceil(length / BYTES_PER_FIELD);
  if (count > fields.length) {
    throw new RelayCodecError('truncated_payload', `Payload needs ${count} chunks but has ${fields.length} fields`);
  }
  const chunks = fields.slice(0, count).map((field, i) => {
    const bytes = field.toBuffer();
    if (bytes[0] !== 0) {
      throw new RelayCodecError('invalid_chunk', `Payload chunk ${i} does not fit in ${BYTES_PER_FIELD} bytes`);
    }
    return bytes.subarray(1);
  });
  return Buffer.concat(chunks).subarray(0, length);
}
