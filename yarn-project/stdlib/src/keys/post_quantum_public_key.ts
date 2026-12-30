import type { KemPublicKey } from './kem_public_key.js';
import type { P521PublicKey } from './p521_public_key.js';

/**
 * An account's post-quantum public key.
 *
 * It holds the keys that senders establish a hybrid shared secret with the account with.
 *
 * A secret is post-quantum if someone able to break elliptic curve keys, for example with a quantum computer, cannot
 * recover it from public information, like public keys. It is otherwise classical, i.e. secure only against attacks by
 * non-quantum computers.
 *
 * An account's address identifies an elliptic curve public key, so secrets established with addresses alone (i.e. via
 * ECDH) are classical. This is why accounts register this separate key.
 *
 * A handshake or a message is post-quantum if its secret is.
 *
 * TypeScript counterpart of aztec-nr's `PostQuantumPublicKey`.
 */
export type PostQuantumPublicKey = {
  /** The key senders encapsulate to. */
  kemPublicKey: KemPublicKey;
  /** The key senders perform an ECDH exchange with. */
  p521PublicKey: P521PublicKey;
};
