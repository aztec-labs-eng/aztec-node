import { type InitialAccountData, generateSchnorrAccounts } from '@aztec-labs/accounts/testing';
import type { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { OnchainDeliveryTestContract } from '@aztec-labs/noir-test-contracts.js/OnchainDeliveryTest';
import type { ClassicalDeliveryAuthorizationRequest } from '@aztec-labs/pxe/config';
import { DeliveryMode } from '@aztec-labs/stdlib/logs';
import { jest } from '@jest/globals';

import { registerPostQuantumPublicKey } from '../../fixtures/post_quantum_public_key.js';
import { ensureHandshakeRegistryPublished } from '../../fixtures/setup.js';
import type { TestWallet } from '../../test-wallet/test_wallet.js';
import { AutomineTestContext } from '../automine_test_context.js';

// The accounts that setup creates have no post-quantum public key, and no two of them have a handshake.
describe('automine/delivery/classical_delivery', () => {
  jest.setTimeout(300_000);

  let test: AutomineTestContext;
  let wallet: TestWallet;
  let contract: OnchainDeliveryTestContract;
  let sender: AztecAddress;
  let recipients: AztecAddress[];
  let postQuantumAccount: InitialAccountData;

  // What the wallet answers when asked to authorize a delivery, and what it was asked.
  let authorizesClassicalDelivery: boolean;
  let requests: ClassicalDeliveryAuthorizationRequest[];

  beforeAll(async () => {
    authorizesClassicalDelivery = true;
    requests = [];
    [postQuantumAccount] = await generateSchnorrAccounts(1);
    test = await AutomineTestContext.setup({
      numberOfAccounts: 3,
      additionallyFundedAccounts: [postQuantumAccount],
      pxeCreationOptions: {
        hooks: {
          authorizeClassicalDelivery: request => {
            requests.push(request);
            return Promise.resolve({ authorized: authorizesClassicalDelivery });
          },
        },
      },
    });
    wallet = test.wallet;
    [sender, ...recipients] = test.accounts;

    await ensureHandshakeRegistryPublished(wallet, sender);
    ({ contract } = await OnchainDeliveryTestContract.deploy(wallet).send({ from: sender }));
  });

  afterAll(() => test?.teardown());

  beforeEach(() => {
    authorizesClassicalDelivery = true;
    requests = [];
  });

  const sendUnconstrained = (recipient: AztecAddress) =>
    contract.methods.emit_event_unconstrained(recipient, 1).send({ from: sender });
  const sendConstrained = (recipient: AztecAddress) => contract.methods.emit_event(recipient, 1).send({ from: sender });

  it.each([
    {
      name: 'unconstrained',
      recipientIndex: 0,
      deliveryMode: DeliveryMode.ONCHAIN_UNCONSTRAINED,
      send: sendUnconstrained,
    },
    { name: 'constrained', recipientIndex: 1, deliveryMode: DeliveryMode.ONCHAIN_CONSTRAINED, send: sendConstrained },
  ])(
    'authorizing one $name message does not authorize the next one with the same handshake',
    async ({ recipientIndex, deliveryMode, send }) => {
      const recipient = recipients[recipientIndex];

      // With no handshake to reuse, the message would establish one.
      authorizesClassicalDelivery = false;
      await expect(send(recipient)).rejects.toThrow('Classical delivery denied');
      expect(requests[0]).toEqual({
        contractAddress: contract.address,
        contractClassId: expect.anything(),
        recipient,
        deliveryMode,
      });

      authorizesClassicalDelivery = true;
      await send(recipient);

      authorizesClassicalDelivery = false;
      await expect(send(recipient)).rejects.toThrow('Classical delivery denied');
    },
  );

  // Constrained delivery does not support post-quantum non-interactive handshakes, so only the unconstrained message is
  // post-quantum.
  it('asks only for constrained messages to a recipient with a post-quantum public key', async () => {
    const { secret, salt, signingKey, address: recipient } = postQuantumAccount;
    await wallet.createSchnorrInitializerlessAccount(secret, salt, signingKey);
    await registerPostQuantumPublicKey(wallet, postQuantumAccount);

    authorizesClassicalDelivery = false;
    requests = [];

    await sendUnconstrained(recipient);
    expect(requests).toEqual([]);

    await expect(sendConstrained(recipient)).rejects.toThrow('Classical delivery denied');
  });
});
