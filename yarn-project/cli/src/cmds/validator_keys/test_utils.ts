import type {
  AttesterAccount,
  BLSAccount,
  EncryptedKeyFileConfig,
  EthAccount,
  ValidatorKeyStore,
} from '@aztec-labs/node-keystore/types';

import { isEncryptedKeyFileConfig } from './staker.js';

/** An attester configured with separate ETH and BLS keys. */
type EthBlsAttester = Required<Extract<AttesterAccount, { eth: EthAccount }>>;

/** Returns the attester of a validator, throwing unless it is a single account with both an ETH and a BLS key. */
export function getEthBlsAttester({ attester }: ValidatorKeyStore): EthBlsAttester {
  if (typeof attester !== 'object' || !('eth' in attester) || attester.bls === undefined) {
    throw new Error('Expected an attester with ETH and BLS keys');
  }
  return { eth: attester.eth, bls: attester.bls };
}

/** Returns an account as a reference to an encrypted keystore file, throwing if it is anything else. */
export function getKeyFile(account: EthAccount | BLSAccount | undefined): EncryptedKeyFileConfig {
  if (!isEncryptedKeyFileConfig(account)) {
    throw new Error('Expected an account stored in an encrypted keystore file');
  }
  return account;
}
