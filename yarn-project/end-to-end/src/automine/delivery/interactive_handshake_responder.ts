import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { HandshakeRegistryContract } from '@aztec-labs/noir-contracts.js/HandshakeRegistry';
import type {
  InteractiveHandshakeMessage,
  InteractiveHandshakeRequest,
} from '@aztec-labs/standard-contracts/handshake-registry/interactive-handshake';

import type { TestWallet } from '../../test-wallet/test_wallet.js';

/**
 * Creates the message from which the recipient discovers the interactive handshake with `sharedSecret`, reserving in
 * their PXE the tagging index of its log.
 */
export async function createInteractiveHandshakeMessage(
  { registry, recipient }: InteractiveHandshakeRequest,
  sharedSecret: Fr,
  recipientWallet: TestWallet,
): Promise<InteractiveHandshakeMessage> {
  const { index, expirationTimestamp } = await recipientWallet.reserveTaggingIndex({
    recipient,
    contractAddress: registry,
  });
  const { result: message } = await HandshakeRegistryContract.at(registry, recipientWallet)
    .methods.create_interactive_handshake_message(recipient, sharedSecret, index, expirationTimestamp)
    .simulate({ from: recipient });

  return {
    expirationTimestamp: BigInt(message.expiration_timestamp),
    rawTag: new Fr(message.raw_tag),
    salt: new Fr(message.encrypted_message.salt),
    ciphertext: message.encrypted_message.ciphertext.map((field: bigint) => new Fr(field)),
  };
}
