import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { Point } from '@aztec-labs/foundation/curves/grumpkin';
import {
  type MessagingSecretStrategy,
  type MessagingSecretStrategyRequest,
  type ResolveMessagingSecretStrategy,
  firstAvailableMessagingSecretStrategy,
} from '@aztec-labs/pxe/config';
import { LatestStandardContractAddress } from '@aztec-labs/standard-contracts/data';
import {
  parseInteractiveHandshakeRequest,
  recipientSignatureToFields,
  signInteractiveHandshake,
} from '@aztec-labs/standard-contracts/handshake-registry/interactive-handshake';
import { deriveKeys } from '@aztec-labs/stdlib/keys';
import { TX_ERROR_EXISTING_NULLIFIER } from '@aztec-labs/stdlib/tx';

import { registerPostQuantumPublicKey } from '../../fixtures/post_quantum_public_key.js';
import { createInteractiveHandshakeMessage } from './interactive_handshake_responder.js';
import { type CustomRequestResponder, type Mode, buildMessageDeliveryTest } from './onchain_delivery_harness.js';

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

  // Senders can only establish these handshakes with a recipient who has registered a post-quantum public key.
  buildMessageDeliveryTest({
    strategy: 'post-quantum non-interactive handshake',
    mode: 'unconstrained',
    senderHook: reusingAnExistingHandshakeOr({ type: 'new-post-quantum-non-interactive-handshake' }),
    recipientRegistration: (recipientWallet, _recipientAddress, _sender, recipientAccount) =>
      registerPostQuantumPublicKey(recipientWallet, recipientAccount),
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

  buildInteractiveHandshakeTest('constrained');
  buildInteractiveHandshakeTest('unconstrained');

  // The recipient PXE registers nothing about the handshakes the recipient signs: it discovers them from their
  // messages.
  function buildInteractiveHandshakeTest(mode: Mode) {
    const reusingTheHandshake = reusingAnExistingHandshakeOr({ type: 'new-interactive-handshake' });
    const newInteractiveHandshake: ResolveMessagingSecretStrategy = () =>
      Promise.resolve({ type: 'new-interactive-handshake' });
    let senderHook = reusingTheHandshake;
    let sharedSecret: Fr | undefined;
    let signedExpirationTimestamp: bigint | undefined;

    buildMessageDeliveryTest({
      strategy: 'interactive handshake',
      mode,
      senderHook: request => senderHook(request),
      customRequestResponder: interactiveHandshakeResponder(
        () => sharedSecret,
        () => signedExpirationTimestamp,
      ),
      additionalTests: getCell => {
        beforeEach(() => {
          senderHook = reusingTheHandshake;
          sharedSecret = undefined;
          signedExpirationTimestamp = undefined;
        });

        it('a PXE restored from the keys of the recipient discovers the messages', async () => {
          const { noteValues, readNoteValues, restoreRecipientWallet } = getCell();

          expect(await readNoteValues(await restoreRecipientWallet())).toEqual(expect.arrayContaining(noteValues));
        });

        it('fails to send a message if the signed expiration timestamp has passed', async () => {
          const { sender, sendNote } = getCell();
          senderHook = newInteractiveHandshake;
          signedExpirationTimestamp = 1n;

          await expect(sendNote(70n).send({ from: sender })).rejects.toThrow(
            /Expiration timestamp must be greater than the anchor block/,
          );
        });

        it('fails to send a message if the signed shared secret was already stored', async () => {
          const { contract, recipient, sender, sendNote } = getCell();
          senderHook = newInteractiveHandshake;
          sharedSecret = Fr.random();

          // Each delivery mode numbers its messages separately, so after an unconstrained first send a constrained
          // second send still starts at index 0, as a new handshake must, and only the stored shared secret rejects it.
          await contract.methods.emit_note_unconstrained(recipient, 90n).send({ from: sender });

          await expect(sendNote(91n).send({ from: sender })).rejects.toThrow(TX_ERROR_EXISTING_NULLIFIER);
        });

        it('the recipient PXE discovers the messages of a second handshake with the same sender', async () => {
          const { readNoteValues, sender, sendNote, walletRecipient } = getCell();
          senderHook = newInteractiveHandshake;
          const noteValuesBeforeSend = await readNoteValues(walletRecipient);

          await sendNote(80n).send({ from: sender });

          await walletRecipient.sync();
          expect(await readNoteValues(walletRecipient)).toEqual([...noteValuesBeforeSend, 80n]);
        });

        it('the hook is told of the post-quantum handshake over a newer classical one', async () => {
          const { readNoteValues, sender, sendNote, walletRecipient } = getCell();
          const existingHandshakes: MessagingSecretStrategyRequest['existingHandshake'][] = [];
          const recordingExistingHandshake =
            (choose: ResolveMessagingSecretStrategy): ResolveMessagingSecretStrategy =>
            request => {
              existingHandshakes.push(request.existingHandshake);
              return choose(request);
            };

          senderHook = recordingExistingHandshake(() => Promise.resolve({ type: 'new-non-interactive-handshake' }));
          await sendNote(100n).send({ from: sender });

          senderHook = recordingExistingHandshake(() => Promise.resolve({ type: 'existing-handshake' }));
          await sendNote(101n).send({ from: sender });

          // The cell's interactive handshake, both before and after the newer non-interactive one.
          expect(existingHandshakes).toEqual([{ postQuantum: true }, { postQuantum: true }]);
          await walletRecipient.sync();
          expect(await readNoteValues(walletRecipient)).toEqual(expect.arrayContaining([100n, 101n]));
        });
      },
    });
  }

  // A cell's sends after the first reuse the handshake the first one establishes.
  function reusingAnExistingHandshakeOr(strategy: MessagingSecretStrategy): ResolveMessagingSecretStrategy {
    return request => firstAvailableMessagingSecretStrategy(request, [{ type: 'existing-handshake' }, strategy]);
  }

  // Serves the registry's interactive-handshake signature request for the recipient: picks a random shared secret,
  // creates the interactive handshake message with the recipient's wallet, then answers with the signed response.
  // `getSharedSecret` and `getSignedExpirationTimestamp` override the shared secret and the expiration timestamp that
  // the recipient signs, if they return one.
  function interactiveHandshakeResponder(
    getSharedSecret: () => Fr | undefined,
    getSignedExpirationTimestamp: () => bigint | undefined,
  ): CustomRequestResponder {
    return (recipientWallet, recipientAccount, recipientCompleteAddress) => async request => {
      const parsed = parseInteractiveHandshakeRequest(request);
      if (!parsed.registry.equals(LatestStandardContractAddress.HandshakeRegistry)) {
        throw new Error(
          `Interactive-handshake signature request issued by ${parsed.registry}, expected the latest standard HandshakeRegistry at ${LatestStandardContractAddress.HandshakeRegistry}`,
        );
      }
      const sharedSecret = getSharedSecret() ?? Fr.random();
      const interactiveHandshakeMessage = await createInteractiveHandshakeMessage(
        parsed,
        sharedSecret,
        recipientWallet,
      );

      // The master message-signing secret key is deliberately never held by PXE or the key store; the wallet
      // derives it client-side from the account secret.
      const { masterMessageSigningSecretKey } = await deriveKeys(recipientAccount.secret);
      const recipientSignature = await signInteractiveHandshake(
        parsed,
        sharedSecret,
        {
          ...interactiveHandshakeMessage,
          expirationTimestamp: getSignedExpirationTimestamp() ?? interactiveHandshakeMessage.expirationTimestamp,
        },
        recipientCompleteAddress,
        masterMessageSigningSecretKey,
      );
      return recipientSignatureToFields(recipientSignature);
    };
  }
});
