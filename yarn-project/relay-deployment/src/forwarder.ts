import { getExpectedAddress } from '@aztec-labs/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { RelayProofForwarderAbi, RelayProofForwarderBytecode } from '@aztec-labs/l1-contracts.js';
import type { RelayManifest } from '@aztec-labs/relay-lib';
import { zeroHash } from 'viem';

import { findManifestMismatches } from './bindings.js';
import { RELEASE_CODE, findCodeMismatch } from './code.js';
import { DEFAULT_TIMEOUT_MS, type DeployRelayOptions, assertChain } from './deploy.js';
import { RelayDeploymentError } from './errors.js';
import { deployThroughProxy } from './proxy.js';
import { type RelayRelease, assertManifestOfRelease } from './release.js';

/**
 * Returns the address of the forwarder that records proofs in a vault. It comes from the bytecode of the forwarder and
 * the vault, through the deterministic deployment proxy, so anyone can deploy it, and only once.
 */
export function computeProofForwarderAddress(vault: EthAddress): EthAddress {
  return EthAddress.fromString(getForwarderDeployment(vault).address);
}

function getForwarderDeployment(vault: EthAddress) {
  return getExpectedAddress(RelayProofForwarderAbi, RelayProofForwarderBytecode, [vault.toString()], zeroHash);
}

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

  const { address, paddedSalt, calldata } = getForwarderDeployment(vault);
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
