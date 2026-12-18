import { loadContractArtifact } from '@aztec-labs/stdlib/abi';
import type { NoirCompiledContract } from '@aztec-labs/stdlib/noir';

import { makeStandardContract } from './make_standard_contract.js';
import type { StandardContract } from './standard_contract.js';
import type { ByStandardContractVersion, StandardContractName } from './standard_contract_data.js';

const loaded = new Map<string, StandardContract>();

/**
 * Returns every version of the given contracts, from the oldest to the latest, given how to load their artifacts.
 * Internal to the standard-contracts package — not part of the public API.
 */
export async function loadStandardContracts(
  names: readonly StandardContractName[],
  artifacts: ByStandardContractVersion<() => Promise<NoirCompiledContract>>,
): Promise<StandardContract[]> {
  const versions = names.flatMap(name =>
    Object.entries(artifacts[name]).map(([version, loadArtifact]) => ({ name, version, loadArtifact })),
  );
  return await Promise.all(
    versions.map(async ({ name, version, loadArtifact }) => {
      const key = `${name}-${version}`;
      let contract = loaded.get(key);
      if (!contract) {
        contract = makeStandardContract(name, version, loadContractArtifact(await loadArtifact()));
        loaded.set(key, contract);
      }
      return contract;
    }),
  );
}
