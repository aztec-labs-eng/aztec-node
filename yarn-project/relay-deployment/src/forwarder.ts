import type { ExtendedViemWalletClient, ViemClient } from '@aztec-labs/ethereum/types';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { RelayManifest } from '@aztec-labs/relay-lib';

import { findManifestMismatches } from './bindings.js';
import { RELEASE_CODE, findCodeMismatch } from './code.js';
import { DEFAULT_TIMEOUT_MS, type DeployRelayOptions, assertChain } from './deploy.js';
import { RelayDeploymentError } from './errors.js';
import { getForwarderDeployment } from './forwarder-address.js';
import { deployThroughProxy } from './proxy.js';
import { type RelayRelease, assertManifestOfRelease } from './release.js';

/**
 * Gas that a relay proof forwarder keeps from the rollup to record the proof, as its `RESERVED_GAS`. It mostly does not
 * use it, but a transaction needs a limit with all of it on top of what it uses.
 */
export const FORWARDER_RESERVED_GAS = (350_000n * 64n) / 63n + 15_000n;

/**
 * Deploys the contract with which provers record their proofs in the vault of a manifest, unless it is there already. Any
 * account can do it.
 * @returns The manifest with the address of the forwarder.
 */
export async function deployProofForwarder(
  client: ExtendedViemWalletClient,
  manifest: RelayManifest,
  release: RelayRelease,
  { log, timeoutMs = DEFAULT_TIMEOUT_MS }: DeployRelayOptions = {},
): Promise<RelayManifest> {
  await assertVaultDeployed(client, manifest, release);
  const { address, paddedSalt, calldata } = getForwarderDeployment(manifest.vault);
  const proofForwarder = EthAddress.fromString(address);
  await deployThroughProxy(
    client,
    {
      name: 'proof forwarder',
      address: proofForwarder,
      salt: paddedSalt,
      initCode: calldata,
      deployedCode: RELEASE_CODE.forwarder,
    },
    { log, timeoutMs },
  );
  return { ...manifest, proofForwarder };
}

/** Checks that the vault of a manifest is deployed, on the chain of the client, before deploying a contract for it. */
export async function assertVaultDeployed(client: ViemClient, manifest: RelayManifest, release: RelayRelease) {
  assertManifestOfRelease(manifest, release);
  await assertChain(client, manifest);
  const { vault } = manifest;
  const mismatch = findCodeMismatch(await client.getCode({ address: vault.toString() }), RELEASE_CODE.vault);
  if (mismatch) {
    throw new RelayDeploymentError('not_deployed', `The vault is not at ${vault}: ${mismatch}. Deploy it first.`);
  }
  const mismatches = await findManifestMismatches(client, manifest);
  if (mismatches.length > 0) {
    throw new RelayDeploymentError(
      'addresses_taken',
      `The vault at ${vault} is not the one of the manifest: ${mismatches.join('; ')}.`,
    );
  }
}
