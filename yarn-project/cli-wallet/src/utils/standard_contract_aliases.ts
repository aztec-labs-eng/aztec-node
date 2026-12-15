import { type StandardContractVersion, standardContractVersions } from '@aztec-labs/cli/cli-utils';
import { UNSTABLE_VERSION } from '@aztec-labs/standard-contracts/data';
import { InvalidArgumentError } from 'commander';

/** Thrown when an alias names a standard contract but not which of its versions to use. */
export class UnversionedStandardContractAliasError extends InvalidArgumentError {
  constructor(alias: string, versions: StandardContractVersion[]) {
    const rows = versions.map(({ name, version, address }, i) => ({
      reference: name ? `contracts:${name}` : address.toString(),
      usedBy: describeReleases(version, versions.at(i + 1)?.version),
    }));
    const width = Math.max(...rows.map(({ reference }) => reference.length));
    super(
      [
        `${alias} does not say which version of this standard contract to use.`,
        '',
        'Each contract calls the version that its Aztec.nr release uses, so contracts compiled with different releases may',
        'use different versions, at different addresses. These are the versions this CLI knows:',
        '',
        ...rows.map(
          ({ reference, usedBy }) => `  ${reference.padEnd(width)}  used by contracts compiled with ${usedBy}`,
        ),
      ].join('\n'),
    );
  }
}

function describeReleases(version: string, nextVersion: string | undefined): string {
  if (version === UNSTABLE_VERSION) {
    return 'the Aztec.nr pre-release that this CLI belongs to';
  }
  if (nextVersion === undefined) {
    return `Aztec.nr ${version} or later`;
  }
  return nextVersion === UNSTABLE_VERSION
    ? `Aztec.nr ${version} or a later stable release`
    : `Aztec.nr ${version} up to, but not including, ${nextVersion}`;
}

/**
 * Throws if an alias is the plain name of a standard contract, such as `contracts:HandshakeRegistry`, because the
 * version it refers to would depend on the release of the CLI.
 *
 * `address` is what the alias points to, if it exists. A user may have given the name to a contract of their own, and
 * that alias can be used.
 */
export function assertAliasIsVersioned(alias: string, address: string | undefined) {
  const versions = standardContractVersions.filter(({ contract }) => alias === `contracts:${contract}`);
  if (versions.length === 0) {
    return;
  }
  const isStandard = versions.some(version => version.address.toString() === address?.toLowerCase());
  if (address === undefined || isStandard) {
    throw new UnversionedStandardContractAliasError(alias, versions);
  }
}
