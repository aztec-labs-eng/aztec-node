import { Fr } from '@aztec-labs/foundation/curves/bn254';

// Keep in sync with aztec::messages::delivery::ResolvedMessagingSecretStrategy
const NEW_NON_INTERACTIVE_HANDSHAKE = 1;
const UNCONSTRAINED_SECRET = 2;
const NEW_INTERACTIVE_HANDSHAKE = 3;
const RECIPIENT_TSK = 4;
const EXISTING_HANDSHAKE = 5;

/**
 * The outcome of the wallet's {@link MessagingSecretStrategy}.
 *
 * It is either a handshake for the contract to reuse or establish, or a messaging secret. The contract derives the
 * message tag from that secret directly, so it never sees unsiloed key material.
 *
 * TypeScript counterpart of `ResolvedMessagingSecretStrategy` in Aztec.nr.
 */
export type ResolvedMessagingSecretStrategy =
  | {
      /** A handshake for the contract to reuse. */
      type: 'existing-handshake';
    }
  | {
      /** A new non-interactive handshake for the contract to establish. */
      type: 'new-non-interactive-handshake';
    }
  | {
      /** A new interactive handshake for the contract to establish. */
      type: 'new-interactive-handshake';
    }
  | {
      /**
       * A messaging secret ready to use, whose derivation the contract cannot verify. Only sound for unconstrained
       * delivery.
       */
      type: 'unconstrained-secret';
      /** The messaging secret. */
      secret: Fr;
    }
  | {
      /** The recipient's messaging secret derived from their tagging key, ready to use. */
      type: 'recipient-tsk';
      /** The recipient-tsk messaging secret. */
      secret: Fr;
    };

/**
 * Serializes a {@link ResolvedMessagingSecretStrategy} to its Noir `[kind, secret]` field layout, zero-filling absent
 * fields.
 */
export function resolvedMessagingSecretStrategyToFields(resolved: ResolvedMessagingSecretStrategy): Fr[] {
  switch (resolved.type) {
    case 'existing-handshake':
      return [new Fr(EXISTING_HANDSHAKE), Fr.ZERO];
    case 'new-non-interactive-handshake':
      return [new Fr(NEW_NON_INTERACTIVE_HANDSHAKE), Fr.ZERO];
    case 'unconstrained-secret':
      return [new Fr(UNCONSTRAINED_SECRET), resolved.secret];
    case 'new-interactive-handshake':
      return [new Fr(NEW_INTERACTIVE_HANDSHAKE), Fr.ZERO];
    case 'recipient-tsk':
      return [new Fr(RECIPIENT_TSK), resolved.secret];
    default: {
      const _exhaustive: never = resolved;
      throw new Error(
        `Unhandled resolved messaging secret strategy: ${(_exhaustive as ResolvedMessagingSecretStrategy).type}`,
      );
    }
  }
}

/** Deserializes a {@link ResolvedMessagingSecretStrategy} from its `kind` discriminant and `secret` field. */
export function resolvedMessagingSecretStrategyFromFields(kind: number, secret: Fr): ResolvedMessagingSecretStrategy {
  switch (kind) {
    case EXISTING_HANDSHAKE:
      assertAbsentSecret(kind, secret);
      return { type: 'existing-handshake' };
    case NEW_NON_INTERACTIVE_HANDSHAKE:
      assertAbsentSecret(kind, secret);
      return { type: 'new-non-interactive-handshake' };
    case NEW_INTERACTIVE_HANDSHAKE:
      assertAbsentSecret(kind, secret);
      return { type: 'new-interactive-handshake' };
    case UNCONSTRAINED_SECRET:
      return { type: 'unconstrained-secret', secret };
    case RECIPIENT_TSK:
      return { type: 'recipient-tsk', secret };
    default:
      throw new Error(`Unrecognized resolved messaging secret strategy kind: ${kind}`);
  }
}

function assertAbsentSecret(kind: number, secret: Fr): void {
  if (!secret.isZero()) {
    throw new Error(`Resolved messaging secret strategy ${kind} must not include a secret`);
  }
}
