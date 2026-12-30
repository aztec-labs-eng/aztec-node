/**
 * A handshake a sender has already established with a recipient, as a contract describes it.
 *
 * TypeScript counterpart of `ExistingHandshake` in Aztec.nr.
 */
export type ExistingHandshake = {
  /** Whether the handshake is post-quantum. */
  postQuantum: boolean;
};
