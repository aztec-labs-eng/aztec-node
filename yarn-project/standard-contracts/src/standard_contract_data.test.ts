// Backup line of defense for the build-time drift check in `scripts/generate_data.ts`. Re-derives
// every version of the standard contracts from its on-disk artifact and asserts both the committed
// TypeScript files AND the committed Noir `standard_addresses.nr` twins match what the
// generator would produce right now. Both this test and the generator share `contract_data.ts`
// and `drift.ts`, so they cannot disagree on derivation, rendering, or formatting.
//
// Requires noir-contracts to be built first; the test fails loud if artifacts are missing.
import { promises as fs } from 'fs';

import { type ContractData, computeContractData, loadArtifact, loadStandardContractSources } from './contract_data.js';
import { readIfExists, renderAllTargets } from './drift.js';
import {
  type ByStandardContractVersion,
  StandardContractAddress,
  StandardContractClassId,
  StandardContractClassIdPreimage,
  StandardContractInitializationHash,
  type StandardContractName,
  StandardContractPrivateFunctions,
} from './standard_contract_data.js';

async function artifactExists(artifactPath: string): Promise<boolean> {
  try {
    await fs.access(artifactPath);
    return true;
  } catch {
    return false;
  }
}

async function allArtifactsExist(): Promise<boolean> {
  for (const { artifactPath } of contracts) {
    if (!(await artifactExists(artifactPath))) {
      return false;
    }
  }
  return true;
}

const contracts = await loadStandardContractSources();

describe('standard_contract_data drift', () => {
  describe('per-field derivation', () => {
    for (const { contract, version, artifactPath } of contracts) {
      it(`${contract} ${version}: all derived fields match committed values`, async () => {
        if (!(await artifactExists(artifactPath))) {
          throw new Error(
            `Artifact \`${artifactPath}\` not found. ` +
              `Run \`./bootstrap.sh\` from the repo root to build noir-contracts first.`,
          );
        }

        const derived = await computeContractData(await loadArtifact(artifactPath));
        const committed = <T>(values: ByStandardContractVersion<T>) =>
          values[contract as StandardContractName][version];
        const preimage = committed(StandardContractClassIdPreimage);

        // Assemble every derived field and its committed counterpart into matching objects so a
        // single `toEqual` reports all differing fields at once as a standard expected/received diff.
        const derivedValues = {
          address: derived.address.toString(),
          classId: derived.classId.toString(),
          artifactHash: derived.artifactHash.toString(),
          privateFunctionsRoot: derived.privateFunctionsRoot.toString(),
          publicBytecodeCommitment: derived.publicBytecodeCommitment.toString(),
          initializationHash: derived.initializationHash.toString(),
          privateFunctions: derived.privateFunctions.map(fn => ({
            selector: fn.selector.toField().toString(),
            vkHash: fn.vkHash.toString(),
          })),
        };
        const committedValues = {
          address: committed(StandardContractAddress).toString(),
          classId: committed(StandardContractClassId).toString(),
          artifactHash: preimage.artifactHash.toString(),
          privateFunctionsRoot: preimage.privateFunctionsRoot.toString(),
          publicBytecodeCommitment: preimage.publicBytecodeCommitment.toString(),
          initializationHash: committed(StandardContractInitializationHash).toString(),
          privateFunctions: committed<ContractData['privateFunctions']>(StandardContractPrivateFunctions).map(fn => ({
            selector: fn.selector.toField().toString(),
            vkHash: fn.vkHash.toString(),
          })),
        };

        expect(derivedValues).toEqual(committedValues);
      });
    }
  });

  // The per-field block above reads only the values exported from `standard_contract_data.ts`, so verify that every
  // generated file, including the circuit-facing Noir `standard_addresses.nr` twins and the modules that import the
  // artifacts, matches what the generator would render right now.
  it('committed files match re-rendered output', async () => {
    if (!(await allArtifactsExist())) {
      throw new Error(
        `One or more standard-contract artifacts are missing. ` +
          `Run \`./bootstrap.sh\` from the repo root to build noir-contracts first.`,
      );
    }

    const contractDataList: ContractData[] = [];
    for (const { artifactPath } of contracts) {
      contractDataList.push(await computeContractData(await loadArtifact(artifactPath)));
    }
    const targets = await renderAllTargets(contracts, contractDataList);

    expect(targets.length).toBeGreaterThan(0);
    for (const target of targets) {
      const committed = await readIfExists(target.path);
      expect(committed).not.toBeNull();
      expect(committed).toEqual(target.content);
    }
  });
});
