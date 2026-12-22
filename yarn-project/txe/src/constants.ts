import { PRIVATE_LOG_CIPHERTEXT_LEN } from '@aztec-labs/constants';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { KemCiphertext, P521PublicKey } from '@aztec-labs/stdlib/keys';

export const DEFAULT_ADDRESS = AztecAddress.fromNumberUnsafe(42);

// This is MAX_MESSAGE_CONTENT_LEN - PRIVATE_EVENT_MSG_PLAINTEXT_RESERVED_FIELDS_LEN
export const MAX_PRIVATE_EVENT_LEN = 10;

// The length of the payloads of the messages aztec-nr emits: the x-coordinate of a masking key, a masked key share
// (a P-521 ephemeral public key and a KEM ciphertext), a masked salt and the message's ciphertext. The salt and the
// ciphertext together are as long as a private log's ciphertext (i.e. the log sans tag).
const OFFCHAIN_MESSAGE_PAYLOAD_LEN =
  1 + (P521PublicKey.SIZE_IN_FIELDS + KemCiphertext.SIZE_IN_FIELDS) + PRIVATE_LOG_CIPHERTEXT_LEN;
// Must match MAX_OFFCHAIN_EFFECT_LEN in noir-projects/aztec-nr/aztec/src/test/helpers/txe_oracles.nr.
export const MAX_OFFCHAIN_EFFECT_LEN = 2 + OFFCHAIN_MESSAGE_PAYLOAD_LEN;
