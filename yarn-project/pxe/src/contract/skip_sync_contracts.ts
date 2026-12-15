import { ProtocolContractAddress } from '@aztec-labs/protocol-contracts';
import { StandardContractAddress } from '@aztec-labs/standard-contracts/data';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';

/**
 * Canonical contracts that hold no private state and are therefore never synced.
 *
 * The protocol contracts (registries, fee juice) plus every version of the standard AuthRegistry,
 * PostQuantumPublicKeyRegistry, MultiCallEntrypoint and PublicChecks declare no notes and no events, so their
 * macro-generated `sync_state` has nothing to discover.
 */
export const skipSyncContracts: AztecAddress[] = [
  ...Object.values(ProtocolContractAddress),
  ...Object.values(StandardContractAddress.AuthRegistry),
  ...Object.values(StandardContractAddress.PostQuantumPublicKeyRegistry),
  ...Object.values(StandardContractAddress.MultiCallEntrypoint),
  ...Object.values(StandardContractAddress.PublicChecks),
];

/** Returns whether the given contract should be skipped during private state synchronization. */
export function isSkipSyncContract(address: AztecAddress): boolean {
  return skipSyncContracts.some(a => a.equals(address));
}
