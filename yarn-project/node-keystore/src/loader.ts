/**
 * Keystore File Loader
 *
 * Handles loading and parsing keystore configuration files.
 */
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { createLogger } from '@aztec-labs/foundation/log';
import type { Hex } from '@aztec-labs/foundation/string';
import { readFileSync, readdirSync, statSync } from 'fs';
import { extname, join } from 'path';
import { privateKeyToAddress } from 'viem/accounts';
import { ZodError } from 'zod';

import { keystoreSchema } from './schemas.js';
import type { EthAccount, EthAccounts, KeyStore, MnemonicConfig, SlasherAccounts, ValidatorKeyStore } from './types.js';

const logger = createLogger('node-keystore:loader');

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
    return keystoreSchema.parse(JSON.parse(content));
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

/** Keep the original file's defaults alongside each block when a shared default could cause cross-funding. */
type FileDefaults = Pick<KeyStore, 'fundingAccount' | 'remoteSigner'>;

/** A validator block with defaults from its source file. */
export type MergedValidator = ValidatorKeyStore & { fileDefaults?: FileDefaults };

/** Keystore after resolving defaults specific to the files that supplied its validators and prover. */
export type MergedKeyStore = Omit<KeyStore, 'validators'> & {
  validators?: MergedValidator[];
  proverDefaults?: FileDefaults;
};

/**
 * Merges multiple keystores into a single configuration.
 *
 * - Concatenates validator arrays and enforces unique attester addresses by simple structural keys
 * - Accumulates all slasher accounts across inputs
 * - Keeps publisher and signer defaults file-local when funding is configured, except for the shared slasher
 * - Requires at most one prover configuration across inputs
 *
 * Note: Full duplicate detection (e.g., after resolving JSON V3 or mnemonics) is
 * performed downstream by the validator client.
 *
 * @param keystores Array of keystores to merge.
 * @returns A merged keystore object.
 * @throws Error When keystore list is empty.
 * @throws KeyStoreLoadError When duplicate attester keys are found or multiple prover configs exist.
 */
export function mergeKeystores(keystores: KeyStore[]): MergedKeyStore {
  if (keystores.length === 0) {
    throw new Error('Cannot merge empty keystore list');
  }

  if (keystores.length === 1) {
    return keystores[0];
  }

  // Track attester addresses to prevent duplicates
  const attesterAddresses = new Set<string>();

  // Determine schema version: use v2 if any input is v2
  const schemaVersion = keystores.some(ks => ks.schemaVersion === 2) ? 2 : 1;

  const hasFunding = keystores.some(ks => ks.fundingAccount || ks.validators?.some(v => v.fundingAccount));
  const hasSlasher = keystores.some(ks => ks.slasher);
  const merged: MergedKeyStore = {
    schemaVersion,
    validators: [],
    slasher: undefined,
    remoteSigner: undefined,
    prover: undefined,
    publisher: undefined,
    coinbase: undefined,
    feeRecipient: undefined,
  };

  for (let i = 0; i < keystores.length; i++) {
    const keystore = keystores[i];

    const fileDefaults = { fundingAccount: keystore.fundingAccount, remoteSigner: keystore.remoteSigner };

    // Merge validators
    if (keystore.validators) {
      for (const validator of keystore.validators) {
        // Check for duplicate attester addresses
        const attesterKeys = extractAttesterAddresses(validator.attester);
        for (let key of attesterKeys) {
          key = key.toLowerCase();
          if (attesterAddresses.has(key)) {
            throw new KeyStoreLoadError(
              `Duplicate attester address ${key} found across keystore files`,
              `keystores[${i}].validators`,
            );
          }
          attesterAddresses.add(key);
        }

        if (keystore.schemaVersion !== schemaVersion) {
          throw new KeyStoreLoadError(
            `Cannot merge keystores with different schema versions: ${keystore.schemaVersion} and ${schemaVersion}`,
            `keystores[${i}].schemaVersion`,
          );
        }
        merged.validators!.push(
          hasFunding ? { ...validator, publisher: validator.publisher ?? keystore.publisher, fileDefaults } : validator,
        );
      }
    }

    // Merge slasher (accumulate all)
    if (keystore.slasher) {
      if (!merged.slasher) {
        merged.slasher = keystore.slasher;
      } else {
        const toArray = (accounts: SlasherAccounts) => (Array.isArray(accounts) ? accounts : [accounts]);
        merged.slasher = [...toArray(merged.slasher), ...toArray(keystore.slasher)];
      }
    }

    // Merge remote signer (last one wins, but warn about conflicts)
    if (keystore.remoteSigner) {
      if (merged.remoteSigner && (!hasFunding || hasSlasher)) {
        logger.warn(
          hasFunding
            ? 'Multiple default remote signer configurations found, using the last one for the slasher'
            : 'Multiple default remote signer configurations found, using the last one',
        );
      }
      merged.remoteSigner = keystore.remoteSigner;
    }

    // Merge prover (error if multiple)
    if (keystore.prover) {
      if (merged.prover) {
        throw new KeyStoreLoadError(
          'Multiple prover configurations found across keystore files. Only one prover configuration is allowed.',
          `keystores[${i}].prover`,
        );
      }
      merged.prover = keystore.prover;
      if (hasFunding) {
        merged.proverDefaults = fileDefaults;
      }
    }

    // Preserve the shared publisher pool for existing keystores without funding.
    if (!hasFunding && keystore.publisher) {
      if (!merged.publisher) {
        merged.publisher = keystore.publisher;
      } else {
        const isMnemonic = (accounts: EthAccounts): accounts is MnemonicConfig =>
          typeof accounts === 'object' && accounts !== null && 'mnemonic' in accounts;

        // If either is a mnemonic, warn and use last one (can't merge mnemonics)
        if (isMnemonic(merged.publisher) || isMnemonic(keystore.publisher)) {
          logger.warn(
            'Multiple default publisher configurations found with mnemonic, using the last one (cannot merge mnemonics)',
          );
          merged.publisher = keystore.publisher;
        } else {
          // Both are non-mnemonic, accumulate them
          const toArray = (accounts: EthAccount | EthAccount[]) => (Array.isArray(accounts) ? accounts : [accounts]);
          merged.publisher = [...toArray(merged.publisher), ...toArray(keystore.publisher)];
        }
      }
    }

    // Merge top-level coinbase (last one wins, but warn about conflicts)
    if (keystore.coinbase) {
      if (merged.coinbase) {
        logger.warn('Multiple default coinbase addresses found, using the last one');
      }
      merged.coinbase = keystore.coinbase;
    }

    // Merge top-level feeRecipient (last one wins, but warn about conflicts)
    if (keystore.feeRecipient) {
      if (merged.feeRecipient) {
        logger.warn('Multiple default feeRecipient addresses found, using the last one');
      }
      merged.feeRecipient = keystore.feeRecipient;
    }
  }

  // Clean up empty arrays
  if (merged.validators!.length === 0) {
    delete merged.validators;
  }

  return merged;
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
