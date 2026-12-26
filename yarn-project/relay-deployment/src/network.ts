import type { ViemClient } from '@aztec-labs/ethereum/types';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type Hex, getContract, parseAbi } from 'viem';

import { isWrongContractError } from './bindings.js';

const REGISTRY_ABI = parseAbi([
  'function getRollup(uint256 version) external view returns (address)',
  'function getCanonicalRollup() external view returns (address)',
  'function getGovernance() external view returns (address)',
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

/** Whether there is a contract at an address. */
export async function hasCode(client: ViemClient, address: EthAddress): Promise<boolean> {
  const code = await client.getCode({ address: address.toString() });
  return code !== undefined && code !== '0x';
}
