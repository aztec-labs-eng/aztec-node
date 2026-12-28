import { randomInt } from '@aztec-labs/foundation/crypto/random';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { type ContractInstancePreimage, computeContractAddressFromInstance } from '@aztec-labs/stdlib/contract';
import { PublicKeys } from '@aztec-labs/stdlib/keys';

import { RELAY_FACTORY_CODE_HASH, computeRelayContractAddresses, computeRelayFactoryAddress } from '../deployment.js';
import type { RelayManifest } from '../manifest.js';

/**
 * Makes a manifest whose addresses agree with each other, for tests. Any other value can be replaced.
 * @param overrides - Values to replace. The addresses result from the factory and the index of the deployment.
 */
export async function makeRelayManifest(overrides: Partial<RelayManifest> = {}): Promise<RelayManifest> {
  const factoryKind = overrides.factoryKind ?? 'production';
  const deploymentIndex = overrides.deploymentIndex ?? randomInt(2 ** 31);
  const factory = computeRelayFactoryAddress(factoryKind);
  const { vault, executor } = computeRelayContractAddresses(factory, deploymentIndex);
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
    factoryKind,
    factoryCodeHash: RELAY_FACTORY_CODE_HASH,
    factory,
    deploymentIndex,
    preparedAtBlock: 100,
    transaction: { hash: Fr.random().toString(), blockNumber: 101 },
    vault,
    executors: [{ authorityId: 0, address: executor }],
    ledger: await computeContractAddressFromInstance(ledgerInstance),
    ledgerInstance,
    ...overrides,
  };
}
