import { Grumpkin } from '@aztec-labs/foundation/crypto/grumpkin';
import { randomBytes } from '@aztec-labs/foundation/crypto/random';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { GrumpkinScalar } from '@aztec-labs/foundation/curves/grumpkin';
import { KeyStore } from '@aztec-labs/key-store';
import { openTmpStore } from '@aztec-labs/kv-store/lmdb-v2';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { CompleteAddress } from '@aztec-labs/stdlib/contract';
import {
  KEM_ENCAPSULATION_SEED_SIZE_IN_BYTES,
  P521PublicKey,
  P521_ECDH_SEED_SIZE_IN_BYTES,
  type PublicKey,
  deriveKeys,
  derivePostQuantumKeyPair,
  mlKemEncapsulate,
  p521Ecdh,
} from '@aztec-labs/stdlib/keys';
import {
  appSiloEcdhSharedSecret,
  computeAddressDerivedPreMessagingSecret,
  computeAppSiloedHybridSharedSecret,
  computeHybridSharedSecret,
  computeRecipientTskPreMessagingSecret,
} from '@aztec-labs/stdlib/logs';
import { makeInvalidAztecAddress } from '@aztec-labs/stdlib/testing';
import { Buffer } from 'buffer';

import { AddressStore } from '../storage/address_store/address_store.js';
import { KeyService } from './key_service.js';

describe('KeyService', () => {
  let contract: AztecAddress;
  let keyStore: KeyStore;
  let addressStore: AddressStore;
  let accountInScope: Awaited<ReturnType<typeof registerAccount>>;
  let accountOutOfScope: Awaited<ReturnType<typeof registerAccount>>;
  let unregisteredInScope: AztecAddress;
  let keyService: KeyService;

  const registerAccount = async () => {
    const keys = await deriveKeys(Fr.random());
    const completeAddress = await keyStore.addAccount(keys, Fr.random());
    await addressStore.addCompleteAddress(completeAddress);
    return { address: completeAddress.address, completeAddress, keys };
  };

  beforeEach(async () => {
    const store = await openTmpStore('key_service_test');
    keyStore = new KeyStore(store);
    addressStore = new AddressStore(store);

    contract = await AztecAddress.random();
    accountInScope = await registerAccount();
    accountOutOfScope = await registerAccount();
    unregisteredInScope = await AztecAddress.random();
    keyService = new KeyService(keyStore, addressStore, [unregisteredInScope, accountInScope.address]);
  });

  describe('hasAccountKeys', () => {
    it('is true for an account in scope whose keys are held', async () => {
      expect(await keyService.hasAccountKeys(accountInScope.address)).toBe(true);
    });

    it('rejects a disallowed scope', async () => {
      await expect(keyService.hasAccountKeys(accountOutOfScope.address)).rejects.toThrow(/not in the allowed scopes/);
    });

    it('is false for an account in scope whose keys are not held', async () => {
      expect(await keyService.hasAccountKeys(unregisteredInScope)).toBe(false);
    });

    it('is false for an account in scope with only a complete address', async () => {
      const completeAddress = await CompleteAddress.random();
      await addressStore.addCompleteAddress(completeAddress);
      keyService = new KeyService(keyStore, addressStore, [completeAddress.address]);

      expect(await keyService.hasAccountKeys(completeAddress.address)).toBe(false);
    });
  });

  describe('getCompleteAddress', () => {
    it('returns the complete address of an account in scope', async () => {
      expect(await keyService.getCompleteAddress(accountInScope.address)).toEqual(accountInScope.completeAddress);
    });

    it('returns undefined for a disallowed scope', async () => {
      expect(await keyService.getCompleteAddress(accountOutOfScope.address)).toBeUndefined();
    });

    it('returns undefined for an account in scope that is not registered', async () => {
      expect(await keyService.getCompleteAddress(unregisteredInScope)).toBeUndefined();
    });
  });

  describe('getKeyValidationRequest', () => {
    it('returns the request for a key of an account in scope', async () => {
      const { npkMHash } = accountInScope.completeAddress.publicKeys;

      expect(await keyService.getKeyValidationRequest(npkMHash, contract)).toEqual(
        await keyStore.getKeyValidationRequest(npkMHash, contract),
      );
    });

    it('returns undefined for a key of an account that is not in scope', async () => {
      const { npkMHash } = accountOutOfScope.completeAddress.publicKeys;

      expect(await keyService.getKeyValidationRequest(npkMHash, contract)).toBeUndefined();
    });

    it('returns undefined for an unknown key', async () => {
      expect(await keyService.getKeyValidationRequest(Fr.random(), contract)).toBeUndefined();
    });

    it('returns undefined if there are no scopes', async () => {
      const { npkMHash } = accountInScope.completeAddress.publicKeys;
      keyService = new KeyService(keyStore, addressStore, []);

      expect(await keyService.getKeyValidationRequest(npkMHash, contract)).toBeUndefined();
    });
  });

  describe('secrets derived from master keys', () => {
    let ephSk: GrumpkinScalar;
    let ephPk: PublicKey;
    let hybridKeyShare: ReturnType<typeof createHybridKeyShare>;

    /** Creates a key share for the account in scope, the way a sender does, with the secrets it shares. */
    const createHybridKeyShare = () => {
      const { publicKey } = derivePostQuantumKeyPair(accountInScope.keys.masterTaggingSecretKey);
      return {
        publicKey,
        encapsulation: mlKemEncapsulate(publicKey.kemPublicKey, randomBytes(KEM_ENCAPSULATION_SEED_SIZE_IN_BYTES))!,
        exchange: p521Ecdh(publicKey.p521PublicKey, randomBytes(P521_ECDH_SEED_SIZE_IN_BYTES))!,
      };
    };

    beforeEach(async () => {
      ephSk = GrumpkinScalar.random();
      ephPk = await Grumpkin.mul(Grumpkin.generator, ephSk);
      hybridKeyShare = createHybridKeyShare();
    });

    describe.each<[string, (account: AztecAddress, contractAddress: AztecAddress) => Promise<unknown>]>([
      [
        'getSharedSecrets',
        (account, contractAddress) => keyService.getSharedSecrets(account, [ephPk], contractAddress),
      ],
      [
        'getHybridSharedSecret',
        (account, contractAddress) =>
          keyService.getHybridSharedSecret(
            account,
            hybridKeyShare.exchange.ephPk,
            hybridKeyShare.encapsulation.ciphertext,
            contractAddress,
          ),
      ],
      [
        'getAddressDerivedPreMessagingSecrets',
        (account, contractAddress) =>
          keyService.getAddressDerivedPreMessagingSecrets(
            account,
            [accountOutOfScope.address],
            account,
            contractAddress,
          ),
      ],
      [
        'getRecipientTskPreMessagingSecret',
        (account, contractAddress) => keyService.getRecipientTskPreMessagingSecret(account, contractAddress),
      ],
    ])('%s', (_name, getSecret) => {
      it('returns different secrets for different contracts', async () => {
        const { address } = accountInScope;

        expect(await getSecret(address, contract)).not.toEqual(await getSecret(address, await AztecAddress.random()));
      });

      it('rejects a disallowed scope', async () => {
        await expect(getSecret(accountOutOfScope.address, contract)).rejects.toThrow(
          'is not in the allowed scopes list',
        );
      });

      it('rejects an account in scope whose keys are not held', async () => {
        await expect(getSecret(unregisteredInScope, contract)).rejects.toThrow(
          `keys of account ${unregisteredInScope}, which are not held`,
        );
      });
    });

    it('getSharedSecrets returns the secret of each ephemeral public key', async () => {
      const otherEphSk = GrumpkinScalar.random();
      const otherEphPk = await Grumpkin.mul(Grumpkin.generator, otherEphSk);
      const addressPoint = await accountInScope.address.toAddressPoint();

      expect(await keyService.getSharedSecrets(accountInScope.address, [ephPk, otherEphPk], contract)).toEqual([
        await appSiloEcdhSharedSecret(ephSk, addressPoint, contract),
        await appSiloEcdhSharedSecret(otherEphSk, addressPoint, contract),
      ]);
    });

    it('getHybridSharedSecret returns the secret that the sender computes', async () => {
      const { publicKey, encapsulation, exchange } = hybridKeyShare;
      const senderSecret = await computeHybridSharedSecret(
        encapsulation.sharedSecret,
        exchange.sharedSecret,
        exchange.ephPk,
        publicKey.p521PublicKey,
      );

      expect(
        await keyService.getHybridSharedSecret(
          accountInScope.address,
          exchange.ephPk,
          encapsulation.ciphertext,
          contract,
        ),
      ).toEqual(await computeAppSiloedHybridSharedSecret(senderSecret, contract));
    });

    it('getHybridSharedSecret returns undefined for an invalid ephemeral public key', async () => {
      const invalidEphPk = P521PublicKey.fromBuffer(Buffer.alloc(P521PublicKey.SIZE_IN_BYTES));

      expect(
        await keyService.getHybridSharedSecret(
          accountInScope.address,
          invalidEphPk,
          hybridKeyShare.encapsulation.ciphertext,
          contract,
        ),
      ).toBeUndefined();
    });

    it.each(['sender', 'recipient'] as const)(
      'getAddressDerivedPreMessagingSecrets returns the secret that the other party computes when the account is the %s',
      async role => {
        const other = accountOutOfScope;
        const recipient = role === 'recipient' ? accountInScope.address : other.address;

        const secrets = await keyService.getAddressDerivedPreMessagingSecrets(
          accountInScope.address,
          [other.address],
          recipient,
          contract,
        );

        const otherPartySecret = await computeAddressDerivedPreMessagingSecret({
          localAddress: other.completeAddress,
          localIvsk: other.keys.masterIncomingViewingSecretKey,
          externalAddress: accountInScope.address,
          app: contract,
          recipient,
        });
        expect(otherPartySecret).toBeDefined();
        expect(secrets).toEqual([otherPartySecret]);
      },
    );

    it('getAddressDerivedPreMessagingSecrets returns undefined for an invalid address', async () => {
      const { address } = accountInScope;

      const [secret, invalidAddressSecret] = await keyService.getAddressDerivedPreMessagingSecrets(
        address,
        [accountOutOfScope.address, makeInvalidAztecAddress()],
        address,
        contract,
      );

      expect(secret).toBeDefined();
      expect(invalidAddressSecret).toBeUndefined();
    });

    it("getRecipientTskPreMessagingSecret derives the secret from the recipient's tagging key", async () => {
      const { address, keys } = accountInScope;

      expect(await keyService.getRecipientTskPreMessagingSecret(address, contract)).toEqual(
        await computeRecipientTskPreMessagingSecret(keys.masterTaggingSecretKey, contract, address),
      );
    });
  });

  describe('getAccounts', () => {
    it('returns every account whose keys are held, in scope or not', async () => {
      const accounts = await keyService.getAccounts();

      expect(accounts).toHaveLength(2);
      expect(accounts).toEqual(expect.arrayContaining([accountInScope.address, accountOutOfScope.address]));
    });
  });
});
