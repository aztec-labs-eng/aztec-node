/**
 * Keystore File Loader
 *
 * Handles loading and parsing keystore configuration files.
 */
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { Hex } from '@aztec-labs/foundation/string';
import { readFileSync, readdirSync, statSync } from 'fs';
import { extname, join } from 'path';
import { isDeepStrictEqual } from 'util';
import { privateKeyToAddress } from 'viem/accounts';
import { ZodError } from 'zod';

import { keystoreSchema } from './schemas.js';
import type { KeyStore } from './types.js';

/** Where each keystore comes from, to name the files in errors about more than one. */
const filePaths = new WeakMap<KeyStore, string>();

/**
 * Error thrown when keystore loading fails
 */
export class KeyStoreLoadError extends Error {
  constructor(
    message: string,
    public filePath: string,
    public override cause?: Error,
  ) {
    super(`Failed to load keystore from ${filePath}: ${message}`);
    this.name = 'KeyStoreLoadError';
  }
}

/**
 * Loads and validates a single keystore JSON file.
 *
 * @param filePath Absolute or relative path to a keystore JSON file.
 * @returns Parsed keystore object adhering to the schema.
 * @throws KeyStoreLoadError When JSON is invalid, schema validation fails, or other IO/parse errors occur.
 */
export function loadKeystoreFile(filePath: string): KeyStore {
  try {
    const content = readFileSync(filePath, 'utf-8');

    // Parse JSON and validate with Zod schema (following Aztec patterns)
    const keystore: KeyStore = keystoreSchema.parse(JSON.parse(content));
    filePaths.set(keystore, filePath);
    return keystore;
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new KeyStoreLoadError('Invalid JSON format', filePath, error);
    }
    if (error instanceof ZodError) {
      const message =
        error.issues.map(issue => `${issue.message} (${issue.path.join('.')})`).join('. ') || 'Schema validation error';
      throw new KeyStoreLoadError(`Schema validation failed: ${message}`, filePath, error);
    }
    throw new KeyStoreLoadError(`Unexpected error: ${String(error)}`, filePath, error as Error);
  }
}

/**
 * Loads keystore files from a directory (only .json files).
 *
 * @param dirPath Absolute or relative path to a directory containing keystore files.
 * @returns Array of parsed keystores loaded from all .json files in the directory.
 * @throws KeyStoreLoadError When the directory can't be read or contains no valid keystore files.
 */
export function loadKeystoreDirectory(dirPath: string): KeyStore[] {
  try {
    const files = readdirSync(dirPath);
    const keystores: KeyStore[] = [];

    for (const file of files) {
      // Only process .json files
      if (extname(file).toLowerCase() !== '.json') {
        continue;
      }

      const filePath = join(dirPath, file);
      try {
        const keystore = loadKeystoreFile(filePath);
        keystores.push(keystore);
      } catch (error) {
        // Re-throw with directory context
        if (error instanceof KeyStoreLoadError) {
          throw error;
        }
        throw new KeyStoreLoadError(`Failed to load file ${file}`, filePath, error as Error);
      }
    }

    if (keystores.length === 0) {
      throw new KeyStoreLoadError('No valid keystore files found', dirPath);
    }

    return keystores;
  } catch (error) {
    if (error instanceof KeyStoreLoadError) {
      throw error;
    }
    throw new KeyStoreLoadError(`Failed to read directory`, dirPath, error as Error);
  }
}

/**
 * Loads keystore(s) from a path (file or directory).
 *
 * If a file is provided, loads a single keystore. If a directory is provided,
 * loads all keystore files within that directory.
 *
 * @param path File or directory path.
 * @returns Array of parsed keystores.
 * @throws KeyStoreLoadError When the path is invalid or cannot be accessed.
 */
export function loadKeystores(path: string): KeyStore[] {
  try {
    const stats = statSync(path);

    if (stats.isFile()) {
      return [loadKeystoreFile(path)];
    } else if (stats.isDirectory()) {
      return loadKeystoreDirectory(path);
    } else {
      throw new KeyStoreLoadError('Path is neither a file nor directory', path);
    }
  } catch (error) {
    if (error instanceof KeyStoreLoadError) {
      throw error;
    }

    const err = error as NodeJS.ErrnoException;
    if (err?.code === 'ENOENT') {
      throw new KeyStoreLoadError('File or directory not found', path, error as Error);
    }

    throw new KeyStoreLoadError(`Failed to access path: ${err?.code ?? 'UNKNOWN'}`, path, error as Error);
  }
}

/**
 * Loads keystore(s) from multiple paths (comma-separated string or array).
 *
 * @param paths Comma-separated string or array of file/directory paths.
 * @returns Flattened array of all parsed keystores from all paths.
 * @throws KeyStoreLoadError When any path fails to load; includes context for which path list was used.
 */
export function loadMultipleKeystores(paths: string | string[]): KeyStore[] {
  const pathArray = typeof paths === 'string' ? paths.split(',').map(p => p.trim()) : paths;
  const allKeystores: KeyStore[] = [];

  for (const path of pathArray) {
    if (!path) {
      continue;
    } // Skip empty paths

    try {
      const keystores = loadKeystores(path);
      allKeystores.push(...keystores);
    } catch (error) {
      // Add context about which path failed
      if (error instanceof KeyStoreLoadError) {
        throw new KeyStoreLoadError(
          `${error.message} (from path list: ${pathArray.join(', ')})`,
          error.filePath,
          error.cause,
        );
      }
      throw error;
    }
  }

  if (allKeystores.length === 0) {
    throw new KeyStoreLoadError('No keystore files found in any of the provided paths', pathArray.join(', '));
  }

  return allKeystores;
}

// Keep the source files intact. A flattened keystore cannot express independent defaults.
export type MergedKeyStore = { readonly keystores: readonly KeyStore[] };

/** Validate cross-file constraints without changing any file's default accounts. */
export function mergeKeystores(keystores: readonly KeyStore[]): MergedKeyStore {
  if (keystores.length === 0) {
    throw new Error('Cannot merge empty keystore list');
  }

  const attesterAddresses = new Set<string>();
  const schemaVersion: 1 | 2 = keystores.some(ks => ks.schemaVersion === 2) ? 2 : 1;

  let hasProver = false;
  for (let i = 0; i < keystores.length; i++) {
    const keystore = keystores[i];

    if (keystore.validators && keystore.validators.length > 0) {
      if (keystore.schemaVersion !== schemaVersion) {
        throw new KeyStoreLoadError(
          `Cannot merge keystores with different schema versions: ${keystore.schemaVersion} and ${schemaVersion}`,
          `keystores[${i}].schemaVersion`,
        );
      }

      for (let j = 0; j < keystore.validators.length; j++) {
        const validator = keystore.validators[j];

        const effectiveFeeRecipient =
          validator.feeRecipient ?? (keystore.schemaVersion === 2 ? keystore.feeRecipient : undefined);
        if (!effectiveFeeRecipient) {
          throw new KeyStoreLoadError(
            `Each validator must have a feeRecipient, or a top-level feeRecipient must be set in its own v2 keystore`,
            `keystores[${i}].validators[${j}].feeRecipient`,
          );
        }

        const attesterKeys = extractAttesterAddresses(validator.attester);
        for (const rawKey of attesterKeys) {
          const key = rawKey.toLowerCase();
          if (attesterAddresses.has(key)) {
            throw new KeyStoreLoadError(
              `Duplicate attester address ${key} found across keystore files`,
              `keystores[${i}].validators`,
            );
          }
          attesterAddresses.add(key);
        }
      }
    }

    if (keystore.prover) {
      if (hasProver) {
        throw new KeyStoreLoadError(
          'Multiple prover configurations found across keystore files. Only one prover configuration is allowed.',
          `keystores[${i}].prover`,
        );
      }
      hasProver = true;
    }
  }

  return { keystores: [...keystores] };
}

/**
 * Extracts attester addresses/keys for coarse duplicate checking during merge.
 *
 * This avoids expensive resolution/decryption and is intended as a best-effort
 * guard only. Full duplicate detection is done in the validator client after
 * accounts are fully resolved.
 *
 * @param attester The attester configuration in any supported shape.
 * @returns Array of string keys used to detect duplicates.
 */
function extractAttesterAddresses(attester: unknown): string[] {
  // String forms (private key or other) - return as-is for coarse uniqueness
  if (typeof attester === 'string') {
    if (attester.length === 66) {
      return [privateKeyToAddress(attester as Hex<32>)];
    } else {
      return [attester];
    }
  }

  // Arrays of attester items
  if (Array.isArray(attester)) {
    const keys: string[] = [];
    for (const item of attester) {
      keys.push(...extractAttesterAddresses(item));
    }
    return keys;
  }

  if (attester && typeof attester === 'object') {
    if (attester instanceof EthAddress) {
      return [attester.toString()];
    }

    const obj = attester as Record<string, unknown>;

    // New shape: { eth: EthAccount, bls?: BLSAccount }
    if ('eth' in obj) {
      return extractAttesterAddresses(obj.eth);
    }

    // Remote signer account object shape: { address, remoteSignerUrl?, ... }
    if ('address' in obj) {
      return [String(obj.address)];
    }
  }

  // mnemonic, encrypted file just disable early duplicates checking
  return [];
}

/** Gives an account that is only an address the remote signer of its own file, since that of another one can replace it. */
function withRemoteSigner(account: EthAccount, remoteSigner: EthRemoteSignerConfig | undefined): EthAccount {
  if (!(account instanceof EthAddress) || !remoteSigner) {
    return account;
  }
  return { address: account, ...(typeof remoteSigner === 'string' ? { remoteSignerUrl: remoteSigner } : remoteSigner) };
}
