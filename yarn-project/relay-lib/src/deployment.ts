import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type Hex, getContractAddress, padHex, zeroHash } from 'viem';

import { assertUint } from './integers.js';

/**
 * The factories of `RelayFactory` that a release has. They have the same code, and only their salts are different.
 * Deployments that are not for real use have their own one, since each deployment moves the addresses of the next.
 */
export const RELAY_FACTORY_KINDS = ['production', 'development'] as const;

/** One of the factories of a release. */
export type RelayFactoryKind = (typeof RELAY_FACTORY_KINDS)[number];

/** L1 contracts that one transaction deploys together. */
export type RelayContractAddresses = {
  /** The executor with authority ID zero. */
  executor: EthAddress;
  vault: EthAddress;
};

/** The contract that deploys the factory at the same address on every chain, from its creation code and a salt. */
const DETERMINISTIC_DEPLOYMENT_PROXY = '0x4e59b44847b379578588920cA78FbF26c0B4956C';

const RELAY_FACTORY_SALTS: Record<RelayFactoryKind, Hex> = {
  production: zeroHash,
  development: padHex('0x01', { size: 32 }),
};

/**
 * Hash of the creation code of `RelayFactory` in this release. That code has the hashes of the ones of the vault and the
 * executor, so this one identifies all the contracts that the factory deploys.
 */
export const RELAY_FACTORY_CODE_HASH: Hex = '0x59547c600c5a293deef2dc1faff183679e04280012a0fbca52890972e2299fa7';

/**
 * Address of `OxideWithdrawalAdapter` on every chain, which is the target of requests that withdraw from Oxide. It
 * comes from the bytecode of the contract, the deterministic deployment proxy and a salt of zero.
 */
export const OXIDE_WITHDRAWAL_ADAPTER_ADDRESS = EthAddress.fromString('0x92ccB410B8d715Cf5ac9f51a67776Fc8f55557f6');

/** Returns the salt with which a factory is deployed. */
export function getRelayFactorySalt(kind: RelayFactoryKind): Hex {
  return RELAY_FACTORY_SALTS[kind];
}

/**
 * Returns the address of a factory, which is the same on every chain, no matter who deploys it.
 * @param kind - Which of the factories of the release.
 * @param codeHash - Hash of its creation code, by default the one of this release.
 */
export function computeRelayFactoryAddress(kind: RelayFactoryKind, codeHash = RELAY_FACTORY_CODE_HASH): EthAddress {
  return EthAddress.fromString(
    getContractAddress({
      opcode: 'CREATE2',
      from: DETERMINISTIC_DEPLOYMENT_PROXY,
      salt: getRelayFactorySalt(kind),
      bytecodeHash: codeHash,
    }),
  );
}

/**
 * Predicts the addresses of the contracts that a factory deploys together. The address of the ledger on L2 depends on the
 * one of the vault, so it has to be known in advance. **Nobody can reserve them**: the next deployment of anyone gets
 * them, whatever it is for.
 * @param factory - The address of the factory.
 * @param deploymentIndex - How many deployments the factory made before.
 */
export function computeRelayContractAddresses(factory: EthAddress, deploymentIndex: number): RelayContractAddresses {
  assertUint(deploymentIndex, 32, 'deployment index');
  // The first nonce of a contract is one, and each deployment uses two. One that fails uses none.
  const executorNonce = 1 + 2 * deploymentIndex;
  return {
    executor: computeCreateAddress(factory, executorNonce),
    vault: computeCreateAddress(factory, executorNonce + 1),
  };
}

function computeCreateAddress(creator: EthAddress, nonce: number): EthAddress {
  return EthAddress.fromString(getContractAddress({ from: creator.toString(), nonce: BigInt(nonce) }));
}
