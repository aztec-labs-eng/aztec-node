/**
 * A kind of messaging secret that PXE derives or stores itself, which a log search selects by listing it. The values
 * match those of `MessagingSecretKind` in Aztec.nr's `messages/discovery/sync_secrets_options.nr`.
 */
export enum MessagingSecretKind {
  /** Secrets derived from the recipient's tagging secret key. */
  RECIPIENT_TSK = 1,
  /** Secrets the recipient shares with each registered sender, derived from their addresses. */
  ADDRESS_DERIVED = 2,
  /** Arbitrary secrets registered for the recipient. */
  REGISTERED_ARBITRARY_SECRET = 3,
  /**
   * Handshakes the recipient registered in their wallet by hand, not the ones a contract reads from the handshake
   * registry. Aztec.nr has no such kind: only the previous oracle versions select it.
   */
  WALLET_REGISTERED_HANDSHAKE = 4,
}

export const ALL_MESSAGING_SECRET_KINDS: MessagingSecretKind[] = [
  MessagingSecretKind.RECIPIENT_TSK,
  MessagingSecretKind.ADDRESS_DERIVED,
  MessagingSecretKind.REGISTERED_ARBITRARY_SECRET,
  MessagingSecretKind.WALLET_REGISTERED_HANDSHAKE,
];

/** Throws on a kind this PXE does not know, which a contract built with a newer Aztec.nr can send. */
export function messagingSecretKindFromNumber(kind: number): MessagingSecretKind {
  if (!(kind in MessagingSecretKind)) {
    throw new Error(`Unrecognized messaging secret kind: ${kind}`);
  }
  return kind;
}
