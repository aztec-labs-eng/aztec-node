import type { ExtendedViemWalletClient, ViemClient } from '@aztec-labs/ethereum/types';
import { describeErrorWithoutUrls } from '@aztec-labs/ethereum/utils';
import type { Logger } from '@aztec-labs/foundation/log';
import { sleep } from '@aztec-labs/foundation/sleep';
import { Timer } from '@aztec-labs/foundation/timer';
import {
  RelayExecutorBytecode,
  RelayFactoryAbi,
  RelayFactoryBytecode,
  RelayVaultBytecode,
} from '@aztec-labs/l1-contracts.js';
import {
  type RelayDeploymentTransaction,
  type RelayManifest,
  assertLedgerAddress,
  assertRelayManifest,
  getRelayFactorySalt,
} from '@aztec-labs/relay-lib';
import { readInRanges } from '@aztec-labs/relay-lib/client';
import { type Hex, type Log, encodeFunctionData, parseEventLogs } from 'viem';

import { findManifestMismatches, isSameHex } from './bindings.js';
import { RELEASE_CODE } from './code.js';
import { RelayDeploymentError } from './errors.js';
import { getDeploymentCount, hasCode } from './network.js';
import { checkRollup, findOxideAdapter } from './prepare.js';
import { deployThroughProxy } from './proxy.js';
import { type RelayRelease, assertManifestOfRelease } from './release.js';
import { type SignedTransaction, sendTransaction, signTransaction, waitForPendingTransactions } from './transaction.js';

export const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;

/** How to wait for the transaction, and what to do meanwhile. */
export type DeployRelayOptions = {
  log?: Logger;
  /** How long to wait until a transaction is included. */
  timeoutMs?: number;
};

/** How the deployment of a manifest is on L1, unless it can no longer happen. */
type DeploymentState =
  /** The contracts of the manifest are there. */
  | 'deployed'
  /** The factory would deploy them now. */
  | 'open'
  /** They would be the first ones of a factory that does not exist yet. */
  | 'no_factory'
  /** The RPC has different blocks in its answers. */
  | 'unknown';

/**
 * Deploys the vault and its executor at the addresses of a manifest, which has to be saved before. It deploys the factory
 * too, if the chain does not have it. Run it again after any failure: it goes on from where it stopped. **It never
 * deploys the contracts twice**, since the factory only accepts the vault of the manifest once, no matter how many
 * transactions ask for it.
 * @param client - Client of any account. Another one can go on with the deployment.
 * @returns The manifest with the transaction that deployed them. Verify it once the transaction is final, before
 * deploying the ledger.
 */
export async function deployRelayContracts(
  client: ExtendedViemWalletClient,
  manifest: RelayManifest,
  release: RelayRelease,
  { log, timeoutMs = DEFAULT_TIMEOUT_MS }: DeployRelayOptions = {},
): Promise<RelayManifest> {
  assertRelayManifest(manifest);
  await assertLedgerAddress(manifest);
  assertManifestOfRelease(manifest, release);
  await assertChain(client, manifest);

  await deployUntilDone(client, manifest, { log, timeoutMs });

  const final = await findFinalDeployment(client, manifest);
  const mismatches = final ? await findManifestMismatches(client, manifest, final.finalizedBlock) : [];
  if (mismatches.length > 0) {
    throw addressesTakenError(manifest, mismatches, true);
  }
  const transaction = final?.transaction ?? (await findDeploymentTransaction(client, manifest));
  if (!transaction) {
    throw new RelayDeploymentError(
      'not_deployed',
      `The vault of the manifest is at ${manifest.vault}, but the RPC does not have the event of its deployment. Try ` +
        `again, or use another RPC.`,
    );
  }
  log?.info(`The relay contracts were deployed in L1 block ${transaction.blockNumber}`, { ...transaction });
  const oxideAdapter = manifest.oxideAdapter ?? (await findOxideAdapter(client));
  return { ...manifest, transaction, ...(oxideAdapter && { oxideAdapter }) };
}

/** Returns the call to the factory that deploys the contracts of a manifest. */
export function encodeRelayDeployment({ rollup, ledger, governance, vault }: RelayManifest): Hex {
  return encodeFunctionData({
    abi: RelayFactoryAbi,
    functionName: 'deploy',
    args: [
      rollup.toString(),
      ledger.toString(),
      governance.toString(),
      vault.toString(),
      RelayExecutorBytecode,
      RelayVaultBytecode,
    ],
  });
}

/**
 * Finds the transaction in which the factory of a manifest deployed its vault. **It does not say what the vault is for**,
 * since anyone can deploy at that address.
 * @param toBlock - Last L1 block to look at, or the latest one.
 */
export async function findDeploymentTransaction(
  client: ViemClient,
  { factory, vault, preparedAtBlock }: Pick<RelayManifest, 'factory' | 'vault' | 'preparedAtBlock'>,
  toBlock?: bigint,
): Promise<RelayDeploymentTransaction | undefined> {
  const lastBlock = toBlock ?? (await client.getBlockNumber({ cacheTime: 0 }));
  const events = await readInRanges(BigInt(preparedAtBlock) + 1n, lastBlock, range =>
    client.getContractEvents({
      ...range,
      address: factory.toString(),
      abi: RelayFactoryAbi,
      eventName: 'RelayDeployed',
      args: { vault: vault.toString() },
      strict: true,
    }),
  );
  return events[0] && { hash: events[0].transactionHash, blockNumber: Number(events[0].blockNumber) };
}

/**
 * Finds the deployment of the vault of a manifest if it is final. The nodes behind an RPC can have different blocks, so
 * whatever is concluded from it being final has to be **read at the block that this returns**. A node that does not have
 * that block fails, while at the latest one it could answer with a vault that is no longer on the chain.
 */
async function findFinalDeployment(
  client: ViemClient,
  manifest: RelayManifest,
): Promise<{ transaction: RelayDeploymentTransaction; finalizedBlock: bigint } | undefined> {
  const { number: finalizedBlock } = await client.getBlock({ blockTag: 'finalized', includeTransactions: false });
  const transaction = await findDeploymentTransaction(client, manifest, finalizedBlock);
  return transaction && { transaction, finalizedBlock };
}

/** Fails if the client is not for the chain of a manifest. */
export async function assertChain(client: ViemClient, { l1ChainId }: RelayManifest): Promise<void> {
  const chainId = await client.getChainId();
  if (chainId !== l1ChainId) {
    throw new RelayDeploymentError('wrong_manifest', `The manifest is for L1 chain ${l1ChainId}, not for ${chainId}.`);
  }
}

/** Deploys what is missing, one transaction at a time, and returns once the contracts of the manifest are there. */
async function deployUntilDone(
  client: ExtendedViemWalletClient,
  manifest: RelayManifest,
  { log, timeoutMs }: { log?: Logger; timeoutMs: number },
): Promise<void> {
  const isDeployed = async () => (await readState(client, manifest)) === 'deployed';
  const timer = new Timer();
  /** The deployment that this run sent. It never sends another one, since the RPC could have lost sight of the first. */
  let sent: Hex | undefined;
  let isWaiting = false;
  let lastError: unknown;
  do {
    try {
      if (!sent) {
        const options = { log, timeoutMs: timeoutMs - timer.ms() };
        isWaiting = (await waitForPendingTransactions(client, 'vault', isDeployed, options)) || isWaiting;
      }
      const state = await readState(client, manifest);
      if (state === 'deployed') {
        return;
      }
      if (sent) {
        await assertNotFailed(client, manifest, sent);
      } else if (state === 'no_factory') {
        await deployFactory(client, manifest, { log, timeoutMs });
        continue;
      } else if (state === 'open') {
        sent = await sendDeployment(client, manifest, log);
        isWaiting = true;
      }
    } catch (err) {
      // While it waits for a transaction, a failure of the RPC is no reason to stop.
      if (!isWaiting || err instanceof RelayDeploymentError) {
        throw err;
      }
      lastError = err;
    }
    await sleep(client.pollingInterval);
  } while (timer.ms() < timeoutMs);
  throw new RelayDeploymentError(
    'not_included',
    `The contracts are not deployed after ${Math.round(timeoutMs / 1000)}s: ` +
      (sent ? `the transaction ${sent} is not included` : `the answers of the RPC are from different blocks`) +
      `${lastError ? ` (last error: ${describeErrorWithoutUrls(lastError)})` : ''}. Run this again to continue. Do not ` +
      `prepare another deployment meanwhile.`,
  );
}

/**
 * Reads how a deployment is. Fails if other contracts have its addresses, or if the factory cannot deploy at them yet.
 * The number of deployments only goes up, so once others are final, no transaction for the manifest can work.
 */
async function readState(client: ViemClient, manifest: RelayManifest): Promise<DeploymentState> {
  const { factory, vault, deploymentIndex } = manifest;
  // In this order, so that a deployment that is included in between is found.
  const count = await getDeploymentCount(client, factory);
  if (await hasCode(client, vault)) {
    await assertAddressesNotTaken(client, manifest);
    return 'deployed';
  }
  if (count > deploymentIndex) {
    return 'unknown';
  }
  if (count < deploymentIndex) {
    throw new RelayDeploymentError(
      'not_next',
      `The manifest is for deployment ${deploymentIndex} of the factory ${factory}, but the next one is ${count}. ` +
        `Either the RPC is behind, or another deployment was in an L1 block that was replaced, and can be included ` +
        `again. Run this again in some minutes. Only prepare another manifest if nothing was sent for this one.`,
    );
  }
  return (await hasCode(client, factory)) ? 'open' : 'no_factory';
}

/** Fails if the vault at the address of a manifest is for something else. */
async function assertAddressesNotTaken(client: ViemClient, manifest: RelayManifest): Promise<void> {
  const mismatches = await findManifestMismatches(client, manifest);
  if (mismatches.length === 0) {
    return;
  }
  const final = await findFinalDeployment(client, manifest);
  if (!final) {
    throw addressesTakenError(manifest, mismatches, false);
  }
  // The first answer can be from a node that still has a vault that is no longer on the chain.
  const finalMismatches = await findManifestMismatches(client, manifest, final.finalizedBlock);
  if (finalMismatches.length > 0) {
    throw addressesTakenError(manifest, finalMismatches, true);
  }
}

function addressesTakenError({ vault }: RelayManifest, mismatches: string[], isFinal: boolean): RelayDeploymentError {
  return new RelayDeploymentError(
    'addresses_taken',
    `Somebody else deployed another vault at ${vault}: ${mismatches.join('; ')}. It is not yours, so do not use it. ` +
      (isFinal
        ? `The addresses of the manifest can never be used, not even by a transaction for it that is still pending, ` +
          `which would fail. Prepare another manifest, which has other addresses for the L1 contracts and the ledger.`
        : `That is not final yet, so run this again in some minutes, and do not prepare another deployment before.`),
  );
}

async function deployFactory(
  client: ExtendedViemWalletClient,
  { factory, factoryKind }: RelayManifest,
  options: { log?: Logger; timeoutMs: number },
): Promise<void> {
  await deployThroughProxy(
    client,
    {
      name: `${factoryKind} factory`,
      address: factory,
      salt: getRelayFactorySalt(factoryKind),
      initCode: RelayFactoryBytecode,
      deployedCode: RELEASE_CODE.factory,
    },
    options,
  );
}

async function sendDeployment(client: ExtendedViemWalletClient, manifest: RelayManifest, log?: Logger): Promise<Hex> {
  const { factory, factoryKind, rollup, rollupVersion, deploymentIndex } = manifest;
  await checkRollup(client, { rollup, rollupVersion });

  // The next nonce of the blocks, so that if the RPC lost an earlier transaction, only one of the two can be included.
  const nonce = await client.getTransactionCount({ address: client.account.address, blockTag: 'latest' });
  const request = { to: factory.toString(), data: encodeRelayDeployment(manifest), nonce };
  let signed: SignedTransaction;
  try {
    signed = await signTransaction(client, request);
  } catch (err) {
    // This fails with a better reason if somebody else took the addresses meanwhile.
    await readState(client, manifest);
    throw err;
  }
  const { serializedTransaction, logs, gas, maxFeePerGas } = signed;
  assertDeployedAddresses(manifest, logs);
  const hash = await sendTransaction(client, serializedTransaction);
  log?.info(`Sent deployment ${deploymentIndex} of the ${factoryKind} factory`, { hash, nonce, gas, maxFeePerGas });
  return hash;
}

/** Fails if the contracts would have other addresses than the ones of the manifest. */
function assertDeployedAddresses({ factory, vault, executors }: RelayManifest, logs: Log[]): void {
  const [event] = parseEventLogs({ abi: RelayFactoryAbi, eventName: 'RelayDeployed', logs });
  const actual = event && [event.address, event.args.vault, event.args.executor];
  const expected = [factory, vault, executors[0].address].map(String);
  if (!actual?.every((address, index) => isSameHex(address, expected[index]))) {
    throw new RelayDeploymentError(
      'simulation_failed',
      `The transaction would deploy ${actual?.join(', ') ?? 'nothing'} instead of ${expected.join(', ')}.`,
    );
  }
}

/** Fails if a transaction was included and did not deploy the contracts, which nobody else did either. */
async function assertNotFailed(client: ViemClient, manifest: RelayManifest, hash: Hex): Promise<void> {
  const receipt = await client.getTransactionReceipt({ hash }).catch(() => undefined);
  if (receipt?.status === 'reverted' && (await readState(client, manifest)) === 'open') {
    throw new RelayDeploymentError(
      'not_deployed',
      `The transaction ${hash} failed, and the addresses of the manifest are still free. Run this again to continue.`,
    );
  }
}
