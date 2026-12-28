import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { RelayManifest } from '@aztec-labs/relay-lib';

import { deployRelayContracts } from '../deploy.js';
import { type RelayDeploymentTarget, prepareRelayDeployment } from '../prepare.js';
import type { RelayRelease } from '../release.js';

/** A release with a ledger that does not exist, for tests that do not use it. */
export const TEST_RELEASE: RelayRelease = { release: 'test', ledgerClassId: new Fr(0x1ed6e4) };

/**
 * Deploys the relay contracts for a rollup as the deployment tool does. By default, it uses the development factory, and
 * the account of the client is the governance of the vault.
 * @param target - The rollup, and any other value to replace.
 * @param release - Needs the class of the ledger if the test uses it on L2.
 */
export async function deployRelayForTests(
  client: ExtendedViemWalletClient,
  target: Pick<RelayDeploymentTarget, 'rollup'> & Partial<RelayDeploymentTarget>,
  release: RelayRelease = TEST_RELEASE,
): Promise<RelayManifest> {
  const governance = EthAddress.fromString(client.account.address);
  const defaults = { factoryKind: 'development', governance } as const;
  const manifest = await prepareRelayDeployment(client, { ...defaults, ...target }, release);
  return deployRelayContracts(client, manifest, release);
}
