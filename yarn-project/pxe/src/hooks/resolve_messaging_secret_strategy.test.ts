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

  it('offers a new post-quantum non-interactive handshake only for unconstrained delivery to a post-quantum recipient', () => {
    const strategy: MessagingSecretStrategy = { type: 'new-post-quantum-non-interactive-handshake' };

    expect(
      isMessagingSecretStrategyAvailable(
        makeRequest({ deliveryMode: OnchainDeliveryMode.UNCONSTRAINED, recipientHasPostQuantumPublicKey: true }),
        strategy,
      ),
    ).toBe(true);
    expect(
      isMessagingSecretStrategyAvailable(
        makeRequest({ deliveryMode: OnchainDeliveryMode.UNCONSTRAINED, recipientHasPostQuantumPublicKey: false }),
        strategy,
      ),
    ).toBe(false);
    expect(
      isMessagingSecretStrategyAvailable(
        makeRequest({ deliveryMode: OnchainDeliveryMode.CONSTRAINED, recipientHasPostQuantumPublicKey: true }),
        strategy,
      ),
    ).toBe(false);
  });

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
    // @ts-expect-error a wallet may return a strategy that PXE does not know
    const strategy: MessagingSecretStrategy = { type: 'unknown-strategy' };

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
  it.each([
    [OnchainDeliveryMode.UNCONSTRAINED, true],
    [OnchainDeliveryMode.UNCONSTRAINED, false],
    [OnchainDeliveryMode.CONSTRAINED, true],
    [OnchainDeliveryMode.CONSTRAINED, false],
  ])(
    'uses the recipient tsk for %s delivery over an existing handshake when it being post-quantum is %s',
    async (deliveryMode, postQuantum) => {
      await expect(
        defaultMessagingSecretStrategy(
          makeRequest({ deliveryMode, existingHandshake: { postQuantum }, recipientTskAvailable: true }),
        ),
      ).resolves.toEqual({ type: 'recipient-tsk' });
    },
  );

  it.each([OnchainDeliveryMode.UNCONSTRAINED, OnchainDeliveryMode.CONSTRAINED])(
    'reuses a post-quantum handshake for %s delivery when the recipient tsk is not available',
    async deliveryMode => {
      await expect(
        defaultMessagingSecretStrategy(
          makeRequest({ deliveryMode, existingHandshake: { postQuantum: true }, recipientTskAvailable: false }),
        ),
      ).resolves.toEqual({ type: 'existing-handshake' });
    },
  );

  it('uses the recipient tsk when there is no handshake and it is available', async () => {
    await expect(defaultMessagingSecretStrategy(makeRequest({ recipientTskAvailable: true }))).resolves.toEqual({
      type: 'recipient-tsk',
    });
  });

  it('establishes a post-quantum non-interactive handshake for unconstrained delivery to a post-quantum recipient', async () => {
    await expect(
      defaultMessagingSecretStrategy(
        makeRequest({ deliveryMode: OnchainDeliveryMode.UNCONSTRAINED, recipientHasPostQuantumPublicKey: true }),
      ),
    ).resolves.toEqual({ type: 'new-post-quantum-non-interactive-handshake' });
  });

  it('establishes a non-interactive handshake for unconstrained delivery to a recipient without a post-quantum public key', async () => {
    await expect(
      defaultMessagingSecretStrategy(
        makeRequest({ deliveryMode: OnchainDeliveryMode.UNCONSTRAINED, recipientHasPostQuantumPublicKey: false }),
      ),
    ).resolves.toEqual({ type: 'new-non-interactive-handshake' });
  });

  it('reuses a post-quantum handshake over establishing a post-quantum non-interactive handshake', async () => {
    await expect(
      defaultMessagingSecretStrategy(
        makeRequest({
          deliveryMode: OnchainDeliveryMode.UNCONSTRAINED,
          existingHandshake: { postQuantum: true },
          recipientHasPostQuantumPublicKey: true,
        }),
      ),
    ).resolves.toEqual({ type: 'existing-handshake' });
  });

  it('establishes a post-quantum non-interactive handshake over reusing a handshake that is not post-quantum', async () => {
    await expect(
      defaultMessagingSecretStrategy(
        makeRequest({
          deliveryMode: OnchainDeliveryMode.UNCONSTRAINED,
          existingHandshake: { postQuantum: false },
          recipientHasPostQuantumPublicKey: true,
        }),
      ),
    ).resolves.toEqual({ type: 'new-post-quantum-non-interactive-handshake' });
  });

  it('reuses a handshake that is not post-quantum for unconstrained delivery to a recipient without a post-quantum public key', async () => {
    await expect(
      defaultMessagingSecretStrategy(
        makeRequest({
          deliveryMode: OnchainDeliveryMode.UNCONSTRAINED,
          existingHandshake: { postQuantum: false },
          recipientHasPostQuantumPublicKey: false,
        }),
      ),
    ).resolves.toEqual({ type: 'existing-handshake' });
  });

  it('reuses a handshake that is not post-quantum for constrained delivery to a post-quantum recipient', async () => {
    await expect(
      defaultMessagingSecretStrategy(
        makeRequest({
          deliveryMode: OnchainDeliveryMode.CONSTRAINED,
          existingHandshake: { postQuantum: false },
          recipientHasPostQuantumPublicKey: true,
        }),
      ),
    ).resolves.toEqual({ type: 'existing-handshake' });
  });

  it('uses the recipient tsk over a post-quantum non-interactive handshake', async () => {
    await expect(
      defaultMessagingSecretStrategy(
        makeRequest({
          deliveryMode: OnchainDeliveryMode.UNCONSTRAINED,
          recipientTskAvailable: true,
          recipientHasPostQuantumPublicKey: true,
        }),
      ),
    ).resolves.toEqual({ type: 'recipient-tsk' });
  });

  it.each([false, true])(
    'establishes a non-interactive handshake for constrained delivery when the recipient having a post-quantum public key is %s',
    async recipientHasPostQuantumPublicKey => {
      await expect(
        defaultMessagingSecretStrategy(
          makeRequest({
            deliveryMode: OnchainDeliveryMode.CONSTRAINED,
            recipientTskAvailable: false,
            recipientHasPostQuantumPublicKey,
          }),
        ),
      ).resolves.toEqual({ type: 'new-non-interactive-handshake' });
    },
  );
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
