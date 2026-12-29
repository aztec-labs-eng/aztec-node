import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import { allToCompletion } from '@aztec-labs/foundation/promise';
import type { KeyStore } from '@aztec-labs/key-store';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import type { CompleteAddress } from '@aztec-labs/stdlib/contract';
import type { KeyValidationRequest } from '@aztec-labs/stdlib/kernel';
import {
  type KemCiphertext,
  type P521PublicKey,
  type PublicKey,
  computeAddressSecret,
  deriveP521SharedSecret,
  derivePostQuantumKeyPair,
  mlKemDecapsulate,
} from '@aztec-labs/stdlib/keys';
import {
  appSiloEcdhSharedSecret,
  computeAddressDerivedPreMessagingSecret,
  computeAppSiloedHybridSharedSecret,
  computeHybridSharedSecret,
  computeRecipientTskPreMessagingSecret,
} from '@aztec-labs/stdlib/logs';

import type { AddressStore } from '../storage/address_store/address_store.js';
import { assertAllowedScope, isAllowedScope } from '../storage/allowed_scopes.js';

/**
 * Wraps a KeyStore and an AddressStore with scope-based access control: every query other than
 * {@link KeyService.getAccounts} is limited to the accounts in the allowed scopes list, and the secrets derived from
 * their keys are only returned siloed to a contract.
 *
 * Without siloing, every contract would get the same secrets, and so could read the messages of the others.
 *
 * Scopes apply to public keys too. Otherwise, a contract could ask for the public keys of many addresses to find out
 * which of them are registered, and so likely belong to the same user.
 */
export class KeyService {
  constructor(
    private readonly keyStore: KeyStore,
    private readonly addressStore: AddressStore,
    private readonly scopes: AztecAddress[],
  ) {}

  /**
   * Returns whether the keys of `account` are held. They are not for e.g. a registered but non-owned account.
   * @throws If `account` is not in the allowed scopes list.
   */
  public async hasAccountKeys(account: AztecAddress): Promise<boolean> {
    assertAllowedScope(account, this.scopes);

    return (
      (await this.addressStore.getCompleteAddress(account)) !== undefined && (await this.keyStore.hasAccount(account))
    );
  }

  /** Returns the complete address of `account`, or undefined if it is not registered. */
  public async getCompleteAddress(account: AztecAddress): Promise<CompleteAddress | undefined> {
    return isAllowedScope(account, this.scopes) ? await this.addressStore.getCompleteAddress(account) : undefined;
  }

  /**
   * Returns the key validation request, siloed to `contractAddress`, for the master public key that hashes to
   * `pkMHash`, or undefined if no account has that key.
   */
  public async getKeyValidationRequest(
    pkMHash: Fr,
    contractAddress: AztecAddress,
  ): Promise<KeyValidationRequest | undefined> {
    for (const account of this.scopes) {
      if (await this.keyStore.accountHasKey(account, pkMHash)) {
        return this.keyStore.getKeyValidationRequest(pkMHash, contractAddress);
      }
    }
    return undefined;
  }

  /**
   * Returns the ECDH shared secret of `account`'s address with each of `ephPks`, siloed to `contractAddress`.
   * @throws If the keys of `account` are not held.
   */
  public async getSharedSecrets(
    account: AztecAddress,
    ephPks: PublicKey[],
    contractAddress: AztecAddress,
  ): Promise<Fr[]> {
    const { completeAddress, ivsk } = await this.#getAccountKeys(account);

    const addressSecret = await computeAddressSecret(await completeAddress.getPreaddress(), ivsk);
    return allToCompletion(ephPks.map(ephPk => appSiloEcdhSharedSecret(addressSecret, ephPk, contractAddress)));
  }

  /**
   * Returns `account`'s hybrid shared secret for `ephPk` and `kemCiphertext`, siloed to `contractAddress`, or undefined
   * if `ephPk` is not the encoding of a point on the curve.
   * @throws If the keys of `account` are not held.
   */
  public async getHybridSharedSecret(
    account: AztecAddress,
    ephPk: P521PublicKey,
    kemCiphertext: KemCiphertext,
    contractAddress: AztecAddress,
  ): Promise<Fr | undefined> {
    const { tsk } = await this.#getAccountKeys(account);

    const { publicKey, kemSecretKey, p521SecretKey } = derivePostQuantumKeyPair(tsk);
    const p521SharedSecret = deriveP521SharedSecret(p521SecretKey, ephPk);
    if (!p521SharedSecret) {
      return undefined;
    }

    const hybridSharedSecret = await computeHybridSharedSecret(
      mlKemDecapsulate(kemCiphertext, kemSecretKey),
      p521SharedSecret,
      ephPk,
      publicKey.p521PublicKey,
    );
    return computeAppSiloedHybridSharedSecret(hybridSharedSecret, contractAddress);
  }

  /**
   * Returns the address-derived pre messaging secret that `account` shares with each of `externalAddresses`, siloed to
   * `contractAddress`, or undefined for those that are not valid addresses.
   * @param recipient - The recipient of the messages: `account`, or the external address if `account` is the sender.
   * @throws If the keys of `account` are not held.
   */
  public async getAddressDerivedPreMessagingSecrets(
    account: AztecAddress,
    externalAddresses: AztecAddress[],
    recipient: AztecAddress,
    contractAddress: AztecAddress,
  ): Promise<(Fr | undefined)[]> {
    const { completeAddress, ivsk } = await this.#getAccountKeys(account);

    return allToCompletion(
      externalAddresses.map(externalAddress =>
        computeAddressDerivedPreMessagingSecret({
          localAddress: completeAddress,
          localIvsk: ivsk,
          externalAddress,
          app: contractAddress,
          recipient,
        }),
      ),
    );
  }

  /**
   * Returns the recipient-tsk pre messaging secret of `recipient`, siloed to `contractAddress`.
   * @throws If the keys of `recipient` are not held.
   */
  public async getRecipientTskPreMessagingSecret(recipient: AztecAddress, contractAddress: AztecAddress): Promise<Fr> {
    const { tsk } = await this.#getAccountKeys(recipient);
    return computeRecipientTskPreMessagingSecret(tsk, contractAddress, recipient);
  }

  /** Returns the address of every account whose keys are held, including those not in the allowed scopes list. */
  public getAccounts(): Promise<AztecAddress[]> {
    return this.keyStore.getAccounts();
  }

  async #getAccountKeys(account: AztecAddress) {
    assertAllowedScope(account, this.scopes);

    const completeAddress = await this.addressStore.getCompleteAddress(account);
    if (!completeAddress || !(await this.keyStore.hasAccount(account))) {
      throw new Error(`Cannot derive secrets from the keys of account ${account}, which are not held`);
    }

    return {
      completeAddress,
      ivsk: await this.keyStore.getMasterIncomingViewingSecretKey(account),
      tsk: await this.keyStore.getMasterTaggingSecretKey(account),
    };
  }
}
