import { prettyPrintJSON } from '@aztec-labs/cli/utils';
import { createEthereumChain } from '@aztec-labs/ethereum/chain';
import { GSEContract } from '@aztec-labs/ethereum/contracts';
import { Buffer32 } from '@aztec-labs/foundation/buffer';
import { times } from '@aztec-labs/foundation/collection';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { LogFn } from '@aztec-labs/foundation/log';
import { LocalSigner } from '@aztec-labs/node-keystore';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { Buffer } from 'buffer';
import { readFile, writeFile } from 'fs/promises';
import { basename, dirname, join } from 'path';
import { createPublicClient, fallback, http } from 'viem';
import { generateMnemonic, mnemonicToAccount, privateKeyToAccount } from 'viem/accounts';

import { type BlsKeyDerivationOptions, resolveBlsKeyDerivationPolicy } from './bls_key_derivation.js';
import { addRouterRegistrations } from './coinbase_router.js';
import {
  buildValidatorEntries,
  encryptFundingAccountToFile,
  getBlsDerivationPaths,
  getBlsKeyCandidates,
  logValidatorSummaries,
  maybePrintJson,
  resolveFundingAccount,
  resolveKeystoreOutputPath,
  writeBlsBn254ToFile,
  writeEthJsonV3ToFile,
  writeKeystoreFile,
} from './shared.js';
import { type StakerOutput, assertWithinProofOfPossessionGasLimit, processAttesterAccounts } from './staker.js';
import {
  validateBlsPathOptions,
  validateCoinbaseRouterOptions,
  validateFundingAccountOptions,
  validatePublisherOptions,
  validateRemoteSignerOptions,
  validateStakerOutputOptions,
} from './utils.js';

export type NewValidatorKeystoreOptions = {
  dataDir?: string;
  file?: string;
  count?: number;
  publisherCount?: number;
  publishers?: string[];
  mnemonic?: string;
  passphrase?: string;
  accountIndex?: number;
  addressIndex?: number;
  separatePublisher?: boolean;
  ikm?: string;
  blsPath?: string;
  password?: string;
  passwordFile?: string;
  ethPassword?: string;
  ethPasswordFile?: string;
  blsPassword?: string;
  blsPasswordFile?: string;
  encryptedKeystoreDir?: string;
  json?: boolean;
  feeRecipient: AztecAddress;
  coinbase?: EthAddress;
  fundingAccount?: string;
  remoteSigner?: string;
  stakerOutput?: boolean;
  gseAddress?: EthAddress;
  l1RpcUrls?: string[];
  l1ChainId?: number;
  coinbaseRouter?: EthAddress;
  providerId?: number;
} & BlsKeyDerivationOptions;

type PasswordSourceOptions = Pick<
  NewValidatorKeystoreOptions,
  'password' | 'passwordFile' | 'ethPassword' | 'ethPasswordFile' | 'blsPassword' | 'blsPasswordFile'
>;

type PasswordSource = {
  password?: string;
  passwordFile?: string;
  passwordOption: string;
  passwordFileOption: string;
};

function validatePassword(password: string, source: string): string {
  if (password.length === 0) {
    throw new Error(`${source} cannot be empty`);
  }
  return password;
}

function stripOneTrailingNewline(password: string): string {
  if (password.endsWith('\n')) {
    password = password.slice(0, -1);
  }
  if (password.endsWith('\r')) {
    password = password.slice(0, -1);
  }
  return password;
}

async function resolvePasswordSource(source: PasswordSource): Promise<string | undefined> {
  if (source.password !== undefined && source.passwordFile !== undefined) {
    throw new Error(`${source.passwordOption} and ${source.passwordFileOption} cannot be used together`);
  }
  if (source.password !== undefined) {
    return validatePassword(source.password, source.passwordOption);
  }
  if (source.passwordFile !== undefined) {
    if (source.passwordFile.length === 0) {
      throw new Error(`${source.passwordFileOption} cannot be empty`);
    }
    const password = stripOneTrailingNewline(await readFile(source.passwordFile, 'utf-8'));
    return validatePassword(password, source.passwordFileOption);
  }

  return undefined;
}

async function resolvePasswords(options: PasswordSourceOptions) {
  const sharedPassword = await resolvePasswordSource({
    password: options.password,
    passwordFile: options.passwordFile,
    passwordOption: '--password',
    passwordFileOption: '--password-file',
  });
  const ethPassword =
    (await resolvePasswordSource({
      password: options.ethPassword,
      passwordFile: options.ethPasswordFile,
      passwordOption: '--eth-password',
      passwordFileOption: '--eth-password-file',
    })) ?? sharedPassword;
  const blsPassword =
    (await resolvePasswordSource({
      password: options.blsPassword,
      passwordFile: options.blsPasswordFile,
      passwordOption: '--bls-password',
      passwordFileOption: '--bls-password-file',
    })) ?? sharedPassword;

  if (ethPassword === undefined && blsPassword === undefined) {
    return {};
  }
  if (ethPassword === undefined || blsPassword === undefined) {
    throw new Error(
      'Both ETH and BLS passwords are required when writing encrypted keystores. Provide --password to use one password for both, or provide both --eth-password and --bls-password.',
    );
  }
  return { ethPassword, blsPassword };
}

export async function newValidatorKeystore(options: NewValidatorKeystoreOptions, log: LogFn) {
  // validate bls-path inputs before proceeding with key generation
  validateBlsPathOptions(options);
  // validate staker output options before proceeding with key generation
  validateStakerOutputOptions(options);
  validateCoinbaseRouterOptions(options);
  // validate publisher options
  validatePublisherOptions(options);
  // validate remote signer options
  validateRemoteSignerOptions(options);
  // validate funding account option
  validateFundingAccountOptions(options);
  const blsKeyDerivation = resolveBlsKeyDerivationPolicy(options);

  const {
    dataDir,
    file,
    count,
    publisherCount = 0,
    publishers,
    json,
    coinbase,
    fundingAccount,
    accountIndex = 0,
    addressIndex = 0,
    feeRecipient,
    remoteSigner,
    blsPath,
    ikm,
    mnemonic: _mnemonic,
    password: passwordOption,
    passwordFile,
    ethPassword: ethPasswordOption,
    ethPasswordFile,
    blsPassword: blsPasswordOption,
    blsPasswordFile,
    encryptedKeystoreDir,
    stakerOutput,
    gseAddress,
    l1RpcUrls,
    l1ChainId,
    coinbaseRouter,
    providerId,
  } = options;

  const { ethPassword, blsPassword } = await resolvePasswords({
    password: passwordOption,
    passwordFile,
    ethPassword: ethPasswordOption,
    ethPasswordFile,
    blsPassword: blsPasswordOption,
    blsPasswordFile,
  });
  const shouldEncryptKeystores = ethPassword !== undefined && blsPassword !== undefined;
  const mnemonic = _mnemonic ?? generateMnemonic(wordlist);
  const showGeneratedMnemonic = !_mnemonic && !json && !shouldEncryptKeystores;

  if (showGeneratedMnemonic) {
    log('No mnemonic provided, generating new one...');
    log(`Using new mnemonic:`);
    log('');
    log(mnemonic);
    log('');
  }

  const validatorCount = typeof count === 'number' && Number.isFinite(count) && count > 0 ? Math.floor(count) : 1;
  const { outputPath } = await resolveKeystoreOutputPath(dataDir, file);
  const keystoreOutDir = dirname(outputPath);

  const { validators, summaries } = await buildValidatorEntries({
    validatorCount,
    publisherCount,
    publishers,
    accountIndex,
    baseAddressIndex: addressIndex,
    mnemonic,
    ikm,
    blsPath,
    feeRecipient,
    coinbase,
    remoteSigner,
    blsKeyDerivation,
    generatedMnemonic: _mnemonic ? undefined : showGeneratedMnemonic ? 'shown' : 'hidden',
  });

  // Generate staker outputs if requested, from the plaintext keys and before writing anything, so that keys the GSE
  // would reject leave no files behind.
  const allStakerOutputs: StakerOutput[] = [];
  if (stakerOutput && gseAddress && l1RpcUrls && l1ChainId !== undefined) {
    const chain = createEthereumChain(l1RpcUrls, l1ChainId);
    const publicClient = createPublicClient({
      chain: chain.chainInfo,
      transport: fallback(l1RpcUrls.map(url => http(url, { batch: false }))),
    });
    const gse = new GSEContract(publicClient, gseAddress);

    // Process each validator
    for (let i = 0; i < validators.length; i++) {
      const validator = validators[i];
      const outputs = await processAttesterAccounts(validator.attester, gse);

      // Collect all staker outputs
      for (let j = 0; j < outputs.length; j++) {
        allStakerOutputs.push(outputs[j]);
      }
    }

    await assertWithinProofOfPossessionGasLimit(gse, allStakerOutputs);

    if (coinbaseRouter) {
      // Attester keys always come from the mnemonic, so sign with them here even when the keystore points at a remote
      // signer that may not hold the new keys yet.
      const signers = times(
        validatorCount,
        i =>
          new LocalSigner(
            Buffer32.fromBuffer(
              Buffer.from(
                mnemonicToAccount(mnemonic, { accountIndex, addressIndex: addressIndex + i }).getHdKey().privateKey!,
              ),
            ),
          ),
      );
      await addRouterRegistrations(allStakerOutputs, signers, publicClient, {
        router: coinbaseRouter,
        providerId,
      });
      // Propose with the router coinbase from the start, so rewards go through the router with no later edit.
      for (const [i, validator] of validators.entries()) {
        const output = allStakerOutputs.find(o => signers[i].address.equals(EthAddress.fromString(o.attester)));
        if (output?.coinbaseRouter) {
          validator.coinbase = EthAddress.fromString(output.coinbaseRouter.coinbase);
        }
      }
    }
  }

  let resolvedFundingAccount = fundingAccount ? resolveFundingAccount(fundingAccount, remoteSigner) : undefined;

  // If password provided, write ETH JSON V3 and BLS BN254 keystores and replace plaintext
  if (shouldEncryptKeystores) {
    const encryptedKeystoreOutDir =
      encryptedKeystoreDir && encryptedKeystoreDir.length > 0 ? encryptedKeystoreDir : keystoreOutDir;
    await writeEthJsonV3ToFile(validators, { outDir: encryptedKeystoreOutDir, password: ethPassword });
    await writeBlsBn254ToFile(validators, {
      outDir: encryptedKeystoreOutDir,
      password: blsPassword,
      derivationPaths: getBlsDerivationPaths(summaries),
    });
    if (resolvedFundingAccount) {
      resolvedFundingAccount = await encryptFundingAccountToFile(resolvedFundingAccount, {
        outDir: encryptedKeystoreOutDir,
        password: ethPassword,
      });
    }
  }

  const keystore = {
    schemaVersion: 1,
    validators,
    ...(resolvedFundingAccount ? { fundingAccount: resolvedFundingAccount } : {}),
  };

  await writeKeystoreFile(outputPath, keystore);

  // Write a single JSON file with all staker outputs
  if (allStakerOutputs.length > 0) {
    // Extract keystore base name without extension for unique staker output filenames
    const keystoreBaseName = basename(outputPath, '.json');
    const stakerOutputPath = join(keystoreOutDir, `${keystoreBaseName}_staker_output.json`);
    await writeFile(stakerOutputPath, prettyPrintJSON(allStakerOutputs), 'utf-8');
  }

  const blsKeyCandidates = getBlsKeyCandidates(summaries);
  const outputData = {
    ...keystore,
    ...(!_mnemonic && !shouldEncryptKeystores ? { generatedMnemonic: mnemonic } : {}),
    ...(blsKeyCandidates.length > 0 ? { blsKeyCandidates } : {}),
  };

  // Handle JSON output
  if (json) {
    if (stakerOutput && allStakerOutputs.length > 0) {
      const combinedOutput = {
        keystore: outputData,
        staker: allStakerOutputs,
      };
      maybePrintJson(log, json, combinedOutput as unknown as Record<string, any>);
    } else {
      maybePrintJson(log, json, outputData as unknown as Record<string, any>);
    }
  } else {
    log(`Wrote validator keystore to ${outputPath}`);
    if (stakerOutput && allStakerOutputs.length > 0) {
      const keystoreBaseName = basename(outputPath, '.json');
      const stakerOutputPath = join(keystoreOutDir, `${keystoreBaseName}_staker_output.json`);
      log(`Wrote staker output for ${allStakerOutputs.length} validator(s) to ${stakerOutputPath}`);
      log('');
    }
  }

  // print a concise summary of public keys (addresses and BLS pubkeys) if no --json options was selected
  if (!json) {
    logValidatorSummaries(log, summaries);
    if (fundingAccount) {
      const funderAddress =
        fundingAccount.length === 66 ? privateKeyToAccount(fundingAccount as `0x${string}`).address : fundingAccount;
      log(`funding account: ${funderAddress}`);
    }
  }

  if (mnemonic && remoteSigner && !json) {
    for (let i = 0; i < validatorCount; i++) {
      const addrIdx = addressIndex + i;
      const acct = mnemonicToAccount(mnemonic, {
        accountIndex,
        addressIndex: addrIdx,
      });
      log(`attester address: ${acct.address} remoteSignerUrl: ${remoteSigner}`);
    }
  }

  // Log staker outputs if not in JSON mode
  if (!json && stakerOutput && allStakerOutputs.length > 0) {
    log('\nStaker outputs:');
    log(prettyPrintJSON(allStakerOutputs));
  }
}
