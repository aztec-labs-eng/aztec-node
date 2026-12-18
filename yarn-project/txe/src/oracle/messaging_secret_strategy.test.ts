import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { Point } from '@aztec-labs/foundation/curves/grumpkin';
import {
  type MessagingSecretStrategy,
  type MessagingSecretStrategyRequest,
  defaultMessagingSecretStrategy,
} from '@aztec-labs/pxe/server';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { OnchainDeliveryMode } from '@aztec-labs/stdlib/logs';

import { makeResolveMessagingSecretStrategyHook } from './messaging_secret_strategy.js';

const SENDER = AztecAddress.fromNumberUnsafe(1);
const OTHER_ACCOUNT = AztecAddress.fromNumberUnsafe(2);

describe('makeResolveMessagingSecretStrategyHook', () => {
  it('returns undefined when no TXE strategy is configured', () => {
    expect(makeResolveMessagingSecretStrategyHook(new Map())).toBeUndefined();
  });

  it('selects a strategy by delivery mode', async () => {
    const unconstrained: MessagingSecretStrategy = { type: 'arbitrary-secret', secret: await Point.random() };
    const constrained: MessagingSecretStrategy = { type: 'new-interactive-handshake' };
    const hook = makeResolveMessagingSecretStrategyHook(
      new Map<OnchainDeliveryMode, MessagingSecretStrategy>([
        [OnchainDeliveryMode.UNCONSTRAINED, unconstrained],
        [OnchainDeliveryMode.CONSTRAINED, constrained],
      ]),
    );

    await expect(hook?.(makeRequest({ deliveryMode: OnchainDeliveryMode.UNCONSTRAINED }))).resolves.toBe(unconstrained);
    await expect(hook?.(makeRequest({ deliveryMode: OnchainDeliveryMode.CONSTRAINED }))).resolves.toBe(constrained);
  });

  it('reuses an existing handshake instead of the configured strategy', async () => {
    const hook = makeResolveMessagingSecretStrategyHook(
      new Map([[OnchainDeliveryMode.CONSTRAINED, { type: 'new-interactive-handshake' as const }]]),
    );

    await expect(
      hook?.(makeRequest({ deliveryMode: OnchainDeliveryMode.CONSTRAINED, existingHandshake: { postQuantum: false } })),
    ).resolves.toEqual({ type: 'existing-handshake' });
  });

  it('fails when the configured strategy is not available and there is no handshake', async () => {
    const hook = makeResolveMessagingSecretStrategyHook(
      new Map([[OnchainDeliveryMode.CONSTRAINED, { type: 'address-derived' as const }]]),
    );

    await expect(hook?.(makeRequest({ deliveryMode: OnchainDeliveryMode.CONSTRAINED }))).rejects.toThrow(
      'None of the messaging secret strategies [existing-handshake, address-derived] is available for constrained',
    );
  });

  it('applies a configured strategy to a self-send', async () => {
    const unconstrained: MessagingSecretStrategy = { type: 'arbitrary-secret', secret: await Point.random() };
    const hook = makeResolveMessagingSecretStrategyHook(new Map([[OnchainDeliveryMode.UNCONSTRAINED, unconstrained]]));

    await expect(
      hook?.(makeRequest({ deliveryMode: OnchainDeliveryMode.UNCONSTRAINED, recipient: SENDER })),
    ).resolves.toBe(unconstrained);
  });

  it.each([
    ['is available', true],
    ['is not available', false],
  ])(
    'defaults an unset mode to the PXE default strategy when the recipient tsk %s',
    async (_, recipientTskAvailable) => {
      const hook = makeResolveMessagingSecretStrategyHook(
        new Map([[OnchainDeliveryMode.CONSTRAINED, { type: 'new-interactive-handshake' as const }]]),
      );
      const request = makeRequest({ deliveryMode: OnchainDeliveryMode.UNCONSTRAINED, recipientTskAvailable });

      await expect(hook?.(request)).resolves.toEqual(await defaultMessagingSecretStrategy(request));
    },
  );
});

function makeRequest(overrides: Partial<MessagingSecretStrategyRequest>): MessagingSecretStrategyRequest {
  return {
    contractAddress: AztecAddress.ZERO,
    contractClassId: Fr.ZERO,
    sender: SENDER,
    recipient: OTHER_ACCOUNT,
    deliveryMode: OnchainDeliveryMode.UNCONSTRAINED,
    existingHandshake: undefined,
    recipientTskAvailable: false,
    recipientHasPostQuantumPublicKey: false,
    ...overrides,
  };
}
