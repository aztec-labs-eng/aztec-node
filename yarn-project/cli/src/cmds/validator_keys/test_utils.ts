import type { BLSAccount, EncryptedKeyFileConfig } from '@aztec-labs/node-keystore/types';

import type { AttesterEntry, EthAccountEntry, ValidatorEntry } from './shared.js';
import { isEncryptedKeyFileConfig } from './staker.js';

/** An attester configured with separate ETH and BLS keys. */
type EthBlsAttester = Required<Extract<AttesterEntry, { eth: EthAccountEntry }>>;

/** Returns the attester of a validator, throwing unless it is a single account with both an ETH and a BLS key. */
export function getEthBlsAttester({ attester }: ValidatorEntry): EthBlsAttester {
  if (typeof attester !== 'object' || !('eth' in attester) || attester.bls === undefined) {
    throw new Error('Expected an attester with ETH and BLS keys');
  }
  return { eth: attester.eth, bls: attester.bls };
}

/** Returns an account as a reference to an encrypted keystore file, throwing if it is anything else. */
export function getKeyFile(account: EthAccountEntry | BLSAccount | undefined): EncryptedKeyFileConfig {
  if (!isEncryptedKeyFileConfig(account)) {
    throw new Error('Expected an account stored in an encrypted keystore file');
  }
  return account;
}
