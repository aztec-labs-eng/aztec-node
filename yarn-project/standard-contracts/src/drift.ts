// Build-time-only rendering and drift-detection plumbing shared by the generator
// (`scripts/generate_data.ts`) and the backup jest test (`standard_contract_data.test.ts`). Lives
// outside `contract_data.ts` so that `prettier` (a devDependency used only here) does not become a
// transitive runtime import of the published package.
import { unique } from '@aztec-labs/foundation/collection';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { promises as fs } from 'fs';
import path from 'path';
import * as prettier from 'prettier';

import {
  type ContractData,
  NOIR_STANDARD_ADDRESSES_PATHS,
  STANDARD_CONTRACT_ARTIFACTS_LAZY_OUTPUT_PATH,
  STANDARD_CONTRACT_ARTIFACTS_OUTPUT_PATH,
  STANDARD_CONTRACT_DATA_OUTPUT_PATH,
  STANDARD_CONTRACT_SALT,
  type StandardContractSource,
  UNSTABLE_VERSION,
  assertDistinctAddresses,
  getArtifactName,
} from './contract_data.js';

const GENERATED_HEADER = '// GENERATED FILE - DO NOT EDIT. RUN `yarn generate` or `yarn generate:data`';

/** Renders an object with an entry for each contract, which has one for each of its versions, given the values. */
function renderByVersion(contracts: StandardContractSource[], values: string[]): string {
  const versions = contracts.map(({ contract, version }, i) => ({ contract, entry: `'${version}': ${values[i]}` }));
  const entries = getContractNames(contracts).map(name => {
    const versionEntries = versions.filter(({ contract }) => contract === name).map(({ entry }) => entry);
    return `${name}: { ${versionEntries.join(', ')} }`;
  });
  return `{ ${entries.join(', ')} }`;
}

function getContractNames(contracts: StandardContractSource[]): string[] {
  return unique(contracts.map(({ contract }) => contract));
}

function generateNames(contracts: StandardContractSource[]) {
  return `
    export const standardContractNames = [
      ${getContractNames(contracts)
        .map(name => `'${name}'`)
        .join(',\n')}
    ] as const;

    export type StandardContractName = typeof standardContractNames[number];

    /**
     * The version of a standard contract that no stable release has shipped. The others are named after the first that
     * did.
     */
    export const UNSTABLE_VERSION = '${UNSTABLE_VERSION}';

    /** A value for every version of each standard contract, from the oldest to the latest. */
    export type ByStandardContractVersion<T> = Record<StandardContractName, Record<string, T>>;
  `;
}

function generateSalts(contracts: StandardContractSource[]) {
  const salt = `new Fr(${STANDARD_CONTRACT_SALT.toNumber()})`;
  return `
    export const StandardContractSalt = ${renderByVersion(
      contracts,
      contracts.map(() => salt),
    )} satisfies ByStandardContractVersion<Fr>;
  `;
}

function generateAddresses(contracts: StandardContractSource[], contractData: ContractData[]) {
  const addresses = contractData.map(d => `AztecAddress.fromStringUnsafe('${d.address.toString()}')`);
  const latest = getContractNames(contracts).map(name => {
    const { version } = contracts.findLast(({ contract }) => contract === name)!;
    return `${name}: StandardContractAddress.${name}['${version}']`;
  });
  return `
    export const StandardContractAddress = ${renderByVersion(contracts, addresses)} satisfies ByStandardContractVersion<AztecAddress>;

    /**
     * Address of the latest version of each standard contract, which is the one that contracts compiled with this
     * release's Aztec.nr call. It changes between releases.
     */
    export const LatestStandardContractAddress: Record<StandardContractName, AztecAddress> = { ${latest.join(', ')} };
  `;
}

function generateClassIdPreimages(contracts: StandardContractSource[], contractData: ContractData[]) {
  const renderFr = (value: Fr) => `Fr.fromString('${value.toString()}')`;
  const classIds = contractData.map(d => renderFr(d.classId));
  const preimages = contractData.map(
    d => `{
      artifactHash: ${renderFr(d.artifactHash)},
      privateFunctionsRoot: ${renderFr(d.privateFunctionsRoot)},
      publicBytecodeCommitment: ${renderFr(d.publicBytecodeCommitment)},
    }`,
  );
  const initializationHashes = contractData.map(d => renderFr(d.initializationHash));
  const privateFunctions = contractData.map(d => {
    const functions = d.privateFunctions.map(
      fn =>
        `{ selector: FunctionSelector.fromField(${renderFr(fn.selector.toField())}), vkHash: ${renderFr(fn.vkHash)} }`,
    );
    return `[${functions.join(', ')}]`;
  });
  return `
    export const StandardContractClassId = ${renderByVersion(contracts, classIds)} satisfies ByStandardContractVersion<Fr>;

    export const StandardContractClassIdPreimage = ${renderByVersion(contracts, preimages)} satisfies ByStandardContractVersion<{ artifactHash: Fr; privateFunctionsRoot: Fr; publicBytecodeCommitment: Fr }>;

    export const StandardContractInitializationHash = ${renderByVersion(contracts, initializationHashes)} satisfies ByStandardContractVersion<Fr>;

    export const StandardContractPrivateFunctions = ${renderByVersion(contracts, privateFunctions)} satisfies ByStandardContractVersion<{ selector: FunctionSelector; vkHash: Fr }[]>;
  `;
}

/**
 * Renders the unformatted TypeScript content for `standard_contract_data.ts`. Run {@link formatTs}
 * on the result before comparing against the committed file — the committed file has been
 * prettier-formatted, so unformatted bytes will not byte-match.
 */
export function renderOutputFile(contracts: StandardContractSource[], contractData: ContractData[]): string {
  return `
    ${GENERATED_HEADER}
    import { Fr } from '@aztec-labs/foundation/curves/bn254';
    import { FunctionSelector } from '@aztec-labs/stdlib/abi';
    import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';

    ${generateNames(contracts)}

    ${generateSalts(contracts)}

    ${generateAddresses(contracts, contractData)}

    ${generateClassIdPreimages(contracts, contractData)}
  `;
}

const getArtifactImportPath = (contract: StandardContractSource) => `../artifacts/${getArtifactName(contract)}.json`;

/** Renders the unformatted content of the module that imports every artifact statically. */
function renderArtifactsFile(contracts: StandardContractSource[]): string {
  const variables = contracts.map(contract => getArtifactName(contract).replace(/[-.]/g, '_'));
  const imports = contracts.map(
    (contract, i) => `import ${variables[i]} from '${getArtifactImportPath(contract)}' with { type: 'json' };`,
  );
  const loaders = variables.map(variable => `() => Promise.resolve(${variable})`);
  return `
    ${GENERATED_HEADER}
    /* eslint-disable camelcase */
    import type { NoirCompiledContract } from '@aztec-labs/stdlib/noir';

    ${imports.sort().join('\n')}
    import type { ByStandardContractVersion } from './standard_contract_data.js';

    /** Returns the compiled artifact of each version of the standard contracts. */
    export const standardContractArtifacts: ByStandardContractVersion<() => Promise<NoirCompiledContract>> = ${renderByVersion(contracts, loaders)};
  `;
}

/** Renders the unformatted content of the module that imports each artifact when it is needed. */
function renderLazyArtifactsFile(contracts: StandardContractSource[]): string {
  const loaders = contracts.map(contract => `async () => (await import('${getArtifactImportPath(contract)}')).default`);
  return `
    ${GENERATED_HEADER}
    import type { NoirCompiledContract } from '@aztec-labs/stdlib/noir';

    import type { ByStandardContractVersion } from './standard_contract_data.js';

    // Cannot assert these imports as it's incompatible with bundlers like vite
    // https://github.com/vitejs/vite/issues/19095#issuecomment-2566074352
    // Even if now supported by all major browsers, the MIME type is replaced with
    // "text/javascript"
    // In the meantime, these lazy imports are INCOMPATIBLE WITH NODEJS
    /** Imports the compiled artifact of each version of the standard contracts. */
    export const standardContractArtifacts: ByStandardContractVersion<() => Promise<NoirCompiledContract>> = ${renderByVersion(contracts, loaders)};
  `;
}

/**
 * Renders the content for each `standard_addresses.nr` twin. Format-stable — `nargo fmt` will not
 * rewrite the output, so the bytes returned here are byte-equal to what should be on disk.
 */
export function renderNoirAddresses(rows: { nrConst: string; address: AztecAddress }[]): string {
  // Pre-wrapped to survive `nargo fmt`'s line-width pass without diff churn.
  const globals = rows
    .map(
      r => `pub global ${r.nrConst}: AztecAddress = AztecAddress::from_field(
    ${r.address.toField().toString()},
);`,
    )
    .join('\n\n');
  return `// GENERATED FILE - DO NOT EDIT. RUN \`yarn workspace @aztec-labs/standard-contracts run generate\`.
use protocol_types::{address::AztecAddress, traits::FromField};

${globals}
`;
}

/**
 * Formats TypeScript content with the repo's prettier config so the bytes emitted by the generator
 * (and the expected bytes used by the drift test) match what the eventual `format` step in
 * bootstrap.sh produces. Without this normalization the drift check would false-positive on every
 * run since the raw template-string output differs from the prettier-formatted committed content.
 *
 * The typescript/estree plugins are loaded eagerly and passed explicitly: prettier 3's default
 * lazy-loading via ESM dynamic import is unreliable under jest's `experimental-vm-modules` (the
 * VM context can tear down before the dynamic import resolves), which causes intermittent
 * `Cannot read properties of undefined (reading 'estree')` failures.
 */
export async function formatTs(filePath: string, content: string): Promise<string> {
  const [typescriptPlugin, estreePlugin] = await Promise.all([
    import('prettier/plugins/typescript.js'),
    import('prettier/plugins/estree.js'),
  ]);
  const config = (await prettier.resolveConfig(path.resolve(filePath))) ?? {};
  return prettier.format(content, {
    ...config,
    filepath: filePath,
    parser: 'typescript',
    plugins: [typescriptPlugin.default ?? typescriptPlugin, estreePlugin.default ?? estreePlugin],
  });
}

/** A rendered target file: the destination path and the exact bytes that should be on disk. */
export type RenderedTarget = { path: string; content: string };

/**
 * Renders every generator output target (the TS files plus each `standard_addresses.nr` twin)
 * from a list of derived `ContractData`. The TS output is prettier-formatted so the result is
 * byte-comparable against the committed files. Both the generator and the drift test build their
 * comparison against this single function.
 */
export async function renderAllTargets(
  contracts: StandardContractSource[],
  contractData: ContractData[],
): Promise<RenderedTarget[]> {
  assertDistinctAddresses(contracts, contractData);
  const tsFiles = [
    { path: STANDARD_CONTRACT_DATA_OUTPUT_PATH, content: renderOutputFile(contracts, contractData) },
    { path: STANDARD_CONTRACT_ARTIFACTS_OUTPUT_PATH, content: renderArtifactsFile(contracts) },
    { path: STANDARD_CONTRACT_ARTIFACTS_LAZY_OUTPUT_PATH, content: renderLazyArtifactsFile(contracts) },
  ];
  const noirRows = contracts
    .map((c, i) => ({ nrConst: c.nrConst, address: contractData[i].address }))
    .filter((row): row is { nrConst: string; address: AztecAddress } => row.nrConst !== null);
  const noirContent = renderNoirAddresses(noirRows);
  return [
    ...(await Promise.all(tsFiles.map(async f => ({ path: f.path, content: await formatTs(f.path, f.content) })))),
    ...NOIR_STANDARD_ADDRESSES_PATHS.map(p => ({ path: p, content: noirContent })),
  ];
}

/**
 * Reads a file's current content, or returns `null` if it doesn't exist. Used by the generator to
 * compare against freshly rendered output before deciding to overwrite, and by the drift test to
 * compare the committed file's bytes against the expected bytes.
 */
export async function readIfExists(filePath: string): Promise<string | null> {
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch (err: any) {
    if (err.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

/**
 * Compares `content` against the bytes currently at `filePath`. If they differ (including the file
 * not existing), writes the new content and returns `true`. If they match, leaves the file
 * untouched and returns `false`. Skipping the write when the content is identical avoids mtime
 * churn that would otherwise re-trigger downstream build steps on every generator run.
 */
export async function writeIfChanged(filePath: string, content: string): Promise<boolean> {
  const existing = await readIfExists(filePath);
  if (existing === content) {
    return false;
  }
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content);
  return true;
}
