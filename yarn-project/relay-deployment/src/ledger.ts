import type { SendInteractionOptions, WaitOpts } from '@aztec-labs/aztec.js/contracts';
import type { Wallet } from '@aztec-labs/aztec.js/wallet';
import { RelayLedgerContract, RelayLedgerContractArtifact } from '@aztec-labs/noir-contracts.js/RelayLedger';
import { type RelayManifest, assertLedgerAddress, assertRelayManifest, getLedgerInstance } from '@aztec-labs/relay-lib';
import { getContractClassFromArtifact } from '@aztec-labs/stdlib/contract';
import type { AztecNode } from '@aztec-labs/stdlib/interfaces/client';
import { getPackageVersion } from '@aztec-labs/stdlib/update-checker';

import { RelayDeploymentError } from './errors.js';
import { type RelayRelease, assertManifestOfRelease } from './release.js';

/** Returns the release of this software, and the class of the ledger that comes with it. */
export async function getRelayRelease(): Promise<RelayRelease> {
  const { id } = await getContractClassFromArtifact(RelayLedgerContractArtifact);
  return { release: getPackageVersion(), ledgerClassId: id };
}

/**
 * Deploys the ledger of a manifest on L2, unless it is there already. Any account can do it, since the address does not
 * depend on who does. **Verify the L1 contracts first**, once their deployment is final, since the ledger only works with
 * those ones.
 * @param options - Who sends the transaction, how it pays for it, and how to wait for it.
 */
export async function deployRelayLedger(
  wallet: Wallet,
  node: Pick<AztecNode, 'getNodeInfo' | 'getContract'>,
  manifest: RelayManifest,
  options: SendInteractionOptions<WaitOpts | undefined>,
): Promise<RelayLedgerContract> {
  assertRelayManifest(manifest);
  await assertLedgerAddress(manifest);
  assertManifestOfRelease(manifest, await getRelayRelease());

  await assertNodeOfRollup(node, manifest);

  const { ledger, ledgerInstance } = manifest;
  if (await node.getContract(ledger)) {
    await wallet.registerContract(getLedgerInstance(manifest), RelayLedgerContractArtifact);
    return RelayLedgerContract.at(ledger, wallet);
  }
  const { salt, immutablesHash, publicKeys } = ledgerInstance;
  const deployment = RelayLedgerContract.deploy(wallet, { salt, immutablesHash, publicKeys, universalDeploy: true });
  const address = await deployment.getAddress();
  if (!address.equals(ledger)) {
    throw new RelayDeploymentError(
      'wrong_manifest',
      `The ledger would be deployed at ${address} and not at ${ledger}.`,
    );
  }
  const { contract } = await deployment.send(options);
  return contract;
}

/** Fails if a node is not for the rollup of a manifest. */
export async function assertNodeOfRollup(
  node: Pick<AztecNode, 'getNodeInfo'>,
  { l1ChainId, rollup, rollupVersion }: RelayManifest,
): Promise<void> {
  const info = await node.getNodeInfo();
  const nodeRollup = info.l1ContractAddresses.rollupAddress;
  if (info.l1ChainId !== l1ChainId || !nodeRollup.equals(rollup) || info.rollupVersion !== rollupVersion) {
    throw new RelayDeploymentError(
      'wrong_rollup',
      `The node is for rollup ${nodeRollup} with version ${info.rollupVersion} on L1 chain ${info.l1ChainId}, and the ` +
        `manifest for ${rollup} with version ${rollupVersion} on ${l1ChainId}.`,
    );
  }
}
