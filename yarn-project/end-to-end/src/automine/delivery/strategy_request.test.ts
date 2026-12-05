import { generateSchnorrAccounts } from '@aztec-labs/accounts/testing';
import { NO_FROM } from '@aztec-labs/aztec.js/account';
import type { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { RegisterPostQuantumPublicKeyInteraction } from '@aztec-labs/aztec.js/keys';
import { OnchainDeliveryTestContract } from '@aztec-labs/noir-test-contracts.js/OnchainDeliveryTest';
import { type ResolveMessagingSecretStrategy, defaultMessagingSecretStrategy } from '@aztec-labs/pxe/config';
import { deriveKeys, derivePostQuantumKeyPair } from '@aztec-labs/stdlib/keys';
import { jest } from '@jest/globals';

import { AUTOMINE_E2E_OPTS } from '../../fixtures/fixtures.js';
import { ensureHandshakeRegistryPublished, setup } from '../../fixtures/setup.js';

// Aztec.nr reads `recipientHasPostQuantumPublicKey` from the standard post-quantum public key registry, so this checks
// it against a real one, with the recipient registering its key between two sends.
describe('delivery/messaging secret strategy request', () => {
  jest.setTimeout(300_000);

  it('reports whether the recipient has registered a post-quantum public key', async () => {
    const [recipientAccount] = await generateSchnorrAccounts(1, 'schnorr');
    let recipient: AztecAddress | undefined;
    let contract: OnchainDeliveryTestContract | undefined;
    const answers: boolean[] = [];
    const hook: ResolveMessagingSecretStrategy = request => {
      if (
        recipient &&
        contract &&
        request.recipient.equals(recipient) &&
        request.contractAddress.equals(contract.address)
      ) {
        answers.push(request.recipientHasPostQuantumPublicKey);
      }
      return defaultMessagingSecretStrategy(request);
    };

    const {
      teardown,
      wallet,
      accounts: [sender],
    } = await setup(1, {
      ...AUTOMINE_E2E_OPTS,
      additionallyFundedAccounts: [recipientAccount],
      pxeCreationOptions: { hooks: { resolveMessagingSecretStrategy: hook } },
    });
    try {
      const recipientManager = await wallet.createSchnorrAccount(
        recipientAccount.secret,
        recipientAccount.salt,
        recipientAccount.signingKey,
      );
      await (await recipientManager.getDeployMethod()).send({ from: NO_FROM });
      recipient = recipientManager.address;

      await ensureHandshakeRegistryPublished(wallet, sender);
      ({ contract } = await OnchainDeliveryTestContract.deploy(wallet).send({ from: sender }));

      await contract.methods.emit_event_unconstrained(recipient, 1).send({ from: sender });

      const { masterTaggingSecretKey } = await deriveKeys(recipientAccount.secret);
      const { publicKey } = derivePostQuantumKeyPair(masterTaggingSecretKey);
      await new RegisterPostQuantumPublicKeyInteraction(wallet, recipient, publicKey).send();

      await contract.methods.emit_event_unconstrained(recipient, 2).send({ from: sender });

      expect(answers).toEqual([false, true]);
    } finally {
      await teardown();
    }
  });
});
