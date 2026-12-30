import type { ViemClient } from '@aztec-labs/ethereum/types';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type Hex, getContract, parseAbi } from 'viem';

import { isSameHex, isWrongContractError } from './bindings.js';

const REGISTRY_ABI = parseAbi([
  'function getRollup(uint256 version) external view returns (address)',
  'function getCanonicalRollup() external view returns (address)',
  'function getGovernance() external view returns (address)',
]);

const ROLLUP_PROTOCOL_ABI = parseAbi([
  'function getVkTreeRoot() external view returns (bytes32)',
  'function getProtocolContractsHash() external view returns (bytes32)',
]);

/** What the registry of a network says. */
export type RegistryState = {
  canonicalRollup: EthAddress;
  governance: EthAddress;
  /** The rollup that has the version asked for, if there is one. */
  rollupOfVersion?: EthAddress;
};

/** Reads the registry of a network. */
export async function readRegistry(
  client: ViemClient,
  registry: EthAddress,
  rollupVersion: number,
): Promise<RegistryState> {
  const { read } = getContract({ address: registry.toString(), abi: REGISTRY_ABI, client });
  const canonicalRollup = EthAddress.fromString(await read.getCanonicalRollup());
  const governance = EthAddress.fromString(await read.getGovernance());
  const rollup = await read.getRollup([BigInt(rollupVersion)]).catch((err): Hex | undefined => {
    if (isWrongContractError(err)) {
      return undefined;
    }
    throw err;
  });
  return { canonicalRollup, governance, rollupOfVersion: rollup && EthAddress.fromString(rollup) };
}

/** What a release and its circuits need a rollup to have, or no transaction of that release would work on it. */
export type RollupProtocol = {
  vkTreeRoot: Fr;
  protocolContractsHash: Fr;
};

/** Compares the protocol of a rollup with the one of a release, and returns what is different. */
export async function findProtocolMismatches(
  client: ViemClient,
  rollup: EthAddress,
  expected: RollupProtocol,
): Promise<string[]> {
  const { read } = getContract({ address: rollup.toString(), abi: ROLLUP_PROTOCOL_ABI, client });
  let values: Hex[];
  try {
    values = await Promise.all([read.getVkTreeRoot(), read.getProtocolContractsHash()]);
  } catch (err) {
    if (isWrongContractError(err)) {
      return [`${rollup} does not have the functions of a rollup`];
    }
    throw err;
  }
  const [vkTreeRoot, protocolContractsHash] = values;
  return [
    { name: 'root of the tree of verification keys', actual: vkTreeRoot, expected: expected.vkTreeRoot.toString() },
    {
      name: 'hash of the protocol contracts',
      actual: protocolContractsHash,
      expected: expected.protocolContractsHash.toString(),
    },
  ]
    .filter(({ actual, expected }) => !isSameHex(actual, expected))
    .map(
      ({ name, actual, expected }) => `the ${name} of the rollup is ${actual}, and the one of this release ${expected}`,
    );
}

/**
 * Returns how many deployments a factory has made, which is zero if it does not exist yet.
 * @param blockNumber - L1 block to count them at, or the latest one.
 */
export async function getDeploymentCount(
  client: ViemClient,
  factory: EthAddress,
  blockNumber?: bigint,
): Promise<number> {
  const nonce = await client.getTransactionCount({
    address: factory.toString(),
    ...(blockNumber === undefined ? { blockTag: 'latest' } : { blockNumber }),
  });
  // The first nonce of a contract is one, and each deployment uses two.
  return nonce === 0 ? 0 : (nonce - 1) / 2;
}

/** Whether there is a contract at an address. */
export async function hasCode(client: ViemClient, address: EthAddress): Promise<boolean> {
  const code = await client.getCode({ address: address.toString() });
  return code !== undefined && code !== '0x';
}
