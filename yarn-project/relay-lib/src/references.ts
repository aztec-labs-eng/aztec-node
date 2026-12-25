import { MAX_L2_TO_L1_MSGS_PER_TX } from '@aztec-labs/constants';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { TxHash } from '@aztec-labs/stdlib/tx';

import { RelayCodecError } from './errors.js';
import { assertUint } from './integers.js';

/** Most messages that a request can reference, and most L2-to-L1 messages in a transaction. */
export const MAX_RELAY_MESSAGES = 8;

const HASH_BITS = 248;
const INDEX_BITS = 4;
const TX_HASH_FLAG = 1n << BigInt(HASH_BITS + INDEX_BITS);

/** Points to an L2-to-L1 message that a request depends on. */
export type MessageReference = {
  /** Leaf hash of the message, which covers its sender, recipient and content (248 bits). */
  hash: Fr;
  /** Index among all L2-to-L1 messages of its transaction. Required if the transaction repeats the message. */
  index?: number;
  /** Transaction that sent the message. Defaults to the one that sent the request. */
  txHash?: TxHash;
};

/** The L2-to-L1 messages of a transaction. */
export type TxMessages = {
  txHash: TxHash;
  /** Leaf hashes of all the messages of the transaction, in order. */
  messages: Fr[];
};

/** Where a referenced message was found. */
export type ResolvedMessageReference = Required<MessageReference>;

/** Rejects more messages than a request can reference. */
export function assertMessageCount(count: number): void {
  if (count > MAX_RELAY_MESSAGES) {
    throw new RelayCodecError(
      'too_many_messages',
      `Payload has ${count} messages but the limit is ${MAX_RELAY_MESSAGES}`,
    );
  }
}

/**
 * Rejects more references to the transaction of the request than messages it can have besides its own, which the ledger
 * sends to the vault.
 */
export function assertOwnMessageCount(references: MessageReference[]): void {
  const count = references.filter(({ txHash }) => txHash === undefined).length;
  if (count >= MAX_L2_TO_L1_MSGS_PER_TX) {
    throw new RelayCodecError(
      'too_many_messages',
      `A transaction with a request cannot send ${count} other messages, since the limit is ${MAX_L2_TO_L1_MSGS_PER_TX}`,
    );
  }
}

/** Serializes a reference to one field, or to two if it has an explicit transaction. */
export function messageReferenceToFields(reference: MessageReference): Fr[] {
  const { hash, index, txHash } = reference;
  assertUint(hash.toBigInt(), HASH_BITS, 'message hash');
  if (hash.isZero()) {
    throw new RelayCodecError('missing_message_reference', 'A message reference cannot have a zero hash');
  }
  if (index !== undefined && !isMessageIndex(index)) {
    throw new RelayCodecError('invalid_message_reference', `Invalid message index ${index}`);
  }
  const indexCode = BigInt(index === undefined ? 0 : index + 1);
  const packed = hash.toBigInt() | (indexCode << BigInt(HASH_BITS)) | (txHash ? TX_HASH_FLAG : 0n);
  return txHash ? [new Fr(packed), txHash.hash] : [new Fr(packed)];
}

/**
 * Reads a reference that starts at `offset`. A zero field is a missing reference and not padding, since no message
 * hashes to zero.
 */
export function readMessageReference(fields: Fr[], offset: number): MessageReference {
  const packed = fields.at(offset)?.toBigInt();
  if (packed === undefined) {
    throw new RelayCodecError('truncated_payload', 'Payload ends before its last message reference');
  }
  const hash = new Fr(BigInt.asUintN(HASH_BITS, packed));
  const indexCode = Number(BigInt.asUintN(INDEX_BITS, packed >> BigInt(HASH_BITS)));
  const hasTxHash = (packed & TX_HASH_FLAG) !== 0n;
  if (packed >= TX_HASH_FLAG << 1n || indexCode > MAX_RELAY_MESSAGES) {
    throw new RelayCodecError('invalid_message_reference', `Invalid message reference ${fields[offset]}`);
  }
  if (hash.isZero()) {
    throw new RelayCodecError('missing_message_reference', 'Message reference has a zero hash');
  }
  const reference: MessageReference = { hash };
  if (indexCode > 0) {
    reference.index = indexCode - 1;
  }
  if (hasTxHash) {
    const txHash = fields.at(offset + 1);
    if (txHash === undefined) {
      throw new RelayCodecError('truncated_payload', 'Payload ends before the transaction hash of a message reference');
    }
    reference.txHash = TxHash.fromField(txHash);
  }
  return reference;
}

/**
 * Finds the transaction and index of each referenced message.
 * @param references - References in the order of the payload. The result keeps it.
 * @param requestTxHash - Transaction that sent the request.
 * @param sourceTxs - Messages of the request's transaction and of every transaction that the references name.
 */
export function resolveMessageReferences(
  references: MessageReference[],
  requestTxHash: TxHash,
  sourceTxs: TxMessages[],
): ResolvedMessageReference[] {
  return references.map(reference => {
    const txHash = reference.txHash ?? requestTxHash;
    const source = sourceTxs.find(tx => tx.txHash.equals(txHash));
    if (!source) {
      throw new RelayCodecError('source_transaction_not_found', `Missing the messages of transaction ${txHash}`);
    }
    return { hash: reference.hash, index: findMessageIndex(reference, source), txHash };
  });
}

function findMessageIndex({ hash, index }: MessageReference, { txHash, messages }: TxMessages): number {
  if (index !== undefined) {
    const message: Fr | undefined = messages[index];
    if (message === undefined) {
      throw new RelayCodecError('message_index_out_of_range', `Transaction ${txHash} has no message ${index}`);
    }
    if (!message.equals(hash)) {
      throw new RelayCodecError('message_hash_mismatch', `Message ${index} of ${txHash} is ${message} and not ${hash}`);
    }
    return index;
  }
  const first = messages.findIndex(message => message.equals(hash));
  if (first === -1) {
    throw new RelayCodecError('message_not_found', `Transaction ${txHash} has no message ${hash}`);
  }
  if (messages.findLastIndex(message => message.equals(hash)) !== first) {
    throw new RelayCodecError('ambiguous_message', `Transaction ${txHash} repeats message ${hash}: an index is needed`);
  }
  return first;
}

function isMessageIndex(index: number): boolean {
  return Number.isInteger(index) && index >= 0 && index < MAX_RELAY_MESSAGES;
}
