import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { Point } from '@aztec-labs/foundation/curves/grumpkin';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { OnchainDeliveryMode } from '@aztec-labs/stdlib/logs';

import {
  type MessagingSecretStrategy,
  type MessagingSecretStrategyRequest,
  defaultMessagingSecretStrategy,
  firstAvailableMessagingSecretStrategy,
  isMessagingSecretStrategyAvailable,
} from './resolve_messaging_secret_strategy.js';

describe('isMessagingSecretStrategyAvailable', () => {
  it.each([OnchainDeliveryMode.UNCONSTRAINED, OnchainDeliveryMode.CONSTRAINED])(
    'offers an existing handshake for %s delivery only when there is one',
    deliveryMode => {
      const strategy: MessagingSecretStrategy = { type: 'existing-handshake' };

      expect(
        isMessagingSecretStrategyAvailable(
          makeRequest({ deliveryMode, existingHandshake: { postQuantum: false } }),
          strategy,
        ),
      ).toBe(true);
      expect(
        isMessagingSecretStrategyAvailable(makeRequest({ deliveryMode, existingHandshake: undefined }), strategy),
      ).toBe(false);
    },
  );

  it.each([OnchainDeliveryMode.UNCONSTRAINED, OnchainDeliveryMode.CONSTRAINED])(
    'offers the recipient tsk for %s delivery only when it is available',
    deliveryMode => {
      const strategy: MessagingSecretStrategy = { type: 'recipient-tsk' };

      expect(
        isMessagingSecretStrategyAvailable(makeRequest({ deliveryMode, recipientTskAvailable: true }), strategy),
      ).toBe(true);
      expect(
        isMessagingSecretStrategyAvailable(makeRequest({ deliveryMode, recipientTskAvailable: false }), strategy),
      ).toBe(false);
    },
  );

  it.each([OnchainDeliveryMode.UNCONSTRAINED, OnchainDeliveryMode.CONSTRAINED])(
    'offers new handshakes for %s delivery even when a handshake exists',
    deliveryMode => {
      const request = makeRequest({ deliveryMode, existingHandshake: { postQuantum: false } });

      expect(isMessagingSecretStrategyAvailable(request, { type: 'new-non-interactive-handshake' })).toBe(true);
      expect(isMessagingSecretStrategyAvailable(request, { type: 'new-interactive-handshake' })).toBe(true);
    },
  );

  it('offers the address-derived and arbitrary secrets for unconstrained delivery only', async () => {
    const strategies: MessagingSecretStrategy[] = [
      { type: 'address-derived' },
      { type: 'arbitrary-secret', secret: await Point.random() },
    ];
    for (const strategy of strategies) {
      expect(
        isMessagingSecretStrategyAvailable(makeRequest({ deliveryMode: OnchainDeliveryMode.UNCONSTRAINED }), strategy),
      ).toBe(true);
      expect(
        isMessagingSecretStrategyAvailable(makeRequest({ deliveryMode: OnchainDeliveryMode.CONSTRAINED }), strategy),
      ).toBe(false);
    }
  });

  it('fails for a strategy it does not know', () => {
    const strategy = { type: 'unknown-strategy' } as unknown as MessagingSecretStrategy;

    expect(() => isMessagingSecretStrategyAvailable(makeRequest(), strategy)).toThrow(
      'Unhandled messaging secret strategy: unknown-strategy',
    );
  });
});

describe('firstAvailableMessagingSecretStrategy', () => {
  it('returns the first available preference', async () => {
    const request = makeRequest({ deliveryMode: OnchainDeliveryMode.CONSTRAINED, existingHandshake: undefined });

    await expect(
      firstAvailableMessagingSecretStrategy(request, [
        { type: 'existing-handshake' },
        { type: 'address-derived' },
        { type: 'new-interactive-handshake' },
        { type: 'new-non-interactive-handshake' },
      ]),
    ).resolves.toEqual({ type: 'new-interactive-handshake' });
  });

  it('fails naming the preferences and the message when none is available', async () => {
    const request = makeRequest({ deliveryMode: OnchainDeliveryMode.CONSTRAINED, recipientTskAvailable: false });

    await expect(
      firstAvailableMessagingSecretStrategy(request, [{ type: 'recipient-tsk' }, { type: 'address-derived' }]),
    ).rejects.toThrow(
      `None of the messaging secret strategies [recipient-tsk, address-derived] is available for ` +
        `constrained delivery from ${request.sender} to ${request.recipient} in contract ${request.contractAddress}`,
    );
  });

  it('fails for an empty preference list', async () => {
    await expect(firstAvailableMessagingSecretStrategy(makeRequest(), [])).rejects.toThrow(
      'None of the messaging secret strategies []',
    );
  });
});

describe('defaultMessagingSecretStrategy', () => {
  it.each([OnchainDeliveryMode.UNCONSTRAINED, OnchainDeliveryMode.CONSTRAINED])(
    'reuses an existing handshake for %s delivery, even when the recipient tsk is available',
    async deliveryMode => {
      await expect(
        defaultMessagingSecretStrategy(
          makeRequest({ deliveryMode, existingHandshake: { postQuantum: false }, recipientTskAvailable: true }),
        ),
      ).resolves.toEqual({ type: 'existing-handshake' });
    },
  );

  it('uses the recipient tsk when there is no handshake and it is available', async () => {
    await expect(defaultMessagingSecretStrategy(makeRequest({ recipientTskAvailable: true }))).resolves.toEqual({
      type: 'recipient-tsk',
    });
  });

  it('establishes a non-interactive handshake without a handshake or an available recipient tsk', async () => {
    await expect(defaultMessagingSecretStrategy(makeRequest({ recipientTskAvailable: false }))).resolves.toEqual({
      type: 'new-non-interactive-handshake',
    });
  });
});

function makeRequest(overrides: Partial<MessagingSecretStrategyRequest> = {}): MessagingSecretStrategyRequest {
  return {
    contractAddress: AztecAddress.fromNumberUnsafe(1),
    contractClassId: Fr.ZERO,
    sender: AztecAddress.fromNumberUnsafe(2),
    recipient: AztecAddress.fromNumberUnsafe(3),
    deliveryMode: OnchainDeliveryMode.UNCONSTRAINED,
    existingHandshake: undefined,
    recipientTskAvailable: false,
    recipientHasPostQuantumPublicKey: false,
    ...overrides,
  };
}
