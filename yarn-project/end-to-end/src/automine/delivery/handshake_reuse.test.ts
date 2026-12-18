import {
  type MessagingSecretStrategy,
  type MessagingSecretStrategyRequest,
  type ResolveMessagingSecretStrategy,
  firstAvailableMessagingSecretStrategy,
} from '@aztec-labs/pxe/config';
import { OnchainDeliveryMode } from '@aztec-labs/stdlib/logs';

import { buildMessageDeliveryTest } from './onchain_delivery_harness.js';

// Pins handshake reuse: a handshake bootstrapped under one delivery mode is reported to the wallet, and reused when the
// other mode sends next and by the later sends of the tx that bootstraps it, except when the wallet chooses to establish
// a new one.
describe('handshake_reuse', () => {
  const forwardRequests: MessagingSecretStrategyRequest[] = [];
  buildMessageDeliveryTest({
    strategy: 'non-interactive handshake',
    mode: { events: 'constrained', notes: 'unconstrained' },
    senderHook: recordingHook(forwardRequests, [
      { type: 'existing-handshake' },
      { type: 'new-non-interactive-handshake' },
    ]),
    additionalTests: () => {
      it('the hook is told about the handshake on every send after the constrained one bootstrapping it', () => {
        expect(summarize(forwardRequests)).toEqual([
          { deliveryMode: OnchainDeliveryMode.CONSTRAINED, existingHandshake: false },
          { deliveryMode: OnchainDeliveryMode.CONSTRAINED, existingHandshake: true },
          { deliveryMode: OnchainDeliveryMode.CONSTRAINED, existingHandshake: true },
          { deliveryMode: OnchainDeliveryMode.UNCONSTRAINED, existingHandshake: true },
          { deliveryMode: OnchainDeliveryMode.UNCONSTRAINED, existingHandshake: true },
          { deliveryMode: OnchainDeliveryMode.UNCONSTRAINED, existingHandshake: true },
        ]);
      });
    },
  });

  // Reverse direction also pins the constrained sequence to a fresh index 0 after an unconstrained bootstrap; a leaked
  // unconstrained counter would make the first constrained send require a predecessor nullifier that does not exist.
  const reverseRequests: MessagingSecretStrategyRequest[] = [];
  buildMessageDeliveryTest({
    strategy: 'non-interactive handshake',
    mode: { events: 'unconstrained', notes: 'constrained' },
    senderHook: recordingHook(reverseRequests, [
      { type: 'existing-handshake' },
      { type: 'new-non-interactive-handshake' },
    ]),
    additionalTests: () => {
      it('the hook is told about the handshake on every send after the unconstrained one bootstrapping it', () => {
        expect(summarize(reverseRequests)).toEqual([
          { deliveryMode: OnchainDeliveryMode.UNCONSTRAINED, existingHandshake: false },
          { deliveryMode: OnchainDeliveryMode.UNCONSTRAINED, existingHandshake: true },
          { deliveryMode: OnchainDeliveryMode.UNCONSTRAINED, existingHandshake: true },
          { deliveryMode: OnchainDeliveryMode.CONSTRAINED, existingHandshake: true },
          { deliveryMode: OnchainDeliveryMode.CONSTRAINED, existingHandshake: true },
          { deliveryMode: OnchainDeliveryMode.CONSTRAINED, existingHandshake: true },
        ]);
      });
    },
  });

  // Within one tx, the sends after the first reuse the handshake it bootstraps while that handshake is still pending. The
  // first constrained send proves the pending handshake against the registry, and the next constrained send proves its
  // pending predecessor's sequence nullifier.
  const sameTxReverseRequests: MessagingSecretStrategyRequest[] = [];
  buildMessageDeliveryTest({
    strategy: 'non-interactive handshake',
    mode: { events: 'unconstrained', notes: 'constrained' },
    txs: 'one for all sends',
    senderHook: recordingHook(sameTxReverseRequests, [
      { type: 'existing-handshake' },
      { type: 'new-non-interactive-handshake' },
    ]),
    additionalTests: () => {
      it('the hook is told about the pending handshake on every send after the unconstrained one bootstrapping it', () => {
        expect(summarize(sameTxReverseRequests)).toEqual([
          { deliveryMode: OnchainDeliveryMode.UNCONSTRAINED, existingHandshake: false },
          { deliveryMode: OnchainDeliveryMode.UNCONSTRAINED, existingHandshake: true },
          { deliveryMode: OnchainDeliveryMode.CONSTRAINED, existingHandshake: true },
          { deliveryMode: OnchainDeliveryMode.CONSTRAINED, existingHandshake: true },
        ]);
      });
    },
  });

  // The wallet is told about a handshake on every send after the first, and never reuses it. The recipient must find
  // each message under a handshake of its own.
  const newHandshakeRequests: MessagingSecretStrategyRequest[] = [];
  buildMessageDeliveryTest({
    strategy: 'new non-interactive handshake on every send',
    mode: { events: 'constrained', notes: 'unconstrained' },
    senderHook: recordingHook(newHandshakeRequests, [{ type: 'new-non-interactive-handshake' }]),
    additionalTests: getCell => {
      it('the hook is told about a handshake on every send after the first', () => {
        expect(summarize(newHandshakeRequests)).toEqual([
          { deliveryMode: OnchainDeliveryMode.CONSTRAINED, existingHandshake: false },
          { deliveryMode: OnchainDeliveryMode.CONSTRAINED, existingHandshake: true },
          { deliveryMode: OnchainDeliveryMode.CONSTRAINED, existingHandshake: true },
          { deliveryMode: OnchainDeliveryMode.UNCONSTRAINED, existingHandshake: true },
          { deliveryMode: OnchainDeliveryMode.UNCONSTRAINED, existingHandshake: true },
          { deliveryMode: OnchainDeliveryMode.UNCONSTRAINED, existingHandshake: true },
        ]);
      });

      it.each(['constrained', 'unconstrained'])(
        'a send with %s delivery establishes the handshake later constrained sends reuse',
        async mode => {
          const { contract, sender, recipient } = getCell();
          const readHandshakeSecret = async () => {
            const { result } = await contract.methods
              .get_messaging_secret(sender, recipient)
              .simulate({ from: sender });
            return result;
          };

          const secretBeforeSend = await readHandshakeSecret();
          expect(secretBeforeSend).toBeDefined();

          const send =
            mode === 'constrained'
              ? contract.methods.emit_event(recipient, 1)
              : contract.methods.emit_event_unconstrained(recipient, 1);
          await send.send({ from: sender });

          const secretAfterSend = await readHandshakeSecret();
          expect(secretAfterSend).toBeDefined();
          expect(secretAfterSend).not.toEqual(secretBeforeSend);
        },
      );
    },
  });

  // Picks the first available of `preferences`, recording every request it gets.
  function recordingHook(
    requests: MessagingSecretStrategyRequest[],
    preferences: MessagingSecretStrategy[],
  ): ResolveMessagingSecretStrategy {
    return request => {
      requests.push(request);
      return firstAvailableMessagingSecretStrategy(request, preferences);
    };
  }

  function summarize(requests: MessagingSecretStrategyRequest[]) {
    return requests.map(({ deliveryMode, existingHandshake }) => ({
      deliveryMode,
      existingHandshake: existingHandshake !== undefined,
    }));
  }
});
