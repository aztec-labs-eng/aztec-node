import { MessagingSecretKind } from '@aztec-labs/stdlib/logs';

/** The kinds whose streams a log search can select: those of the secrets PXE derives or stores itself. */
export const STREAM_KINDS: MessagingSecretKind[] = [
  MessagingSecretKind.RECIPIENT_TSK,
  MessagingSecretKind.ADDRESS_DERIVED,
  MessagingSecretKind.ARBITRARY_SECRET,
];

/** Yields to the macrotask queue, draining all pending microtasks in between. */
export const tick = () => new Promise<void>(resolve => setImmediate(resolve));
