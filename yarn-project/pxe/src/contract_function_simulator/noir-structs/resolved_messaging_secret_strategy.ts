import { Fr } from '@aztec-labs/foundation/curves/bn254';

// Keep in sync with aztec::messages::delivery::ResolvedMessagingSecretStrategy
const NEW_NON_INTERACTIVE_HANDSHAKE = 1;
const ADDRESS_DERIVED = 2;
const NEW_INTERACTIVE_HANDSHAKE = 3;
const RECIPIENT_TSK = 4;
const EXISTING_HANDSHAKE = 5;
const ARBITRARY_SECRET = 6;
const NEW_POST_QUANTUM_NON_INTERACTIVE_HANDSHAKE = 7;

// The kinds of `ResolvedTaggingStrategy`, which Aztec.nr prior to 6.2 reads. Its kind for every secret that only
// supports unconstrained delivery has the number that ResolvedMessagingSecretStrategy gives ADDRESS_DERIVED.
const LEGACY_NEW_NON_INTERACTIVE_HANDSHAKE = 1;
const LEGACY_UNCONSTRAINED_SECRET = 2;
const LEGACY_NEW_INTERACTIVE_HANDSHAKE = 3;

/**
 * The outcome of the wallet's {@link MessagingSecretStrategy}.
 *
 * It is either a handshake for the contract to reuse or establish, or a pre messaging secret of the strategy's kind,
 * which the contract derives the messaging secret from. Pre messaging secrets are already app-siloed, so the contract
 * never sees unsiloed key material.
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
      /** A new post-quantum non-interactive handshake for the contract to establish. */
      type: 'new-post-quantum-non-interactive-handshake';
    }
  | {
      /** The address-derived pre messaging secret of the sender and the recipient. */
      type: 'address-derived';
      preMessagingSecret: Fr;
    }
  | {
      /** The pre messaging secret of a secret the wallet chose. */
      type: 'arbitrary-secret';
      preMessagingSecret: Fr;
    }
  | {
      /** The recipient's pre messaging secret derived from their tagging key. */
      type: 'recipient-tsk';
      preMessagingSecret: Fr;
    };

/**
 * Serializes a {@link ResolvedMessagingSecretStrategy} to its Noir `[kind, pre_messaging_secret]` field layout,
 * zero-filling absent fields.
 */
export function resolvedMessagingSecretStrategyToFields(resolved: ResolvedMessagingSecretStrategy): Fr[] {
  switch (resolved.type) {
    case 'existing-handshake':
      return [new Fr(EXISTING_HANDSHAKE), Fr.ZERO];
    case 'new-non-interactive-handshake':
      return [new Fr(NEW_NON_INTERACTIVE_HANDSHAKE), Fr.ZERO];
    case 'address-derived':
      return [new Fr(ADDRESS_DERIVED), resolved.preMessagingSecret];
    case 'arbitrary-secret':
      return [new Fr(ARBITRARY_SECRET), resolved.preMessagingSecret];
    case 'new-interactive-handshake':
      return [new Fr(NEW_INTERACTIVE_HANDSHAKE), Fr.ZERO];
    case 'new-post-quantum-non-interactive-handshake':
      return [new Fr(NEW_POST_QUANTUM_NON_INTERACTIVE_HANDSHAKE), Fr.ZERO];
    case 'recipient-tsk':
      return [new Fr(RECIPIENT_TSK), resolved.preMessagingSecret];
    default: {
      const _exhaustive: never = resolved;
      throw new Error(
        `Unhandled resolved messaging secret strategy: ${(_exhaustive as ResolvedMessagingSecretStrategy).type}`,
      );
    }
  }
}

/**
 * A {@link ResolvedMessagingSecretStrategy} as Aztec.nr prior to 6.2 reads it.
 *
 * Those versions use each secret as their messaging secret, and have a single kind for the secrets that only support
 * unconstrained delivery.
 */
export type LegacyResolvedMessagingSecretStrategy =
  | Extract<ResolvedMessagingSecretStrategy, { type: 'new-non-interactive-handshake' | 'new-interactive-handshake' }>
  | {
      /** A secret used as is, only sound for unconstrained delivery. */
      type: 'unconstrained-secret';
      secret: Fr;
    };

/**
 * Converts a {@link ResolvedMessagingSecretStrategy} to the legacy form it is read as. Pre messaging secrets are passed
 * as is, which makes the messages use the legacy streams of their kinds.
 *
 * Fails for an `existing-handshake`, `new-post-quantum-non-interactive-handshake` or `recipient-tsk` strategy, which
 * Aztec.nr prior to 6.2 has no kind for.
 */
export function toLegacyResolvedMessagingSecretStrategy(
  resolved: ResolvedMessagingSecretStrategy,
): LegacyResolvedMessagingSecretStrategy {
  switch (resolved.type) {
    case 'new-non-interactive-handshake':
    case 'new-interactive-handshake':
      return resolved;
    case 'address-derived':
    case 'arbitrary-secret':
      return { type: 'unconstrained-secret', secret: resolved.preMessagingSecret };
    case 'existing-handshake':
    case 'new-post-quantum-non-interactive-handshake':
    case 'recipient-tsk':
      throw new Error(`Aztec.nr prior to 6.2 cannot read the ${resolved.type} messaging secret strategy`);
    default: {
      const _exhaustive: never = resolved;
      throw new Error(
        `Unhandled resolved messaging secret strategy: ${(_exhaustive as ResolvedMessagingSecretStrategy).type}`,
      );
    }
  }
}

/** Serializes a {@link LegacyResolvedMessagingSecretStrategy} to its Noir `[kind, secret]` field layout. */
export function legacyResolvedMessagingSecretStrategyToFields(resolved: LegacyResolvedMessagingSecretStrategy): Fr[] {
  switch (resolved.type) {
    case 'new-non-interactive-handshake':
      return [new Fr(LEGACY_NEW_NON_INTERACTIVE_HANDSHAKE), Fr.ZERO];
    case 'unconstrained-secret':
      return [new Fr(LEGACY_UNCONSTRAINED_SECRET), resolved.secret];
    case 'new-interactive-handshake':
      return [new Fr(LEGACY_NEW_INTERACTIVE_HANDSHAKE), Fr.ZERO];
    default: {
      const _exhaustive: never = resolved;
      throw new Error(
        `Unhandled legacy resolved messaging secret strategy: ${(_exhaustive as LegacyResolvedMessagingSecretStrategy).type}`,
      );
    }
  }
}

/** Deserializes a {@link ResolvedMessagingSecretStrategy} from its `kind` discriminant and `pre_messaging_secret`. */
export function resolvedMessagingSecretStrategyFromFields(
  kind: number,
  preMessagingSecret: Fr,
): ResolvedMessagingSecretStrategy {
  switch (kind) {
    case EXISTING_HANDSHAKE:
      assertAbsentSecret(kind, preMessagingSecret);
      return { type: 'existing-handshake' };
    case NEW_NON_INTERACTIVE_HANDSHAKE:
      assertAbsentSecret(kind, preMessagingSecret);
      return { type: 'new-non-interactive-handshake' };
    case NEW_INTERACTIVE_HANDSHAKE:
      assertAbsentSecret(kind, preMessagingSecret);
      return { type: 'new-interactive-handshake' };
    case NEW_POST_QUANTUM_NON_INTERACTIVE_HANDSHAKE:
      assertAbsentSecret(kind, preMessagingSecret);
      return { type: 'new-post-quantum-non-interactive-handshake' };
    case ADDRESS_DERIVED:
      return { type: 'address-derived', preMessagingSecret };
    case ARBITRARY_SECRET:
      return { type: 'arbitrary-secret', preMessagingSecret };
    case RECIPIENT_TSK:
      return { type: 'recipient-tsk', preMessagingSecret };
    default:
      throw new Error(`Unrecognized resolved messaging secret strategy kind: ${kind}`);
  }
}

function assertAbsentSecret(kind: number, secret: Fr): void {
  if (!secret.isZero()) {
    throw new Error(`Resolved messaging secret strategy ${kind} must not include a secret`);
  }
}
