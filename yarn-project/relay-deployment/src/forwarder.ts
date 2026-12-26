import { DEPLOYER_ADDRESS } from '@aztec-labs/ethereum/deploy-aztec-l1-contracts';
import { getExpectedAddress } from '@aztec-labs/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient, ViemClient } from '@aztec-labs/ethereum/types';
import { describeErrorWithoutUrls } from '@aztec-labs/ethereum/utils';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { sleep } from '@aztec-labs/foundation/sleep';
import { Timer } from '@aztec-labs/foundation/timer';
import { RelayProofForwarderAbi, RelayProofForwarderBytecode } from '@aztec-labs/l1-contracts.js';
import type { RelayManifest } from '@aztec-labs/relay-lib';
import { type Hex, concatHex, keccak256, zeroHash } from 'viem';

import { RELEASE_CODE, findCodeMismatch } from './code.js';
import { DEFAULT_TIMEOUT_MS, type DeployRelayOptions, assertChain } from './deploy.js';
import { RelayDeploymentError } from './errors.js';
import { hasCode } from './network.js';
import { type RelayRelease, assertManifestOfRelease } from './release.js';
import { signTransaction } from './transaction.js';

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

  const { address, paddedSalt, calldata } = getForwarderDeployment(vault);
  const proofForwarder = EthAddress.fromString(address);
  if (!(await hasCode(client, proofForwarder))) {
    if (!(await hasCode(client, EthAddress.fromString(DEPLOYER_ADDRESS)))) {
      throw new RelayDeploymentError(
        'not_deployed',
        `This chain does not have the deterministic deployment proxy, at ${DEPLOYER_ADDRESS}. Deploy it first.`,
      );
    }
    const nonce = await client.getTransactionCount({ address: client.account.address, blockTag: 'pending' });
    const data = concatHex([paddedSalt, calldata]);
    const { serializedTransaction } = await signTransaction(client, { to: DEPLOYER_ADDRESS, data, nonce });
    const hash = keccak256(serializedTransaction);
    try {
      await client.sendRawTransaction({ serializedTransaction });
    } catch (err) {
      // The RPC may have accepted it even if it did not answer.
      if (!(await client.getTransaction({ hash }).catch(() => undefined))) {
        throw new RelayDeploymentError(
          'not_included',
          `Could not send the deployment: ${describeErrorWithoutUrls(err)} Run this again to continue.`,
        );
      }
    }
    log?.info(`Sent the deployment of the proof forwarder`, { hash });
    await waitUntilDeployed(client, proofForwarder, hash, timeoutMs);
  }
  const forwarderMismatch = findCodeMismatch(await client.getCode({ address }), RELEASE_CODE.forwarder);
  if (forwarderMismatch) {
    throw new RelayDeploymentError(
      'not_deployed',
      `The proof forwarder is not at ${proofForwarder}: ${forwarderMismatch}. Run this again to continue.`,
    );
  }
  return { ...manifest, proofForwarder };
}

/**
 * Waits until the forwarder is deployed, by this transaction or by any other. It does not use the function of viem that
 * waits for a receipt, which only asks again when there is a new block, and misses the ones that come while it looks for
 * a replacement of the transaction.
 */
async function waitUntilDeployed(client: ViemClient, forwarder: EthAddress, hash: Hex, timeoutMs: number) {
  const timer = new Timer();
  while (timer.ms() < timeoutMs) {
    // It has been sent, so a failure of the RPC is no reason to stop.
    const receipt = await client.getTransactionReceipt({ hash }).catch(() => undefined);
    if (await hasCode(client, forwarder).catch(() => false)) {
      return;
    }
    if (receipt?.status === 'reverted') {
      throw new RelayDeploymentError('not_deployed', `The transaction ${hash} failed. Run this again to continue.`);
    }
    await sleep(client.pollingInterval);
  }
  throw new RelayDeploymentError(
    'not_included',
    `The transaction ${hash} is not included after ${Math.round(timeoutMs / 1000)}s. Run this again to continue.`,
  );
}
