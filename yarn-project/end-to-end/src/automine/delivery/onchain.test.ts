import type { InitialAccountData } from '@aztec-labs/accounts/testing';
import type { CompleteAddress } from '@aztec-labs/aztec.js/addresses';
import { Point } from '@aztec-labs/foundation/curves/grumpkin';
import {
  type MessagingSecretStrategy,
  type ResolveCustomRequest,
  type ResolveMessagingSecretStrategy,
  firstAvailableMessagingSecretStrategy,
} from '@aztec-labs/pxe/config';
import { deriveKeys } from '@aztec-labs/stdlib/keys';

import type { TestWallet } from '../../test-wallet/test_wallet.js';
import {
  parseInteractiveHandshakeRequest,
  recipientSignatureToFields,
  signInteractiveHandshake,
} from './interactive_handshake_responder.js';
import { buildMessageDeliveryTest } from './onchain_delivery_harness.js';

describe('onchain delivery', () => {
  let arbitrarySecret: Point;

  beforeAll(async () => {
    arbitrarySecret = await Point.random();
  });

  buildMessageDeliveryTest({
    strategy: 'non-interactive handshake',
    mode: 'constrained',
    senderHook: reusingAnExistingHandshakeOr({ type: 'new-non-interactive-handshake' }),
  });

  buildMessageDeliveryTest({
    strategy: 'non-interactive handshake',
    mode: 'unconstrained',
    senderHook: reusingAnExistingHandshakeOr({ type: 'new-non-interactive-handshake' }),
  });

  buildMessageDeliveryTest({
    strategy: 'arbitrary secret',
    mode: 'unconstrained',
    senderHook: () => Promise.resolve({ type: 'arbitrary-secret', secret: arbitrarySecret }),
    recipientRegistration: async (recipientWallet, recipientAddress) => {
      await recipientWallet.registerMessagingSecretSource({
        kind: 'arbitrary-secret',
        recipient: recipientAddress,
        secret: arbitrarySecret,
      });
    },
  });

  // With the recipient registering the sender, the recipient PXE reconstructs the address-derived tag
  // and discovers the delivery.
  buildMessageDeliveryTest({
    strategy: 'address-derived',
    mode: 'unconstrained',
    senderHook: () => Promise.resolve({ type: 'address-derived' }),
    recipientRegistration: async (recipientWallet, _recipientAddress, senderAddress) => {
      await recipientWallet.registerSender(senderAddress);
    },
  });

  // The sender tags with the recipient's key and the recipient PXE discovers the delivery with no knowledge of the
  // sender.
  buildMessageDeliveryTest({
    strategy: 'recipient tsk',
    mode: 'unconstrained',
    senderHook: () => Promise.resolve({ type: 'recipient-tsk' }),
    // The recipient must be registered in the sender's PXE to use this strategy.
    recipientSetup: 'recipient-and-sender-pxes',
  });

  buildMessageDeliveryTest({
    strategy: 'recipient tsk',
    mode: 'constrained',
    senderHook: () => Promise.resolve({ type: 'recipient-tsk' }),
    recipientSetup: 'recipient-and-sender-pxes',
  });

  // An account tags a message to itself with its own key and discovers it on its own PXE.
  buildMessageDeliveryTest({
    strategy: 'recipient tsk to self',
    mode: 'unconstrained',
    senderHook: () => Promise.resolve({ type: 'recipient-tsk' }),
    recipientSetup: 'sender',
  });

  buildMessageDeliveryTest({
    strategy: 'recipient tsk to self',
    mode: 'constrained',
    senderHook: () => Promise.resolve({ type: 'recipient-tsk' }),
    recipientSetup: 'sender',
  });

  buildMessageDeliveryTest({
    strategy: 'interactive handshake',
    mode: 'constrained',
    senderHook: reusingAnExistingHandshakeOr({ type: 'new-interactive-handshake' }),
    customRequestResponder: interactiveHandshakeResponder,
  });

  buildMessageDeliveryTest({
    strategy: 'interactive handshake',
    mode: 'unconstrained',
    senderHook: reusingAnExistingHandshakeOr({ type: 'new-interactive-handshake' }),
    customRequestResponder: interactiveHandshakeResponder,
  });

  // A cell's sends after the first reuse the handshake the first one establishes.
  function reusingAnExistingHandshakeOr(strategy: MessagingSecretStrategy): ResolveMessagingSecretStrategy {
    return request => firstAvailableMessagingSecretStrategy(request, [{ type: 'existing-handshake' }, strategy]);
  }

  // Serves the registry's interactive-handshake signature request for the recipient: registers the handshake on the
  // recipient PXE, then answers with the signed response.
  function interactiveHandshakeResponder(
    recipientWallet: TestWallet,
    recipientAccount: InitialAccountData,
    recipientCompleteAddress: CompleteAddress,
  ): ResolveCustomRequest {
    return async request => {
      const parsed = parseInteractiveHandshakeRequest(request);

      // Register before signing.
      await recipientWallet.registerMessagingSecretSource({
        kind: 'handshake',
        recipient: parsed.recipient,
        ephPk: parsed.ephPkX,
      });

      // The master message-signing secret key is deliberately never held by PXE or the key store; the wallet
      // derives it client-side from the account secret.
      const { masterMessageSigningSecretKey } = await deriveKeys(recipientAccount.secret);
      const recipientSignature = await signInteractiveHandshake(
        parsed,
        recipientCompleteAddress,
        masterMessageSigningSecretKey,
      );
      return recipientSignatureToFields(recipientSignature);
    };
  }
});
