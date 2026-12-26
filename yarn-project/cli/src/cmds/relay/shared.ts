import { createEthereumChain } from '@aztec-labs/ethereum/chain';
import { createExtendedL1Client, getPublicClient } from '@aztec-labs/ethereum/client';
import type { ExtendedViemWalletClient, ViemPublicClient } from '@aztec-labs/ethereum/types';
import { describeErrorWithoutUrls } from '@aztec-labs/ethereum/utils';
import type { LogFn } from '@aztec-labs/foundation/log';
import { type RelayCheck, hasPassed } from '@aztec-labs/relay-deployment';
import { type RelayManifest, parseRelayManifest, serializeRelayManifest } from '@aztec-labs/relay-lib';
import { open, readFile } from 'fs/promises';
import { type LocalAccount, mnemonicToAccount, privateKeyToAccount } from 'viem/accounts';

import { atomicUpdateFile } from '../../utils/commands.js';

const POLLING_INTERVAL_MS = 1000;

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

/** Creates the file of a manifest, and returns once it is on disk. Fails if there is one already. */
export async function createManifestFile(path: string, manifest: RelayManifest): Promise<void> {
  let file;
  try {
    file = await open(path, 'wx');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error(
        `${path} exists already. If it is the manifest of a deployment that is not finished, go on with it instead of ` +
          `preparing another one, which would have other addresses.`,
      );
    }
    throw err;
  }
  try {
    await file.writeFile(serializeRelayManifest(manifest));
    await file.sync();
  } finally {
    await file.close();
  }
}

/** Reads the file of a manifest, and checks that its values agree with each other. */
export async function readManifestFile(path: string): Promise<RelayManifest> {
  return parseRelayManifest(await readFile(path, 'utf8'));
}

/** Replaces the file of a manifest, if it changed. */
export async function updateManifestFile(path: string, previous: RelayManifest, manifest: RelayManifest) {
  const contents = serializeRelayManifest(manifest);
  if (contents !== serializeRelayManifest(previous)) {
    await atomicUpdateFile(path, contents);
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
