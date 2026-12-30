import type { EthSigner } from '@aztec-labs/ethereum/eth-signer';
import { times } from '@aztec-labs/foundation/collection';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import {
  KeystoreConflictError,
  type KeystoreManager,
  LocalSigner,
  RemoteSigner,
  type ResolvedPublisherAccounts,
} from '@aztec-labs/node-keystore';
import { privateKeyToAddress } from 'viem/accounts';

import type { AztecNodeConfig } from './config.js';

/** A file is authoritative. Explicit CLI and environment settings may only repeat what it declares. */
export function validateKeystoreSettings(
  config: Partial<AztecNodeConfig>,
  manager: KeystoreManager,
  accounts: ResolvedPublisherAccounts,
  roles: { validators: boolean; prover: boolean },
): void {
  const conflicts: string[] = [];
  const conflict = (name: string, field: string) => {
    conflicts.push(
      `${name} conflicts with KEY_STORE_DIRECTORY. Remove the setting or make it match ${field} in the keystore.`,
    );
  };
  const checkAccounts = (
    prefix: string,
    field: string,
    keys: readonly `0x${string}`[] | undefined,
    addresses: readonly EthAddress[] | undefined,
    signers: EthSigner[],
  ) => {
    if (!keys?.length && !addresses?.length) {
      return;
    }
    const expected = new Set(signers.map(s => s.address.toString()));
    const matches = (values: Set<string>) => values.size === expected.size && values.isSubsetOf(expected);
    if (keys?.length) {
      let match = false;
      try {
        match =
          signers.every(s => s instanceof LocalSigner) &&
          matches(new Set(keys.map(key => privateKeyToAddress(key).toLowerCase())));
      } catch {
        // Invalid private keys may appear verbatim in the underlying conversion error.
      }
      if (!match) {
        conflict(`${prefix}_PRIVATE_KEYS`, field);
      }
    }
    if (
      addresses?.length &&
      (!signers.every(s => s instanceof RemoteSigner) || !matches(new Set(addresses.map(a => a.toString()))))
    ) {
      conflict(`${prefix}_ADDRESSES`, field);
    }
  };

  if (roles.validators) {
    const { coinbase, feeRecipient } = config;
    const blocks = times(manager.getValidatorCount(), i => i);
    if (config.validatorPrivateKeys?.getValue().length || config.validatorAddresses?.length) {
      checkAccounts(
        'VALIDATOR',
        'validators[].attester',
        config.validatorPrivateKeys?.getValue(),
        config.validatorAddresses,
        blocks.flatMap(i => manager.createAttesterSigners(i)),
      );
    }
    checkAccounts(
      'SEQ_PUBLISHER',
      'validators[].publisher or the v2 file publisher',
      config.sequencerPublisherPrivateKeys?.map(key => key.getValue()),
      config.sequencerPublisherAddresses,
      blocks.every(i => manager.hasConfiguredPublisher(i)) ? accounts.validators.map(p => p.signer) : [],
    );
    if (coinbase && (!blocks.length || !blocks.every(i => manager.getConfiguredCoinbase(i)?.equals(coinbase)))) {
      conflict('COINBASE', 'coinbase');
    }
    if (feeRecipient && (!blocks.length || !blocks.every(i => manager.getFeeRecipient(i).equals(feeRecipient)))) {
      conflict('FEE_RECIPIENT', 'feeRecipient');
    }
  }
  if (roles.prover) {
    checkAccounts(
      'PROVER_PUBLISHER',
      'prover.publisher',
      config.proverPublisherPrivateKeys?.map(key => key.getValue()),
      config.proverPublisherAddresses,
      accounts.prover?.publishers.map(p => p.signer) ?? [],
    );
  }
  if (
    (roles.validators || roles.prover) &&
    config.web3SignerUrl &&
    !manager.matchesRemoteSignerUrl(config.web3SignerUrl, roles)
  ) {
    conflict('WEB3_SIGNER_URL', 'remoteSigner');
  }
  if (conflicts.length) {
    throw new KeystoreConflictError(conflicts.join('\n'));
  }
}
