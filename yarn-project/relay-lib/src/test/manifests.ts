import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { type ContractInstancePreimage, computeContractAddressFromInstance } from '@aztec-labs/stdlib/contract';
import { PublicKeys } from '@aztec-labs/stdlib/keys';

import { computeRelayContractAddresses } from '../deployment.js';
import type { RelayManifest } from '../manifest.js';

/**
 * Makes a manifest whose addresses agree with each other, for tests. Any other value can be replaced.
 * @param overrides - Values to replace. The addresses result from the account and the nonce.
 */
export async function makeRelayManifest(overrides: Partial<RelayManifest> = {}): Promise<RelayManifest> {
  const account = overrides.account ?? EthAddress.random();
  const nonce = overrides.nonce ?? 7;
  const { deployer, vault, executor } = computeRelayContractAddresses(account, nonce);
  const ledgerInstance: ContractInstancePreimage = {
    version: 2,
    salt: new Fr(1),
    deployer: AztecAddress.ZERO,
    originalContractClassId: new Fr(2),
    initializationHash: Fr.ZERO,
    immutablesHash: vault.toField(),
    publicKeys: PublicKeys.default(),
  };
  return {
    release: '1.2.3',
    l1ChainId: 1,
    rollup: EthAddress.random(),
    rollupVersion: 6,
    governance: EthAddress.random(),
    account,
    nonce,
    preparedAtBlock: 100,
    transaction: { hash: Fr.random().toString(), blockNumber: 101 },
    deployer,
    vault,
    executors: [{ authorityId: 0, address: executor }],
    ledger: await computeContractAddressFromInstance(ledgerInstance),
    ledgerInstance,
    ...overrides,
  };
}
