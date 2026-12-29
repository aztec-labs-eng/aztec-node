import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';

/**
 * Asserts that `contractAddress` is `ownContractAddress`, the executing contract, as a contract can only act as itself.
 */
export function assertOwnContract(contractAddress: AztecAddress, ownContractAddress: AztecAddress): void {
  if (!contractAddress.equals(ownContractAddress)) {
    throw new Error(`Contract ${ownContractAddress} is not allowed to act as ${contractAddress}`);
  }
}
