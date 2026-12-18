import { loadStandardContracts } from './load_standard_contracts.js';
import type { StandardContract } from './standard_contract.js';
import { standardContractArtifacts } from './standard_contract_artifacts_lazy.js';
import { type StandardContractName, standardContractNames } from './standard_contract_data.js';

export * from './publishable_standard_contracts.js';
export type { StandardContract } from './standard_contract.js';

/**
 * Returns the standard deployment of every version of the given contracts, or of all of them if none are given. Their
 * artifacts are only loaded when they are asked for.
 *
 * A contract calls the versions that its release of Aztec.nr does, so running contracts compiled with different
 * releases requires every version. Those of a contract are returned together, from the oldest to the latest.
 */
export function getStandardContracts(
  names: readonly StandardContractName[] = standardContractNames,
): Promise<StandardContract[]> {
  return loadStandardContracts(names, standardContractArtifacts);
}
