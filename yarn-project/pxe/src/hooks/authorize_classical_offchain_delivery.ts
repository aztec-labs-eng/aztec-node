import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';

import type { AuthorizationResponse } from './authorization_response.js';

/** Information about an offchain message that requires authorization. */
export type ClassicalOffchainDeliveryAuthorizationRequest = {
  /** The contract delivering the message. */
  contractAddress: AztecAddress;
  /** The delivering contract's class ID, so wallets can apply class-level (not just per-address) policy. */
  contractClassId: Fr;
  recipient: AztecAddress;
};

/**
 * Hook called when a contract is about to deliver a message offchain that cannot be encrypted with a post-quantum
 * secret, because the recipient has not registered a post-quantum public key.
 *
 * The message would be encrypted with a secret derived from the recipient's address key, via Diffie-Hellman. Anyone who
 * obtains the message and is able to break that key, for example with a quantum computer, can then decrypt it. If
 * authorization is denied, the execution that delivers the message fails.
 *
 * The recipient can be one of the wallet's own accounts, for example if the message is for a change note. The hook is
 * not called for messages that the contract requires to be encrypted with a post-quantum secret, as delivering those
 * fails instead.
 */
export type AuthorizeClassicalOffchainDelivery = (
  request: ClassicalOffchainDeliveryAuthorizationRequest,
) => Promise<AuthorizationResponse>;
