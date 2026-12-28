import { unique } from '@aztec-labs/foundation/collection';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';

import { RelayCodecError } from './errors.js';
import { type RelayManifest, readRelayManifest } from './manifest.js';

/**
 * Manifests of the known deployments, as the deployment tool writes them. Each one needs the transaction that deployed
 * it, and has to be from the production factory. After adding one, run the tests of this package with `AZTEC_GENERATE_TEST_DATA=1` to update the table for Noir.
 */
const MANIFESTS: unknown[] = [];

/** The known deployments of the relay contracts. */
export const RELAY_DEPLOYMENTS: readonly RelayManifest[] = readKnownDeployments(MANIFESTS);

/** Reads the manifests of deployments that apps can use, and rejects those that were only made for tests. */
export function readKnownDeployments(manifests: unknown[]): RelayManifest[] {
  return manifests.map(value => {
    const manifest = readRelayManifest(value);
    if (manifest.factoryKind !== 'production') {
      throw new RelayCodecError(
        'invalid_manifest',
        `The deployment of ${manifest.vault} is from the ${manifest.factoryKind} factory, so apps should not find it`,
      );
    }
    return manifest;
  });
}

/** A rollup, as its node reports it. */
export type RelayRollup = {
  l1ChainId: number;
  rollup: EthAddress;
  rollupVersion: number;
};

/**
 * Finds the deployment of a rollup. **It never picks one of several**: the contracts cannot be replaced, so the balance
 * of an app stays in the deployment that it started with, and a newer one is not a substitute.
 * @param query - The exact rollup, and the release of the contracts, which is required if the rollup has more than one.
 * @param deployments - Where to look, by default in the known deployments.
 */
export function getRelayDeployment(
  query: RelayRollup & { release?: string },
  deployments: readonly RelayManifest[] = RELAY_DEPLOYMENTS,
): RelayManifest {
  const { release } = query;
  const candidates = getRelayDeployments(query, deployments);
  const releases = candidates.map(candidate => candidate.release).join(', ');
  const matches = candidates.filter(candidate => release === undefined || candidate.release === release);
  if (matches.length === 0) {
    throw new RelayCodecError(
      'unknown_deployment',
      `The relay contracts of ${describeRollup(query)} are not known for release ${release}, only for: ${releases}`,
    );
  }
  if (matches.length > 1) {
    const vaults = matches.map(({ vault, release }) => `${vault} of release ${release}`).join(', ');
    throw new RelayCodecError(
      'ambiguous_deployment',
      `There are ${matches.length} deployments of the relay contracts for ${describeRollup(query)}: ${vaults}`,
    );
  }
  return matches[0];
}

/**
 * Returns all the deployments of a rollup, from the newest to the oldest. Balances and requests stay in the deployment
 * where they were made, so the older ones are still in use. Fails if there are none.
 */
export function getRelayDeployments(
  query: RelayRollup,
  deployments: readonly RelayManifest[] = RELAY_DEPLOYMENTS,
): RelayManifest[] {
  const { l1ChainId, rollup, rollupVersion } = query;
  const sameRollup = deployments.filter(entry => entry.l1ChainId === l1ChainId && entry.rollup.equals(rollup));
  const matches = sameRollup.filter(entry => entry.rollupVersion === rollupVersion);
  if (sameRollup.length === 0) {
    throw new RelayCodecError('unknown_deployment', `No relay contracts are known for ${describeRollup(query)}`);
  }
  if (matches.length === 0) {
    const versions = unique(sameRollup.map(entry => entry.rollupVersion)).join(', ');
    throw new RelayCodecError(
      'rollup_version_mismatch',
      `The relay contracts of rollup ${rollup} on L1 chain ${l1ChainId} are for version ${versions}, not ${rollupVersion}`,
    );
  }
  return matches.sort((a, b) => getBlockNumber(b) - getBlockNumber(a));
}

function getBlockNumber({ transaction, preparedAtBlock }: RelayManifest): number {
  return transaction?.blockNumber ?? preparedAtBlock;
}

function describeRollup({ l1ChainId, rollup, rollupVersion }: RelayRollup): string {
  return `rollup ${rollup} with version ${rollupVersion} on L1 chain ${l1ChainId}`;
}
