import { PRIVATE_LOG_CIPHERTEXT_LEN } from '@aztec-labs/constants';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { KemCiphertext } from '@aztec-labs/stdlib/keys';

export const DEFAULT_ADDRESS = AztecAddress.fromNumberUnsafe(42);

// This is MAX_MESSAGE_CONTENT_LEN - PRIVATE_EVENT_MSG_PLAINTEXT_RESERVED_FIELDS_LEN
export const MAX_PRIVATE_EVENT_LEN = 10;
export const MAX_PRIVATE_EVENTS_PER_TXE_QUERY = 5;

// Arbitrarily set at 64 because we need a bound. Nothing inherent about it.
export const MAX_OFFCHAIN_EFFECTS_PER_TXE_QUERY = 64;
// The length of the payloads of the messages aztec-nr emits: an ephemeral public key's x-coordinate, a KEM ciphertext, and
// the message's own ciphertext.
const OFFCHAIN_MESSAGE_PAYLOAD_LEN = 1 + KemCiphertext.SIZE_IN_FIELDS + PRIVATE_LOG_CIPHERTEXT_LEN;
// Must match MAX_OFFCHAIN_EFFECT_LEN in noir-projects/aztec-nr/aztec/src/test/helpers/txe_oracles.nr.
export const MAX_OFFCHAIN_EFFECT_LEN = 2 + OFFCHAIN_MESSAGE_PAYLOAD_LEN;
