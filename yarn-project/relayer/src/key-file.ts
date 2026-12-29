import type { Logger } from '@aztec-labs/foundation/log';
import type { EthPrivateKey } from '@aztec-labs/node-keystore/types';
import { randomUUID } from 'crypto';
import { link, mkdir, open, readFile, rm } from 'fs/promises';
import { dirname } from 'path';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';

import { tryParsePrivateKey } from './config.js';
import { describeError } from './errors.js';

/**
 * Returns the key that signs the requests to a server, from a file that is created with a new one if it does not exist. If
 * the file cannot be used, it stays as it is, and the key is a temporary one.
 * @param server - What the logs call the server, such as `the private endpoint`.
 * @returns The key, and what is wrong with the file, if anything.
 */
export async function loadIdentityKey(
  keyFile: string,
  server: string,
  log: Logger,
): Promise<{ key: EthPrivateKey; problem?: string }> {
  try {
    const { key, isNew } = await loadOrCreateKey(keyFile);
    const identity = privateKeyToAddress(key);
    log.info(
      `Requests to ${server} are signed by ${identity}, ` +
        (isNew ? `a new identity. Back up its key, which is in ${keyFile}` : `whose key is in ${keyFile}`),
      { identity, keyFile, isNew },
    );
    return { key };
  } catch (err) {
    const key = createKey();
    const identity = privateKeyToAddress(key);
    const problem =
      `The identity for ${server} in ${keyFile} could not be read or saved, and is not used. Requests are signed by the ` +
      `temporary identity ${identity} until the node restarts. Reason: ${describeError(err)}`;
    log.error(problem, undefined, { identity, keyFile });
    return { key, problem };
  }
}

/** Returns the key in a file, or creates the file with a new one. Never replaces a file that exists. */
async function loadOrCreateKey(path: string): Promise<{ key: EthPrivateKey; isNew: boolean }> {
  const saved = await readKey(path);
  if (saved) {
    return { key: saved, isNew: false };
  }
  const created = createKey();
  if (await saveNewKey(path, created)) {
    return { key: created, isNew: true };
  }
  const other = await readKey(path);
  if (!other) {
    throw new Error('The file is a link to another one that does not exist');
  }
  return { key: other, isNew: false };
}

/** Returns undefined if the file does not exist. */
async function readKey(path: string): Promise<EthPrivateKey | undefined> {
  try {
    return parseKey(await readFile(path, 'utf-8'));
  } catch (err) {
    if (hasCode(err, 'ENOENT')) {
      return undefined;
    }
    throw err;
  }
}

function parseKey(content: string): EthPrivateKey {
  const key = tryParsePrivateKey(content);
  if (!key) {
    throw new Error('The file does not have a private key. Restore it, or move it away to get a new one');
  }
  return key;
}

/**
 * Creates the file with the whole key at once, also if the node is killed meanwhile.
 * @returns False if the file exists, since another process can create it first. It stays as it is.
 */
async function saveNewKey(path: string, key: EthPrivateKey): Promise<boolean> {
  await mkdir(dirname(path), { recursive: true });
  const temporaryPath = `${path}.${randomUUID()}.tmp`;
  try {
    const file = await open(temporaryPath, 'wx', 0o600);
    try {
      await file.writeFile(`${key}\n`);
      await file.sync();
    } finally {
      await file.close();
    }
    // Unlike a rename, it fails if the file exists.
    return await link(temporaryPath, path).then(
      () => true,
      err => {
        if (hasCode(err, 'EEXIST')) {
          return false;
        }
        throw err;
      },
    );
  } finally {
    await rm(temporaryPath, { force: true });
  }
}

function hasCode(err: unknown, code: string): boolean {
  return (err as NodeJS.ErrnoException).code === code;
}

function createKey(): EthPrivateKey {
  return parseKey(generatePrivateKey());
}
