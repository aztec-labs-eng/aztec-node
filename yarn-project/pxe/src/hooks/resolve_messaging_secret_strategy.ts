import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { Point } from '@aztec-labs/foundation/curves/grumpkin';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { OnchainDeliveryMode } from '@aztec-labs/stdlib/logs';

// eslint-disable-next-line @typescript-eslint/no-unused-vars -- only referenced by a {@link} doc tag
import type { PXE } from '../pxe.js';
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- only referenced by a {@link} doc tag
import type { AuthorizeClassicalDelivery } from './authorize_classical_delivery.js';
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- only referenced by a {@link} doc tag
import type { ResolveCustomRequest } from './resolve_custom_request.js';

/**
 * The wallet's choice of how to derive a message's messaging secret, returned by
 * {@link ResolveMessagingSecretStrategy}. This is intent (plus, for an arbitrary secret, the raw material) - PXE
 * resolves it into either a handshake for the contract to reuse or establish, or a pre messaging secret of its kind,
 * which the contract derives the messaging secret from.
 *
 * Not every strategy is usable for every message: see {@link isMessagingSecretStrategyAvailable}.
 */
export type MessagingSecretStrategy =
  | {
      /**
       * Reuse a handshake the sender has already established with the recipient, which
       * {@link MessagingSecretStrategyRequest.existingHandshake} describes and which supports the message's delivery
       * mode. Does not reveal that a handshake was used, nor which one.
       *
       * Only usable when {@link MessagingSecretStrategyRequest.existingHandshake} is set.
       */
      type: 'existing-handshake';
    }
  | {
      /**
       * Establish a new non-interactive handshake through the onchain handshake registry. Supports both constrained
       * and unconstrained delivery modes.
       * Establishing it reveals to anyone who knows the recipient's address that someone performed a non-interactive
       * handshake with them, though not who, and that the handshake is not post-quantum. As the handshake is
       * established in the transaction that delivers the message, it also reveals that this transaction likely carries
       * a message for them, though nothing about the contents of that or any later message.
       * Anyone able to break the recipient's address key, for example with a quantum computer, can compute its secret,
       * unlike that of a `new-post-quantum-non-interactive-handshake`.
       * A `new-interactive-handshake` reveals nothing, but requires the recipient's cooperation.
       */
      type: 'new-non-interactive-handshake';
    }
  | {
      /**
       * Establish a new post-quantum non-interactive handshake through the onchain handshake registry.
       * Establishing it reveals as much as a `new-non-interactive-handshake` does, except that it shows the handshake
       * is post-quantum.
       * Unlike that of a `new-non-interactive-handshake`, its secret stays private even to someone able to break the
       * recipient's address key, for example with a quantum computer.
       *
       * Only usable for unconstrained delivery, and when
       * {@link MessagingSecretStrategyRequest.recipientHasPostQuantumPublicKey} is set.
       */
      type: 'new-post-quantum-non-interactive-handshake';
    }
  | {
      /**
       * Establish a new interactive handshake through the onchain handshake registry. Supports both constrained and
       * unconstrained delivery modes.
       * Establishing it reveals nothing about the sender or the recipient, unlike a `new-non-interactive-handshake`,
       * but requires the recipient to sign the handshake (served through the {@link ResolveCustomRequest} hook), so
       * the send fails when that request cannot be served.
       */
      type: 'new-interactive-handshake';
    }
  | {
      /**
       * Derive the secret from the sender's and the recipient's address keys, via Diffie-Hellman. Reveals nothing about
       * the sender or the recipient, and needs no handshake. Anyone able to break either party's address key, for
       * example with a quantum computer, can however compute the secret, unlike that of a `recipient-tsk` one.
       *
       * Only usable for unconstrained delivery. The recipient only finds the message if their PXE looks for messages
       * from the sender, which it does for its own accounts and for the senders registered with
       * {@link PXE.registerMessagingSecretSource}: the recipient must know to expect messages from the sender.
       */
      type: 'address-derived';
    }
  | {
      /**
       * Derive the secret from the recipient's tagging key, regardless of the sender. Supports both constrained and
       * unconstrained delivery modes. Reveals nothing about the sender or the recipient, even to someone able to break
       * the recipient's address key, for example with a quantum computer, as the tagging key is independent of it.
       *
       * Only usable when {@link MessagingSecretStrategyRequest.recipientTskAvailable} is set, typically for a local
       * account such as the sender itself. Contracts compiled against Aztec.nr prior to 6.3 cannot use it: they get an
       * address-derived secret for an unconstrained self-send, and a non-interactive handshake for any other message.
       */
      type: 'recipient-tsk';
    }
  | {
      /**
       * A raw shared secret point the two parties already share offchain (e.g. coordinated out-of-band), supplied by
       * the wallet. Reveals nothing about the sender or the recipient.
       *
       * Only usable for unconstrained delivery, since nothing onchain proves the recipient knows it.
       */
      type: 'arbitrary-secret';
      /** The raw (un-siloed) shared secret point to derive the tag from. */
      secret: Point;
    };

/** @deprecated Use {@link MessagingSecretStrategy}. */
export type TaggingSecretStrategy = MessagingSecretStrategy;

/** Information about the message delivery requesting a messaging secret strategy. */
export type MessagingSecretStrategyRequest = {
  contractAddress: AztecAddress;
  /**
   * The contract class ID of the executing contract, so wallets can apply class-level (not just per-address) policy.
   */
  contractClassId: Fr;
  sender: AztecAddress;
  recipient: AztecAddress;
  deliveryMode: OnchainDeliveryMode;
  /**
   * A handshake the sender has already established with the recipient that supports the message's delivery mode,
   * which the `existing-handshake` strategy reuses, or `undefined` if there is none. It is the newest such handshake
   * that is post-quantum, or the newest if none is. This includes a handshake established earlier in the same
   * transaction.
   */
  existingHandshake:
    | {
        /**
         * Whether the handshake's secret stays private from someone able to break elliptic curve keys, for example with
         * a quantum computer. This is `true` for a post-quantum non-interactive handshake and for an interactive one,
         * and `false` for a non-interactive handshake that is not post-quantum.
         */
        postQuantum: boolean;
      }
    | undefined;
  /**
   * Whether PXE holds the recipient's keys and the recipient is in the execution's scopes, which dictates whether the
   * `recipient-tsk` strategy can be used.
   */
  recipientTskAvailable: boolean;
  /** Whether the recipient has registered a post-quantum public key. */
  recipientHasPostQuantumPublicKey: boolean;
};

/** @deprecated Use {@link MessagingSecretStrategyRequest}. */
export type TaggingSecretStrategyRequest = MessagingSecretStrategyRequest;

/**
 * Returns whether PXE can carry out `strategy` for the message `request` describes.
 *
 * A `new-interactive-handshake` is always available, as only the wallet knows whether it can get the recipient's
 * signature.
 */
export function isMessagingSecretStrategyAvailable(
  request: Omit<MessagingSecretStrategyRequest, 'contractClassId'>,
  strategy: MessagingSecretStrategy,
): boolean {
  switch (strategy.type) {
    case 'existing-handshake':
      return request.existingHandshake !== undefined;
    case 'new-non-interactive-handshake':
    case 'new-interactive-handshake':
      return true;
    case 'recipient-tsk':
      return request.recipientTskAvailable;
    case 'new-post-quantum-non-interactive-handshake':
      return request.deliveryMode === OnchainDeliveryMode.UNCONSTRAINED && request.recipientHasPostQuantumPublicKey;
    case 'address-derived':
    case 'arbitrary-secret':
      return request.deliveryMode === OnchainDeliveryMode.UNCONSTRAINED;
    default: {
      const _exhaustive: never = strategy;
      throw new Error(`Unhandled messaging secret strategy: ${(_exhaustive as MessagingSecretStrategy).type}`);
    }
  }
}

/**
 * Returns the first of `preferences` that PXE can carry out for the message `request` describes.
 *
 * Fails if none of them is available.
 *
 * @example Reuse an existing handshake, or establish an interactive one, and fail otherwise:
 * ```ts
 * resolveMessagingSecretStrategy: request =>
 *   firstAvailableMessagingSecretStrategy(request, [
 *     { type: 'existing-handshake' },
 *     { type: 'new-interactive-handshake' },
 *   ]),
 * ```
 */
export function firstAvailableMessagingSecretStrategy(
  request: Omit<MessagingSecretStrategyRequest, 'contractClassId'>,
  preferences: MessagingSecretStrategy[],
): Promise<MessagingSecretStrategy> {
  const strategy = preferences.find(preference => isMessagingSecretStrategyAvailable(request, preference));
  return strategy
    ? Promise.resolve(strategy)
    : Promise.reject(
        new Error(
          `None of the messaging secret strategies [${preferences.map(({ type }) => type).join(', ')}] is available ` +
            `for ${request.deliveryMode} delivery from ${request.sender} to ${request.recipient} in contract ` +
            `${request.contractAddress}`,
        ),
      );
}

/**
 * The strategy PXE applies when no {@link ResolveMessagingSecretStrategy} hook is configured, for a hook to fall back
 * to.
 *
 * It prefers the strategies whose secret stays private from someone able to break elliptic curve keys, for example with
 * a quantum computer, to those whose secret does not. It is the first available of:
 *
 * 1. `recipient-tsk`.
 * 2. `existing-handshake`, if the handshake is post-quantum.
 * 3. `new-post-quantum-non-interactive-handshake`. Later unconstrained messages reuse this handshake.
 * 4. `existing-handshake`, if the handshake is not post-quantum.
 * 5. `new-non-interactive-handshake`.
 */
export function defaultMessagingSecretStrategy(
  request: Omit<MessagingSecretStrategyRequest, 'contractClassId'>,
): Promise<MessagingSecretStrategy> {
  return firstAvailableMessagingSecretStrategy(request, [
    { type: 'recipient-tsk' },
    ...(request.existingHandshake?.postQuantum ? [{ type: 'existing-handshake' as const }] : []),
    { type: 'new-post-quantum-non-interactive-handshake' },
    { type: 'existing-handshake' },
    { type: 'new-non-interactive-handshake' },
  ]);
}

/** @deprecated Use {@link defaultMessagingSecretStrategy}. */
export const defaultTaggingSecretStrategy = defaultMessagingSecretStrategy;

/**
 * Hook returning the {@link MessagingSecretStrategy} for an outgoing message.
 *
 * PXE calls it for every message a contract delivers onchain without choosing the derivation itself. Hooks typically
 * follow one of these patterns:
 *
 * - A preference list: {@link firstAvailableMessagingSecretStrategy} returns the first available strategy.
 * - Overrides: special-case some messages and return {@link defaultMessagingSecretStrategy} for the rest.
 * - Custom logic, such as asking the user, based on the request's fields.
 *
 * To refuse messages whose messaging secret is not post-quantum, use {@link AuthorizeClassicalDelivery} instead, which
 * PXE calls when such a secret is used.
 */
export type ResolveMessagingSecretStrategy = (
  request: MessagingSecretStrategyRequest,
) => Promise<MessagingSecretStrategy>;

/** @deprecated Use {@link ResolveMessagingSecretStrategy}. */
export type ResolveTaggingSecretStrategy = ResolveMessagingSecretStrategy;
