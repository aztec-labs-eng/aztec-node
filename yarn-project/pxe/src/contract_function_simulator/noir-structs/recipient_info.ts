import type { ExistingHandshake } from './existing_handshake.js';
import type { Option } from './option.js';

/**
 * What a contract tells the wallet about a message's recipient in order to choose a messaging secret strategy.
 *
 * TypeScript counterpart of `RecipientInfo` in Aztec.nr.
 */
export type RecipientInfo = {
  /** A handshake the sender has already established with the recipient, if any. */
  existingHandshake: Option<ExistingHandshake>;
  /** Whether the recipient has registered a post-quantum public key. */
  hasPostQuantumPublicKey: boolean;
};
