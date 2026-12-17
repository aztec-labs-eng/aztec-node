// Shared core for the standard-contracts data generator (`scripts/generate_data.ts`) and its
// drift-detection test (`standard_contract_data.test.ts`). Keeping the list of standard contracts,
// paths, and the `computeContractData` derivation in one module ensures the generator
// (which writes the data) and the test (which checks the committed data is fresh) run the exact
// same code path. A new standard contract needs a row in the array below and an entry in
// `standard_contracts.json` — both the generator and the drift test pick it up automatically.
//
// The rendering and write-if-changed plumbing lives in `drift.ts`, a build-time-only sibling
// module — keeping `prettier` out of this module avoids pulling a formatter into the published
// package's transitive imports.
//
// Paths below are relative to `yarn-project/standard-contracts` (the cwd when scripts run).
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { FunctionSelector, loadContractArtifact } from '@aztec-labs/stdlib/abi';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import {
  computeContractAddressFromInstance,
  computeInitializationHash,
  getContractClassFromArtifact,
} from '@aztec-labs/stdlib/contract';
import { PublicKeys } from '@aztec-labs/stdlib/keys';
import type { NoirCompiledContract } from '@aztec-labs/stdlib/noir';
import { existsSync, promises as fs } from 'fs';
import path from 'path';

/** Root of the noir-contracts package relative to `yarn-project/standard-contracts`. */
export const NOIR_CONTRACTS_ROOT = '../../noir-projects/noir-contracts';
/** Directory holding the freshly-compiled Noir artifacts the generator reads from. */
export const NOIR_ARTIFACTS_SRC_PATH = path.join(NOIR_CONTRACTS_ROOT, './target');
/** Maps each pinned artifact to its version. */
const PINNED_VERSIONS_PATH = path.join(NOIR_CONTRACTS_ROOT, './standard_contracts.json');
/**
 * Directory holding the artifacts of the deprecated versions: those that a stable release shipped and a re-pin has
 * since replaced. Each is named `<contract>-<release>.json` after the first release that shipped it. The directory
 * does not exist if there are none.
 */
const DEPRECATED_ARTIFACTS_PATH = './artifacts-deprecated';
/** Output directory inside this package where the trimmed artifacts get copied, named `<contract>-<version>.json`. */
export const STANDARD_ARTIFACTS_DEST_DIR = './artifacts';
/** Path of the generated TS data file (addresses, class IDs, etc.). */
export const STANDARD_CONTRACT_DATA_OUTPUT_PATH = './src/standard_contract_data.ts';
/** Path of the generated TS file that imports every artifact statically. */
export const STANDARD_CONTRACT_ARTIFACTS_OUTPUT_PATH = './src/standard_contract_artifacts.ts';
/** Path of the generated TS file that imports each artifact when it is needed. */
export const STANDARD_CONTRACT_ARTIFACTS_LAZY_OUTPUT_PATH = './src/standard_contract_artifacts_lazy.ts';
// The `aztec` crate in aztec-nr needs a twin of the generated addresses module stamped into its
// source so circuits can reference standard-contract addresses at compile time (e.g. authwit and
// public_checks) without re-hashing at runtime.
export const NOIR_STANDARD_ADDRESSES_PATHS = ['../../noir-projects/aztec-nr/aztec/src/standard_addresses.nr'];

/** The deployment salt baked into every standard contract instance. */
export const STANDARD_CONTRACT_SALT = new Fr(1);
/** Every standard contract is deployed by the zero address (universal deploy). */
export const STANDARD_CONTRACT_DEPLOYER = AztecAddress.zero();

/**
 * The version of a standard contract that no stable release has shipped. The others are named after the first that did.
 */
export const UNSTABLE_VERSION = 'unstable';

/**
 * Single source of truth for which contracts are "standard" (non-protocol, but with deterministic
 * addresses baked into circuits via `standard_addresses.nr`).
 *
 * - `contract`: name of the contract on the TS side.
 * - `artifact`: name of the pinned artifact in `noir-contracts/target/`, and its key in `standard_contracts.json`.
 * - `nrConst`: Noir-side constant to emit in `standard_addresses.nr` with the pinned version's address, or `null` to
 *    skip the Noir stamp (used for account-side entrypoints with no Noir consumer).
 *
 * A new standard contract needs a row here and an entry in `standard_contracts.json`. The drift-detection check in the
 * generator and the backup jest test both iterate this list, so coverage is automatic.
 */
const pinnedStandardContracts: { contract: string; artifact: string; nrConst: string | null }[] = [
  {
    contract: 'AuthRegistry',
    artifact: 'auth_registry_contract-AuthRegistry',
    nrConst: 'STANDARD_AUTH_REGISTRY_ADDRESS',
  },
  {
    contract: 'MultiCallEntrypoint',
    artifact: 'multi_call_entrypoint_contract-MultiCallEntrypoint',
    nrConst: 'STANDARD_MULTI_CALL_ENTRYPOINT_ADDRESS',
  },
  {
    contract: 'PublicChecks',
    artifact: 'public_checks_contract-PublicChecks',
    nrConst: 'STANDARD_PUBLIC_CHECKS_ADDRESS',
  },
  {
    contract: 'HandshakeRegistry',
    artifact: 'handshake_registry_contract-HandshakeRegistry',
    nrConst: 'STANDARD_HANDSHAKE_REGISTRY_ADDRESS',
  },
  {
    contract: 'PostQuantumPublicKeyRegistry',
    artifact: 'post_quantum_public_key_registry_contract-PostQuantumPublicKeyRegistry',
    nrConst: 'STANDARD_POST_QUANTUM_PUBLIC_KEY_REGISTRY_ADDRESS',
  },
];

/** A version of a standard contract that the generator derives data for. */
export type StandardContractSource = {
  /** The contract this is a version of. */
  contract: string;
  /** The first stable release that shipped this version, or {@link UNSTABLE_VERSION} if none has. */
  version: string;
  /** Path of the compiled artifact. */
  artifactPath: string;
  /** Noir-side constant to emit with this version's address, or `null` to skip the Noir stamp. */
  nrConst: string | null;
};

/** Name of the file that holds the artifact of a version, without its extension. */
export function getArtifactName({ contract, version }: { contract: string; version: string }): string {
  return `${contract}-${version}`;
}

/**
 * Lists every version of every standard contract: the pinned one, and the deprecated ones. The versions of a contract
 * are listed together, from the oldest to the pinned one.
 */
export async function loadStandardContractSources(): Promise<StandardContractSource[]> {
  const pinnedVersions = JSON.parse(await fs.readFile(PINNED_VERSIONS_PATH, 'utf8'));
  const deprecatedFiles = existsSync(DEPRECATED_ARTIFACTS_PATH) ? await fs.readdir(DEPRECATED_ARTIFACTS_PATH) : [];
  return listStandardContractSources(pinnedVersions, deprecatedFiles);
}

/**
 * Lists the versions of the standard contracts given the contents of `standard_contracts.json` and the names of the
 * deprecated artifacts. Throws if the two contradict each other or name something that is not a standard contract.
 */
export function listStandardContractSources(
  pinnedVersions: Record<string, string>,
  deprecatedFiles: string[],
): StandardContractSource[] {
  const deprecated = deprecatedFiles.map(parseDeprecatedFileName);

  const contracts = pinnedStandardContracts.map(({ contract }) => contract);
  const unknown = deprecated.find(({ contract }) => !contracts.includes(contract));
  if (unknown) {
    throw new Error(`${unknown.file} is not an artifact of a standard contract (${contracts.join(', ')})`);
  }

  const artifacts = pinnedStandardContracts.map(({ artifact }) => artifact);
  const unknownArtifact = Object.keys(pinnedVersions).find(artifact => !artifacts.includes(artifact));
  if (unknownArtifact) {
    throw new Error(
      `standard_contracts.json has ${unknownArtifact}, which is not the artifact of a standard contract ` +
        `(${artifacts.join(', ')})`,
    );
  }

  return pinnedStandardContracts.flatMap(({ contract, artifact, nrConst }) => {
    const version = pinnedVersions[artifact];
    if (version !== UNSTABLE_VERSION && !RELEASE_REGEX.test(version)) {
      throw new Error(
        `standard_contracts.json must map ${artifact} to an X.Y.Z release or "${UNSTABLE_VERSION}", got ${version}`,
      );
    }

    const earlier = deprecated
      .filter(deprecatedVersion => deprecatedVersion.contract === contract)
      .sort((a, b) => compareReleases(a.version, b.version));
    const latest = earlier.at(-1);
    if (version !== UNSTABLE_VERSION && latest && compareReleases(latest.version, version) >= 0) {
      throw new Error(
        `${latest.file} must be from an earlier release than the pinned ${contract}, which is from ${version}`,
      );
    }

    return [
      ...earlier.map(deprecatedVersion => ({
        contract,
        version: deprecatedVersion.version,
        artifactPath: path.join(DEPRECATED_ARTIFACTS_PATH, deprecatedVersion.file),
        nrConst: null,
      })),
      {
        contract,
        version,
        artifactPath: path.join(NOIR_ARTIFACTS_SRC_PATH, `${artifact}.json`),
        nrConst,
      },
    ];
  });
}

const RELEASE_REGEX = /^\d+\.\d+\.\d+$/;

function parseDeprecatedFileName(file: string): { file: string; contract: string; version: string } {
  const match = file.match(/^([A-Za-z]+)-(\d+\.\d+\.\d+)\.json$/);
  if (!match) {
    throw new Error(`${file} in ${DEPRECATED_ARTIFACTS_PATH} is not named <contract>-<release>.json`);
  }
  return { file, contract: match[1], version: match[2] };
}

function compareReleases(a: string, b: string): number {
  return a.localeCompare(b, 'en', { numeric: true });
}

/** Everything derived from a compiled standard-contract artifact that the generator emits. */
export type ContractData = {
  address: AztecAddress;
  classId: Fr;
  artifactHash: Fr;
  privateFunctionsRoot: Fr;
  publicBytecodeCommitment: Fr;
  initializationHash: Fr;
  privateFunctions: { selector: FunctionSelector; vkHash: Fr }[];
};

/**
 * Loads a compiled Noir contract artifact.
 * Throws with `ENOENT` if the artifact isn't built yet — callers may catch this to provide a
 * friendlier "run the build first" message.
 */
export async function loadArtifact(artifactPath: string): Promise<NoirCompiledContract> {
  return JSON.parse(await fs.readFile(artifactPath, 'utf8')) as NoirCompiledContract;
}

/**
 * Derives the address, class ID, and other deployment data for a standard contract from its
 * compiled artifact. Used by both the generator (to write `standard_contract_data.ts`) and the
 * drift test (to verify the committed data matches).
 *
 * Standard contracts come from a trusted source (the build pipeline), so no class verifications
 * are performed.
 */
export async function computeContractData(artifact: NoirCompiledContract): Promise<ContractData> {
  const loaded = loadContractArtifact(artifact);
  const contractClass = await getContractClassFromArtifact(loaded);
  const constructorArtifact = loaded.functions.find(f => f.name === 'constructor');
  const initializationHash = await computeInitializationHash(constructorArtifact, []);
  const instance = {
    version: 2 as const,
    currentContractClassId: contractClass.id,
    originalContractClassId: contractClass.id,
    initializationHash,
    immutablesHash: Fr.ZERO,
    publicKeys: PublicKeys.default(),
    salt: STANDARD_CONTRACT_SALT,
    deployer: STANDARD_CONTRACT_DEPLOYER,
  };
  const address = await computeContractAddressFromInstance(instance);
  return {
    address,
    classId: contractClass.id,
    artifactHash: contractClass.artifactHash,
    privateFunctionsRoot: contractClass.privateFunctionsRoot,
    publicBytecodeCommitment: contractClass.publicBytecodeCommitment,
    initializationHash,
    privateFunctions: contractClass.privateFunctions,
  };
}

/**
 * Throws if two versions have the same address, as when a deprecated artifact does not differ from the pinned one.
 */
export function assertDistinctAddresses(
  contracts: { contract: string; version: string }[],
  contractData: { address: AztecAddress }[],
) {
  const nameByAddress = new Map<string, string>();
  contracts.forEach((contract, i) => {
    const name = getArtifactName(contract);
    const address = contractData[i].address.toString();
    const other = nameByAddress.get(address);
    if (other) {
      throw new Error(`${other} and ${name} are the same version of a standard contract: both have address ${address}`);
    }
    nameByAddress.set(address, name);
  });
}
