import { MessagingSecretKind } from '@aztec-labs/stdlib/logs';

/** The kinds whose streams a log search can select: those of the secrets PXE derives or stores itself. */
export const STREAM_KINDS: MessagingSecretKind[] = [
  MessagingSecretKind.RECIPIENT_TSK,
  MessagingSecretKind.ADDRESS_DERIVED,
  MessagingSecretKind.ARBITRARY_SECRET,
];

/**
 * The kinds whose legacy streams a log search can select.
 */
export const LEGACY_STREAM_KINDS: MessagingSecretKind[] = [
  MessagingSecretKind.ADDRESS_DERIVED,
  MessagingSecretKind.ARBITRARY_SECRET,
  MessagingSecretKind.WALLET_REGISTERED_HANDSHAKE,
];

/** Throws on a kind this PXE does not know, which a contract built with a newer Aztec.nr can send. */
export function messagingSecretKindFromNumber(kind: number): MessagingSecretKind {
  if (!(kind in MessagingSecretKind)) {
    throw new Error(`Unrecognized messaging secret kind: ${kind}`);
  }
  return kind;
}
