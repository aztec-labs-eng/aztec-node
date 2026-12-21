import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { LogFn } from '@aztec-labs/foundation/log';
import { loadKeystoreFile } from '@aztec-labs/node-keystore/loader';
import type { AttesterAccounts, KeyStore, ValidatorKeyStore } from '@aztec-labs/node-keystore/types';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { dirname, isAbsolute, join } from 'path';
import { generateMnemonic } from 'viem/accounts';

import { resolveBlsKeyDerivationPolicy } from './bls_key_derivation.js';
import type { NewValidatorKeystoreOptions } from './new.js';
import {
  buildValidatorEntries,
  getBlsDerivationPaths,
  getBlsKeyCandidates,
  logValidatorSummaries,
  maybePrintJson,
  writeBlsBn254ToFile,
  writeEthJsonV3ToFile,
  writeKeystoreFile,
} from './shared.js';
import { validateBlsPathOptions, validatePublisherOptions, validateRemoteSignerOptions } from './utils.js';

export type AddValidatorKeysOptions = NewValidatorKeystoreOptions;

/** Returns the URL of the remote signer that holds the ETH key of a single attester, if it has one. */
function getRemoteSignerUrl(attester: AttesterAccounts | undefined): string | undefined {
  if (typeof attester !== 'object') {
    return undefined;
  }
  const account = 'eth' in attester ? attester.eth : attester;
  return typeof account === 'object' && 'remoteSignerUrl' in account ? account.remoteSignerUrl : undefined;
}

export async function addValidatorKeys(existing: string, options: AddValidatorKeysOptions, log: LogFn) {
  // validate bls-path inputs before proceeding with key generation
  validateBlsPathOptions(options);
  // validate publisher options
  validatePublisherOptions(options);
  // validate remote signer options
  validateRemoteSignerOptions(options);
  const blsKeyDerivation = resolveBlsKeyDerivationPolicy(options);

  const {
    dataDir,
    file,
    count,
    publisherCount = 0,
    publishers,
    mnemonic,
    accountIndex = 0,
    addressIndex,
    ikm,
    blsPath,
    json,
    feeRecipient: feeRecipientOpt,
    coinbase: coinbaseOpt,
    remoteSigner: remoteSignerOpt,
    password,
    encryptedKeystoreDir,
  } = options;

  const validatorCount = typeof count === 'number' && Number.isFinite(count) && count > 0 ? Math.floor(count) : 1;
  const baseAddressIndex = addressIndex ?? 0;

  const existingKeystore: KeyStore = loadKeystoreFile(existing);

  if (!existingKeystore.validators || !Array.isArray(existingKeystore.validators)) {
    throw new Error('Invalid keystore: missing validators array');
  }

  const first: Partial<ValidatorKeyStore> = existingKeystore.validators[0] ?? {};
  const feeRecipient = feeRecipientOpt ?? first.feeRecipient;
  if (!feeRecipient) {
    throw new Error('feeRecipient is required (either present in existing file or via --fee-recipient)');
  }
  const coinbase = (coinbaseOpt as EthAddress | undefined) ?? (first.coinbase as EthAddress | undefined);
  const remoteSigner = remoteSignerOpt ?? getRemoteSignerUrl(first.attester);

  // Ensure we always have a mnemonic for key derivation if none was provided
  const mnemonicToUse = mnemonic ?? generateMnemonic(wordlist);

  // If user explicitly provided --address-index, use it as-is. Otherwise, append after existing validators.
  const effectiveBaseAddressIndex =
    addressIndex === undefined ? baseAddressIndex + existingKeystore.validators.length : baseAddressIndex;

  const { validators, summaries } = await buildValidatorEntries({
    validatorCount,
    publisherCount,
    publishers,
    accountIndex,
    baseAddressIndex: effectiveBaseAddressIndex,
    mnemonic: mnemonicToUse,
    ikm,
    blsPath,
    feeRecipient,
    coinbase,
    remoteSigner,
    blsKeyDerivation,
    // `add` never prints the mnemonic it generates.
    generatedMnemonic: mnemonic ? undefined : 'hidden',
  });

  const keystore = { ...existingKeystore, validators: [...existingKeystore.validators, ...validators] };

  // If password provided, write ETH JSON V3 and BLS BN254 keystores and replace plaintext
  if (password !== undefined) {
    let targetDir: string;
    if (encryptedKeystoreDir && encryptedKeystoreDir.length > 0) {
      targetDir = encryptedKeystoreDir;
    } else if (dataDir && dataDir.length > 0) {
      targetDir = dataDir;
    } else {
      targetDir = dirname(existing);
    }
    await writeEthJsonV3ToFile(keystore.validators, { outDir: targetDir, password });
    await writeBlsBn254ToFile(keystore.validators, {
      outDir: targetDir,
      password,
      derivationPaths: getBlsDerivationPaths(summaries),
    });
  }

  let outputPath = existing;
  if (file && file.length > 0) {
    if (isAbsolute(file)) {
      outputPath = file;
    } else if (dataDir && dataDir.length > 0) {
      outputPath = join(dataDir, file);
    } else {
      outputPath = join(dirname(existing), file);
    }
  }

  await writeKeystoreFile(outputPath, keystore);

  if (!json) {
    log(`Updated keystore ${outputPath} with ${validators.length} new validator(s)`);
    logValidatorSummaries(log, summaries);
  }
  const blsKeyCandidates = getBlsKeyCandidates(summaries);
  const outputData = blsKeyCandidates.length > 0 ? { ...keystore, blsKeyCandidates } : keystore;
  maybePrintJson(log, !!json, outputData);
}
