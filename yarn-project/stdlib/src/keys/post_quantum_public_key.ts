import type { KemPublicKey } from './kem_public_key.js';
import type { P521PublicKey } from './p521_public_key.js';

/**
 * An account's post-quantum public key.
 *
 * It holds the keys that senders establish a hybrid shared secret with the account with.
 *
 * TypeScript counterpart of aztec-nr's `PostQuantumPublicKey`.
 */
export type PostQuantumPublicKey = {
  /** The key senders encapsulate to. */
  kemPublicKey: KemPublicKey;
  /** The key senders perform an ECDH exchange with. */
  p521PublicKey: P521PublicKey;
};
