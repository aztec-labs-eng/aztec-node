/**
 * A handshake a sender has already established with a recipient, as a contract describes it.
 *
 * TypeScript counterpart of `ExistingHandshake` in Aztec.nr.
 */
export type ExistingHandshake = {
  /** Whether the handshake's secret stays private from someone able to break elliptic curve keys. */
  postQuantum: boolean;
};
