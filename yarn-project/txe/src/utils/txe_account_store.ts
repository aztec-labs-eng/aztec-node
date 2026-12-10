import { GrumpkinScalar } from '@aztec-labs/foundation/curves/grumpkin';
import type { AztecAsyncKVStore, AztecAsyncMap } from '@aztec-labs/kv-store';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { CompleteAddress } from '@aztec-labs/stdlib/contract';

export class TXEAccountStore {
  #accounts: AztecAsyncMap<string, Buffer>;
  #masterMessageSigningSecretKeys: AztecAsyncMap<string, Buffer>;

  constructor(store: AztecAsyncKVStore) {
    this.#accounts = store.openMap('accounts');
    this.#masterMessageSigningSecretKeys = store.openMap('master_message_signing_secret_keys');
  }

  async getAccount(key: AztecAddress) {
    const completeAddress = await this.#accounts.getAsync(key.toString());
    if (!completeAddress) {
      throw new Error(`Account not found: ${key.toString()}`);
    }
    return CompleteAddress.fromBuffer(completeAddress);
  }

  /**
   * Returns the master message-signing secret key of an account, which the key store does not hold, so that the test
   * environment can sign as the account's wallet.
   */
  async getMasterMessageSigningSecretKey(account: AztecAddress): Promise<GrumpkinScalar> {
    const secretKey = await this.#masterMessageSigningSecretKeys.getAsync(account.toString());
    if (!secretKey) {
      throw new Error(`Account not found: ${account.toString()}`);
    }
    return GrumpkinScalar.fromBuffer(secretKey);
  }

  async setAccount(completeAddress: CompleteAddress, masterMessageSigningSecretKey: GrumpkinScalar) {
    const key = completeAddress.address.toString();
    await this.#accounts.set(key, completeAddress.toBuffer());
    await this.#masterMessageSigningSecretKeys.set(key, masterMessageSigningSecretKey.toBuffer());
  }
}
