import { createEthereumChain } from '@aztec-labs/ethereum/chain';
import { createExtendedL1Client, getPublicClient } from '@aztec-labs/ethereum/client';
import type { ExtendedViemWalletClient, ViemPublicClient } from '@aztec-labs/ethereum/types';
import { describeErrorWithoutUrls } from '@aztec-labs/ethereum/utils';
import { compact } from '@aztec-labs/foundation/collection';
import { jsonStringify } from '@aztec-labs/foundation/json-rpc';
import type { JsonRpcFetch } from '@aztec-labs/foundation/json-rpc/client';
import type { LogFn } from '@aztec-labs/foundation/log';
import { NoRetryError, makeBackoff, retry } from '@aztec-labs/foundation/retry';
import { sleep } from '@aztec-labs/foundation/sleep';
import { Timer } from '@aztec-labs/foundation/timer';
import { getVKTreeRoot } from '@aztec-labs/noir-protocol-circuits-types/vk-tree';
import { protocolContractsHash } from '@aztec-labs/protocol-contracts';
import { type RelayCheck, RelayDeploymentError, type RollupProtocol, hasPassed } from '@aztec-labs/relay-deployment';
import { parseLedgerArtifact, serializeLedgerArtifact } from '@aztec-labs/relay-deployment/ledger';
import { type RelayManifest, parseRelayManifest, serializeRelayManifest } from '@aztec-labs/relay-lib';
import { type AztecNode, createAztecNodeClient } from '@aztec-labs/stdlib/interfaces/client';
import type { Buffer } from 'buffer';
import { type FileHandle, open, readFile, realpath, rename, rm } from 'fs/promises';
import { type LocalAccount, mnemonicToAccount, privateKeyToAccount } from 'viem/accounts';

const POLLING_INTERVAL_MS = 1000;

/** For the whole answer of an L2 node. It can take some seconds to check the proof of a transaction. */
const NODE_TIMEOUT_MS = 60_000;

/** How long to wait for another command to change a manifest, which only takes it some milliseconds. */
const LOCK_TIMEOUT_MS = 5000;
const LOCK_POLLING_INTERVAL_MS = 20;

/** Where to get the key of an L1 account from. */
export type SignerOptions = {
  privateKey?: string;
  mnemonic?: string;
  mnemonicIndex: number;
};

/**
 * Runs a command so that its error is safe to print. The ones of viem and of the clients can have the URLs of the RPCs,
 * which often have a key, in their messages, causes and other properties.
 */
export async function withSafeErrors<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    throw new Error(describeErrorWithoutUrls(err));
  }
}

/** Returns a client that signs with a key that the command got. */
export function getSigningClient(rpcUrls: string[], chainId: number, options: SignerOptions): ExtendedViemWalletClient {
  const { chainInfo } = createEthereumChain(rpcUrls, chainId);
  return createExtendedL1Client(rpcUrls, getSigner(options), chainInfo, POLLING_INTERVAL_MS);
}

/** Returns a client that only reads. */
export async function getReadingClient(rpcUrls: string[], chainId?: number): Promise<ViemPublicClient> {
  const l1ChainId = chainId ?? (await getPublicClient({ l1RpcUrls: rpcUrls, l1ChainId: 1 }).getChainId());
  return getPublicClient({ l1RpcUrls: rpcUrls, l1ChainId, viemPollingIntervalMS: POLLING_INTERVAL_MS });
}

/** Returns a client of an L2 node. The default one logs its URL, which can have a key, whenever a request fails. */
export function createNodeClient(url: string, timeoutMs = NODE_TIMEOUT_MS): AztecNode {
  const fetchFromNode: JsonRpcFetch = (_url, body, extraHeaders) =>
    retry(
      () => post(url, body, timeoutMs, extraHeaders),
      'Request to the L2 node',
      makeBackoff([1, 2, 3]),
      undefined,
      true,
    );
  return createAztecNodeClient(url, { fetch: fetchFromNode });
}

async function post(url: string, body: unknown, timeoutMs: number, extraHeaders?: Record<string, string>) {
  let response: Response;
  let text: string;
  try {
    const headers = { 'content-type': 'application/json', ...extraHeaders };
    // Also for the text, which a node could send forever.
    const signal = AbortSignal.timeout(timeoutMs);
    response = await fetch(url, { method: 'POST', body: jsonStringify(body), headers, signal });
    text = await response.text();
  } catch {
    throw new Error('The L2 node does not answer. Check its URL.');
  }
  if (!response.ok) {
    const message = `The L2 node answered with status ${response.status}.`;
    throw response.status < 500 ? new NoRetryError(message) : new Error(message);
  }
  try {
    return { response: JSON.parse(text), headers: response.headers };
  } catch {
    throw new Error('The L2 node did not answer with JSON.');
  }
}

function getSigner({ privateKey, mnemonic, mnemonicIndex }: SignerOptions): LocalAccount {
  if (!!privateKey === !!mnemonic) {
    throw new Error('Pass either a private key or a mnemonic.');
  }
  // The errors of the libraries can have the key.
  try {
    return privateKey
      ? privateKeyToAccount(`0x${privateKey.trim().replace(/^0x/i, '')}`)
      : mnemonicToAccount(mnemonic!, { addressIndex: mnemonicIndex });
  } catch {
    throw new Error(`The ${privateKey ? 'private key' : 'mnemonic'} is not valid.`);
  }
}

/** Returns what a rollup has to have for the transactions of this release to work on it. */
export function getReleaseProtocol(): RollupProtocol {
  return { vkTreeRoot: getVKTreeRoot(), protocolContractsHash };
}

/** Returns the file with the compiled ledger of a manifest. */
export function getLedgerArtifactPath(manifestPath: string): string {
  return `${manifestPath}.ledger.json`;
}

/** Saves the compiled ledger next to its manifest, or checks the one that is there. */
export async function saveLedgerArtifact(manifestPath: string, manifest: RelayManifest): Promise<void> {
  const path = getLedgerArtifactPath(manifestPath);
  const existing = await readFile(path).catch(err => {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw err;
  });
  if (existing) {
    await parseLedgerArtifact(existing, manifest).catch(err => {
      const reason = err instanceof RelayDeploymentError ? err.message : 'It cannot be read.';
      throw new Error(`${path} does not have the compiled ledger of the manifest. ${reason} Move it, and try again.`);
    });
    return;
  }
  const artifact = serializeLedgerArtifact();
  await parseLedgerArtifact(artifact, manifest);
  // So that a command that is killed while it writes does not leave half of it.
  const temporaryPath = `${path}.${process.pid}.tmp`;
  await writeAndClose(await open(temporaryPath, 'w'), artifact);
  await rename(temporaryPath, path);
}

/** Creates the file of a manifest, and returns once it is on disk. Fails if there is one already. */
export async function createManifestFile(path: string, manifest: RelayManifest): Promise<void> {
  try {
    await writeAndClose(await open(path, 'wx'), serializeRelayManifest(manifest));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error(
        `${path} exists already. If it is the manifest of a deployment that is not finished, go on with it instead of ` +
          `preparing another one, which would have other addresses.`,
      );
    }
    throw err;
  }
}

/** Reads the file of a manifest, and checks that its values agree with each other. */
export async function readManifestFile(path: string): Promise<RelayManifest> {
  return parseRelayManifest(await readFile(path, 'utf8'));
}

/** What commands add to a manifest after it is prepared. */
type AddedFields = Pick<RelayManifest, 'transaction' | 'proofForwarder' | 'submissionGuard' | 'oxideAdapter'>;

/** Serializes the part of a manifest that no command changes, to tell whether two are of the same deployment. */
function serializePreparedFields(manifest: RelayManifest): string {
  const added: Record<keyof AddedFields, undefined> = {
    transaction: undefined,
    proofForwarder: undefined,
    submissionGuard: undefined,
    oxideAdapter: undefined,
  };
  return serializeRelayManifest({ ...manifest, ...added });
}

/**
 * Adds what was deployed to the file of a manifest, keeping what other commands add to it at the same time. Only one of
 * them changes it at once: it writes the new contents to a lock file, which then replaces the one of the manifest.
 * @param manifest - The one that the command read from the file before, to not change the one of another deployment.
 * @returns The manifest that the file has now.
 */
export async function updateManifestFile(
  path: string,
  manifest: RelayManifest,
  added: Partial<AddedFields>,
): Promise<RelayManifest> {
  // So that all the symbolic links to a file have the same lock.
  const target = await realpath(path);
  const lockPath = `${target}.lock`;
  const lock = await openLock(lockPath, path);
  try {
    const current = await readManifestFile(target);
    if (serializePreparedFields(current) !== serializePreparedFields(manifest)) {
      throw new Error(`${path} now has the manifest of another deployment, so it was not updated.`);
    }
    const updated = { ...current, ...compact(added) };
    await writeAndClose(lock, serializeRelayManifest(updated));
    await rename(lockPath, target);
    return updated;
  } catch (err) {
    // If this fails too, the first error is the one to report, and the next command names the file that is left.
    await lock.close().catch(() => {});
    await rm(lockPath, { force: true }).catch(() => {});
    throw err;
  }
}

/** Creates a lock file, once there is none. It never takes the one of another command, which could still be running. */
async function openLock(lockPath: string, manifestPath: string): Promise<FileHandle> {
  const timer = new Timer();
  while (true) {
    try {
      return await open(lockPath, 'wx');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw err;
      }
    }
    if (timer.ms() > LOCK_TIMEOUT_MS) {
      throw new Error(
        `Could not save what is deployed to ${manifestPath}, since another command is changing it, or was killed while ` +
          `it did: ${lockPath} exists. If no other command is running, delete that file, and run this again. It finds ` +
          `what is deployed already.`,
      );
    }
    await sleep(LOCK_POLLING_INTERVAL_MS);
  }
}

async function writeAndClose(file: FileHandle, contents: string | Buffer): Promise<void> {
  try {
    await file.writeFile(contents);
    await file.sync();
  } finally {
    await file.close();
  }
}

/** Prints the results of the checks, and fails if any of them did. */
export function reportChecks(checks: RelayCheck[], log: LogFn, json?: boolean): void {
  if (json) {
    log(JSON.stringify(checks, null, 2));
  } else {
    const labels = { passed: 'ok', failed: 'FAILED', manual: 'to do by hand' };
    for (const { name, status, detail } of checks) {
      log(`[${labels[status]}] ${name}: ${detail}`);
    }
  }
  if (!hasPassed(checks)) {
    const failed = checks.filter(({ status }) => status === 'failed').map(({ name }) => name);
    throw new Error(`The deployment is not right. Do not use it. Failed checks: ${failed.join(', ')}.`);
  }
}
