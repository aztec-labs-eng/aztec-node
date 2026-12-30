import { readTestData, writeTestData } from '@aztec-labs/foundation/testing/files';

import { RELAY_DEPLOYMENTS } from './deployments.js';
import type { RelayManifest } from './manifest.js';
import { makeRelayManifest } from './test/manifests.js';

// @dependency ../../../noir-projects/noir-contracts/contracts/relay/relay_request_lib/src/deployments.nr
const NOIR_FILE = 'noir-projects/noir-contracts/contracts/relay/relay_request_lib/src/deployments.nr';

const HEADER = `//! The known deployments of the relay contracts, by L1 chain, rollup version and release. A contract that uses one of
//! them is bound to it: later deployments have another ledger and other balances.
//!
//! DO NOT EDIT. Generated from the table in \`yarn-project/relay-lib\`, by its test \`noir_deployments.test.ts\`.
`;

function getConstantName({ l1ChainId, rollupVersion, release }: RelayManifest): string {
  return `CHAIN_${l1ChainId}_ROLLUP_${rollupVersion}_RELEASE_${release.replace(/[^0-9A-Za-z]/g, '_').toUpperCase()}`;
}

function renderDeployment(manifest: RelayManifest): string {
  const { l1ChainId, rollup, rollupVersion, release, ledger, vault } = manifest;
  return `
/// Release ${release} on L1 chain ${l1ChainId}, for version ${rollupVersion} of the rollup, which is
/// ${rollup}.
pub global ${getConstantName(manifest)}: RelayDeployment = RelayDeployment {
    l1_chain_id: ${l1ChainId},
    rollup_version: ${rollupVersion},
    ledger: AztecAddress::from_field(
        ${ledger},
    ),
    vault: EthAddress::from_field(${vault}),
};
`;
}

function renderNoirDeployments(deployments: readonly RelayManifest[]): string {
  if (deployments.length === 0) {
    return HEADER;
  }
  const names = deployments.map(getConstantName);
  const repeated = names.find((name, index) => names.indexOf(name) !== index);
  if (repeated) {
    throw new Error(`Two deployments would be called ${repeated} in Noir`);
  }
  return `${HEADER}
use crate::request::RelayDeployment;
use aztec::protocol::{address::{AztecAddress, EthAddress}, traits::FromField};
${deployments.map(renderDeployment).join('')}`;
}

describe('Noir deployments', () => {
  it('match the table', () => {
    const rendered = renderNoirDeployments(RELAY_DEPLOYMENTS);
    writeTestData(NOIR_FILE, rendered);
    expect(readTestData(NOIR_FILE).toString()).toEqual(rendered);
  });

  it('have the values of the manifest', async () => {
    const manifest = await makeRelayManifest({ release: '6.3.0-rc.1', l1ChainId: 11155111, rollupVersion: 4 });
    const rendered = renderNoirDeployments([manifest]);
    expect(rendered).toContain('pub global CHAIN_11155111_ROLLUP_4_RELEASE_6_3_0_RC_1: RelayDeployment');
    expect(rendered).toContain('l1_chain_id: 11155111,');
    expect(rendered).toContain('rollup_version: 4,');
    expect(rendered).toMatch(new RegExp(`ledger: AztecAddress::from_field\\(\\s*${manifest.ledger},`));
    expect(rendered).toContain(`vault: EthAddress::from_field(${manifest.vault})`);
  });

  it('cannot share a name', async () => {
    const manifests = [await makeRelayManifest(), await makeRelayManifest()];
    expect(() => renderNoirDeployments(manifests)).toThrow(/CHAIN_1_ROLLUP_6_RELEASE_1_2_3/);
  });
});
