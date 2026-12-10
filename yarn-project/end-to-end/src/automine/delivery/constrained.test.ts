import { generateSchnorrAccounts } from '@aztec-labs/accounts/testing';
import { NO_FROM } from '@aztec-labs/aztec.js/account';
import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { BatchCall } from '@aztec-labs/aztec.js/contracts';
import type { Wallet } from '@aztec-labs/aztec.js/wallet';
import { Fq, Fr } from '@aztec-labs/foundation/curves/bn254';
import { Point } from '@aztec-labs/foundation/curves/grumpkin';
import { HandshakeRegistryContract } from '@aztec-labs/noir-contracts.js/HandshakeRegistry';
import { OnchainDeliveryTestContract } from '@aztec-labs/noir-test-contracts.js/OnchainDeliveryTest';
import { UtilityExecutionOracle } from '@aztec-labs/pxe/simulator';
import { STANDARD_HANDSHAKE_REGISTRY_ADDRESS } from '@aztec-labs/standard-contracts/handshake-registry/constants';
import {
  computeAddressSecret,
  deriveMasterIncomingViewingSecretKey,
  derivePublicKeyFromSecretKey,
} from '@aztec-labs/stdlib/keys';
import { deriveEcdhSharedSecretPoint } from '@aztec-labs/stdlib/logs';
import { TX_ERROR_EXISTING_NULLIFIER } from '@aztec-labs/stdlib/tx';
import { jest } from '@jest/globals';

import { AUTOMINE_E2E_OPTS } from '../../fixtures/fixtures.js';
import { ensureHandshakeRegistryPublished, setup } from '../../fixtures/setup.js';
import type { TestWallet } from '../../test-wallet/test_wallet.js';

// Keep in sync with aztec::messages::delivery::OnchainDeliveryMode.
const ONCHAIN_CONSTRAINED_DELIVERY_MODE = { inner: 3 };

// Delivery-method-specific tests that don't fit the generic (strategy, mode) matrix in `onchain.test.ts`
describe('delivery/constrained', () => {
  jest.setTimeout(300_000);

  let teardown: () => Promise<void>;
  let wallet: Wallet;
  let sender: AztecAddress;
  let recipient: AztecAddress;
  let batchRecipient: AztecAddress;
  let batchRecipient2: AztecAddress;
  let batchRecipient3: AztecAddress;
  let batchRecipient4: AztecAddress;
  let contract: OnchainDeliveryTestContract;
  let registry: HandshakeRegistryContract;

  beforeAll(async () => {
    ({
      teardown,
      wallet,
      accounts: [sender, recipient, batchRecipient, batchRecipient2, batchRecipient3, batchRecipient4],
    } = await setup(6, { ...AUTOMINE_E2E_OPTS }));

    await ensureHandshakeRegistryPublished(wallet, sender);
    ({ contract } = await OnchainDeliveryTestContract.deploy(wallet).send({ from: sender }));
    registry = HandshakeRegistryContract.at(STANDARD_HANDSHAKE_REGISTRY_ADDRESS, wallet);
  });

  afterAll(() => teardown());

  it('reuses an existing standard-registry constrained handshake', async () => {
    await contract.methods.emit_note(recipient, 1).send({ from: sender });

    const { result: secretAfterFirstSend } = await contract.methods
      .get_messaging_secret(sender, recipient)
      .simulate({ from: sender });
    expect(secretAfterFirstSend).toBeDefined();

    await contract.methods.emit_event(recipient, 1).send({ from: sender });

    const { result: secret } = await contract.methods
      .get_messaging_secret(sender, recipient)
      .simulate({ from: sender });
    // The second send reuses the handshake rather than bootstrapping a new one: the secret is unchanged.
    expect(secret).toEqual(secretAfterFirstSend);

    const { result: index } = await contract.methods
      .next_index_for_secret(secret, ONCHAIN_CONSTRAINED_DELIVERY_MODE)
      .simulate({ from: sender });

    expect(index).toEqual(2n);
  });

  // Constrained sends to one recipient form a strictly ordered sequence, so concurrent and batched sends behave
  // differently: parallel txs collide on the shared index nullifier, while sends batched into one tx extend a single
  // sequence, on an established handshake or on one the batch's first send bootstraps. Each test uses its own
  // recipient.
  describe('concurrency and batching', () => {
    // Constrained sends on one handshake are strictly ordered: every send emits a nullifier keyed only on
    // `(sender, recipient, secret, index)`. Two sends fired in parallel on an established handshake read the same index
    // and collide, so one tx is rejected. Marked `it.failing` because this is a protocol limitation, not a bug: it
    // documents the constraint and will start failing (prompting its removal) if parallel sends to a single pair ever
    // become supported. The working alternative is the batched test below.
    it.failing('cannot fan out constrained sends on the same sequence in parallel', async () => {
      await registry.methods.non_interactive_handshake(sender, recipient).send({ from: sender });
      await Promise.all([
        contract.methods.emit_note(recipient, 1).send({ from: sender }),
        contract.methods.emit_note(recipient, 1).send({ from: sender }),
      ]);
    });

    // CAN batch (1): a contract call may emit several constrained messages to one recipient in a single tx; each
    // later emit proves the previous nullifier as a same-tx pending nullifier. The handshake is established in an
    // earlier tx, so the first emit proves it against the registry; a fresh recipient starts at index 0, so two emits
    // land indices 0 and 1 and the next index is 2.
    it('lands multiple constrained sends from a single contract call on an established handshake', async () => {
      await registry.methods.non_interactive_handshake(sender, batchRecipient).send({ from: sender });

      await contract.methods.emit_two_events(batchRecipient).send({ from: sender });

      const { result: secret } = await contract.methods
        .get_messaging_secret(sender, batchRecipient)
        .simulate({ from: sender });
      expect(secret).toBeDefined();

      const { result: index } = await contract.methods
        .next_index_for_secret(secret, ONCHAIN_CONSTRAINED_DELIVERY_MODE)
        .simulate({ from: sender });
      expect(index).toEqual(2n);
    });

    // CAN batch (2): client-side BatchCall aggregates separate calls into one tx with the same effect. The two
    // emit_note calls that fail as parallel txs (above) succeed batched, given an established handshake.
    it('lands the same two sends when aggregated into one tx with BatchCall', async () => {
      await registry.methods.non_interactive_handshake(sender, batchRecipient2).send({ from: sender });

      await new BatchCall(wallet, [
        contract.methods.emit_note(batchRecipient2, 1),
        contract.methods.emit_note(batchRecipient2, 1),
      ]).send({ from: sender });

      const { result: secret } = await contract.methods
        .get_messaging_secret(sender, batchRecipient2)
        .simulate({ from: sender });
      expect(secret).toBeDefined();

      const { result: index } = await contract.methods
        .next_index_for_secret(secret, ONCHAIN_CONSTRAINED_DELIVERY_MODE)
        .simulate({ from: sender });
      expect(index).toEqual(2n);
    });

    // CAN batch (3): sends to a brand-new recipient in one contract call share the handshake the first one bootstraps.
    // The registry lookup finds that handshake while it is still pending, and the default strategy reuses it, so both
    // emits land on one sequence and the next index is 2. A re-handshake would mint a fresh secret holding a single log,
    // at next index 1.
    it('reuses the handshake the first send bootstraps for a new recipient in the same tx', async () => {
      await contract.methods.emit_two_events(batchRecipient3).send({ from: sender });

      const { result: secret } = await contract.methods
        .get_messaging_secret(sender, batchRecipient3)
        .simulate({ from: sender });
      expect(secret).toBeDefined();

      const { result: index } = await contract.methods
        .next_index_for_secret(secret, ONCHAIN_CONSTRAINED_DELIVERY_MODE)
        .simulate({ from: sender });
      expect(index).toEqual(2n);
    });

    // The same holds via client-side BatchCall, where the second emit_note is a separate call in the tx.
    it('reuses the handshake the first BatchCall send bootstraps for a new recipient', async () => {
      await new BatchCall(wallet, [
        contract.methods.emit_note(batchRecipient4, 1),
        contract.methods.emit_note(batchRecipient4, 1),
      ]).send({ from: sender });

      const { result: secret } = await contract.methods
        .get_messaging_secret(sender, batchRecipient4)
        .simulate({ from: sender });
      expect(secret).toBeDefined();

      const { result: index } = await contract.methods
        .next_index_for_secret(secret, ONCHAIN_CONSTRAINED_DELIVERY_MODE)
        .simulate({ from: sender });
      expect(index).toEqual(2n);
    });
  });
});

// This test builds its own PXE via setup() rather than reusing the wallet from the describe block above, because
// it needs a resolveMessagingSecretStrategy hook that only exists as a PXE-creation-time option.
describe('delivery/constrained: rejects unsound sources', () => {
  jest.setTimeout(300_000);

  it('rejects a constrained send backed by an arbitrary secret', async () => {
    const {
      teardown,
      wallet,
      accounts: [sender, recipient],
    } = await setup(2, {
      ...AUTOMINE_E2E_OPTS,
      pxeCreationOptions: {
        hooks: {
          resolveMessagingSecretStrategy: async () => ({ type: 'arbitrary-secret', secret: await Point.random() }),
        },
      },
    });
    try {
      await ensureHandshakeRegistryPublished(wallet, sender);
      const { contract } = await OnchainDeliveryTestContract.deploy(wallet).send({ from: sender });
      await expect(contract.methods.emit_event(recipient, 1).send({ from: sender })).rejects.toThrow(
        'chose the arbitrary-secret strategy, which is not available for constrained delivery',
      );
    } finally {
      await teardown();
    }
  });
});

// Regression test: a recipient must not be able to store a second handshake with an honest handshake's secret, which
// would let it emit logs under that handshake's constrained tags. The ECDH secret is symmetric, so the recipient can
// reproduce it as the sender of a handshake addressed to the honest handshake's ephemeral key. The test forces both
// ephemeral keys via the same `getRandomField` oracle that unit tests mock, intercepted at the PXE, as a real attacker
// does for its own by running its own PXE.
describe('constrained delivery handshake forgery', () => {
  jest.setTimeout(300_000);

  let teardown: () => Promise<void>;
  let wallet: TestWallet;
  let alice: AztecAddress;
  let bob: AztecAddress;
  let bobAddressSecret: Fq;
  let registry: HandshakeRegistryContract;

  beforeAll(async () => {
    const [bobAccount] = await generateSchnorrAccounts(1, 'schnorr');
    ({
      teardown,
      wallet,
      accounts: [alice],
    } = await setup(1, { ...AUTOMINE_E2E_OPTS, additionallyFundedAccounts: [bobAccount] }));

    // Deploy bob (the recipient and forger) from its known secret, and recover its address secret: the discrete log
    // of its address point. Knowing this is what lets bob force a handshake's ephemeral key to its own public key.
    const bobManager = await wallet.createSchnorrAccount(bobAccount.secret, bobAccount.salt, bobAccount.signingKey);
    await (await bobManager.getDeployMethod()).send({ from: NO_FROM });
    bob = bobManager.address;
    bobAddressSecret = await computeAddressSecret(
      await (await bobManager.getCompleteAddress()).getPreaddress(),
      deriveMasterIncomingViewingSecretKey(bobAccount.secret),
    );

    await ensureHandshakeRegistryPublished(wallet, alice);
    registry = HandshakeRegistryContract.at(STANDARD_HANDSHAKE_REGISTRY_ADDRESS, wallet);
  });

  afterAll(() => teardown());

  it('a recipient cannot store a second handshake with an honest handshake secret', async () => {
    const aliceEphemeralSecretKey = await randomSecretKeyForPositivePublicKey();
    await withForcedEphemeral(aliceEphemeralSecretKey, () =>
      registry.methods.non_interactive_handshake(alice, bob).send({ from: alice }),
    );
    const aliceEphemeralPublicKey = await derivePublicKeyFromSecretKey(new Fq(aliceEphemeralSecretKey.toBigInt()));

    // bob forges a handshake addressed to alice's ephemeral key, with its own ephemeral key forced to its address
    // secret.
    const forgedRecipient = AztecAddress.fromFieldUnsafe(aliceEphemeralPublicKey.x);

    // The premise of the test: the forgery's ECDH secret is the honest one.
    expect(await deriveEcdhSharedSecretPoint(bobAddressSecret, await forgedRecipient.toAddressPoint())).toEqual(
      await deriveEcdhSharedSecretPoint(new Fq(aliceEphemeralSecretKey.toBigInt()), await bob.toAddressPoint()),
    );

    await expect(
      withForcedEphemeral(new Fr(bobAddressSecret.toBigInt()), () =>
        registry.methods.non_interactive_handshake(bob, forgedRecipient).send({ from: bob }),
      ),
    ).rejects.toThrow(TX_ERROR_EXISTING_NULLIFIER);
  });
});

/**
 * Returns a random secret key whose public key has a positive y-coordinate, which is the only kind that a handshake
 * accepts as its ephemeral key. It is below the field modulus, so {@link withForcedEphemeral} can force it.
 */
async function randomSecretKeyForPositivePublicKey(): Promise<Fr> {
  while (true) {
    const secretKey = Fr.random();
    const [, isPositive] = (await derivePublicKeyFromSecretKey(new Fq(secretKey.toBigInt()))).toXAndSign();
    if (isPositive) {
      return secretKey;
    }
  }
}

/**
 * Runs `fn` with the first value that each function execution draws from the in-circuit `random()` oracle forced to
 * `value`, so the ephemeral key the handshake generates is `value`'s keypair. A real attacker controls this by running
 * its own PXE; we intercept it at `getRandomField`. The later values must stay random: one of them is an encryption
 * salt, drawn until it is the x-coordinate of a curve point, which never ends if every draw yields the same invalid
 * one.
 *
 * Asserts the interception actually happened, but not that the ephemeral key is what it forced.
 */
async function withForcedEphemeral<T>(value: Fr, fn: () => Promise<T>): Promise<T> {
  const { getRandomField } = UtilityExecutionOracle.prototype;
  const executionsWithForcedValue = new WeakSet<UtilityExecutionOracle>();
  const spy = jest.spyOn(UtilityExecutionOracle.prototype, 'getRandomField').mockImplementation(function (
    this: UtilityExecutionOracle,
  ) {
    if (executionsWithForcedValue.has(this)) {
      return getRandomField.call(this);
    }
    executionsWithForcedValue.add(this);
    return value;
  });
  try {
    const result = await fn();
    expect(spy).toHaveBeenCalled();
    return result;
  } finally {
    spy.mockRestore();
  }
}
