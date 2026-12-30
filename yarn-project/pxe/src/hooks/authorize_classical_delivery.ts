import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- only referenced by a {@link} doc tag
import type { PostQuantumPublicKey } from '@aztec-labs/stdlib/keys';
import type { DeliveryMode } from '@aztec-labs/stdlib/logs';

import type { AuthorizationResponse } from './authorization_response.js';
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- only referenced by a {@link} doc tag
import type { ResolveMessagingSecretStrategy } from './resolve_messaging_secret_strategy.js';

/** Information about a message whose delivery requires authorization. */
export type ClassicalDeliveryAuthorizationRequest = {
  /** The contract delivering the message. */
  contractAddress: AztecAddress;
  /** The delivering contract's class ID, so wallets can apply class-level (not just per-address) policy. */
  contractClassId: Fr;
  recipient: AztecAddress;
  deliveryMode: DeliveryMode;
};

/**
 * Hook called when a contract is about to deliver a classical message (see {@link PostQuantumPublicKey}).
 *
 * Anyone who obtains the message and is able to break elliptic curve keys may be able to decrypt it. If authorization
 * is denied, the execution that delivers the message fails.
 *
 * It is called for:
 *
 * - Offchain messages to a recipient that has not registered a post-quantum public key.
 * - Onchain messages, in both delivery modes, whose secret derives from a non-interactive handshake that is not
 *   post-quantum, whether it is a new or an existing one, or from the sender's and the recipient's address keys. It
 *   does not matter whether the wallet chose that with {@link ResolveMessagingSecretStrategy} or the contract did.
 * - Onchain messages sent with an `arbitrary-secret`, which is not considered post-quantum.
 *
 * It is called for every such message, so authorizing one does not authorize later ones that use the same secret.
 * Contracts compiled against Aztec.nr prior to 6.3 do not call it at all.
 *
 * It can be called even if the recipient has registered a post-quantum public key. For example, constrained delivery
 * does not support post-quantum non-interactive handshakes, so a constrained message to another party needs a handshake
 * that is not post-quantum if the two have no interactive one.
 *
 * @example Ask the user:
 * ```ts
 * authorizeClassicalDelivery: async ({ recipient }) =>
 *   (await confirmClassicalDelivery(recipient))
 *     ? { authorized: true }
 *     : { authorized: false, reason: 'The user declined' },
 * ```
 */
export type AuthorizeClassicalDelivery = (
  request: ClassicalDeliveryAuthorizationRequest,
) => Promise<AuthorizationResponse>;
