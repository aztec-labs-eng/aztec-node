import { prettyPrintJSON } from '@aztec-labs/cli/utils';
import { asyncPool } from '@aztec-labs/foundation/async-pool';
import { times } from '@aztec-labs/foundation/collection';
import { getEnv } from '@aztec-labs/foundation/config/env';
import { createBn254Keystore } from '@aztec-labs/foundation/crypto/bls/bn254_keystore';
import { computeBn254G1PublicKeyCompressed } from '@aztec-labs/foundation/crypto/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { LogFn } from '@aztec-labs/foundation/log';
import type {
  AttesterAccount,
  EncryptedKeyFileConfig,
  EthAccount,
  EthPrivateKey,
  MnemonicConfig,
  ValidatorKeyStore,
} from '@aztec-labs/node-keystore/types';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { Wallet } from '@ethersproject/wallet';
import { Buffer } from 'buffer';
import { constants as fsConstants, mkdirSync } from 'fs';
import { access, writeFile } from 'fs/promises';
import { availableParallelism, homedir } from 'os';
import { dirname, isAbsolute, join } from 'path';
import { mnemonicToAccount } from 'viem/accounts';
import { Worker } from 'worker_threads';

import {
  type BlsKeyDerivationPolicy,
  type GeneratedMnemonic,
  resolveBlsKeyDerivationPolicy,
  selectBlsKey,
} from './bls_key_derivation.js';
import { defaultBlsPath } from './utils.js';

type EthJsonV3WorkerResult = { json: string } | { error: { message: string; name?: string; stack?: string } };

// ethers' default scrypt parameters use substantial memory, so keep worker fan-out bounded.
const maxEthKeystoreWorkers = Math.max(1, Math.min(4, availableParallelism()));

function deserializeWorkerError(error: { message: string; name?: string; stack?: string }) {
  const result = new Error(error.message);
  result.name = error.name ?? result.name;
  result.stack = error.stack;
  return result;
}

function encryptEthJsonV3InWorker(privateKeyHex: string, password: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    // @dependency ./eth_json_v3_worker.ts
    const worker = new Worker(new URL('./eth_json_v3_worker.js', import.meta.url), {
      workerData: { privateKeyHex, password },
    });
    let settled = false;

    worker.once('message', (result: EthJsonV3WorkerResult) => {
      settled = true;

      if ('json' in result) {
        resolve(result.json);
      } else {
        reject(deserializeWorkerError(result.error));
      }
    });
    worker.once('error', error => {
      settled = true;
      reject(error);
    });
    worker.once('exit', code => {
      if (!settled) {
        reject(new Error(`ETH JSON V3 worker stopped with exit code ${code}`));
      }
    });
  });
}

async function encryptEthJsonV3(privateKeyHex: string, password: string): Promise<string> {
  if (getEnv().JEST_WORKER_ID !== undefined) {
    return await new Wallet(privateKeyHex).encrypt(password);
  }
  return await encryptEthJsonV3InWorker(privateKeyHex, password);
}

export type ValidatorSummary = {
  attesterEth?: string;
  attesterBls?: string;
  /** Derivation path of the BLS key, including the candidate component when the candidate is not 0. */
  blsPath?: string;
  /** Candidate selected by the BLS key derivation policy; 0 unless a retry picked another one. */
  blsCandidate?: number;
  /** The `--bls-key-derivation-max-gas` budget, when it took part in selecting a candidate other than 0. */
  blsMaxGas?: number;
  publisherEth?: string[];
};

export type BuildValidatorsInput = {
  validatorCount: number;
  publisherCount?: number;
  publishers?: string[];
  accountIndex: number;
  baseAddressIndex: number;
  mnemonic: string;
  ikm?: string;
  blsPath?: string;
  feeRecipient: AztecAddress;
  coinbase?: EthAddress;
  remoteSigner?: string;
  /** Defaults to the policy used when no BLS key derivation flag is given. */
  blsKeyDerivation?: BlsKeyDerivationPolicy;
  /** Set when the CLI generated `mnemonic` in this run. */
  generatedMnemonic?: GeneratedMnemonic;
};

export function withValidatorIndex(path: string, accountIndex: number = 0, addressIndex: number = 0) {
  // NOTE: The legacy BLS CLI is to allow users who generated keys in 2.1.4 to be able to use the same command
  // to re-generate their keys. In 2.1.5 we switched how we append addresses to the path so this is to maintain backwards compatibility.
  const useLegacyBlsCli = ['true', '1', 'yes', 'y'].includes(getEnv().LEGACY_BLS_CLI ?? '');

  const defaultBlsPathParts = defaultBlsPath.split('/');

  const parts = path.split('/');
  if (parts.length == defaultBlsPathParts.length && parts.every((part, index) => part === defaultBlsPathParts[index])) {
    if (useLegacyBlsCli) {
      // In 2.1.4, we were using address-index in parts[3] and did NOT use account-index, check lines 32 & 84
      // https://github.com/AztecProtocol/aztec-packages/blob/v2.1.4/yarn-project/cli/src/cmds/validator_keys/shared.ts

      parts[3] = String(addressIndex);
    } else {
      parts[3] = String(accountIndex);
      parts[5] = String(addressIndex);
    }
    return parts.join('/');
  }
  return path;
}

/**
 * Compute a compressed BN254 G1 public key from a private key.
 * @param privateKeyHex - Private key as 0x-prefixed hex string
 * @returns Compressed G1 point (32 bytes with sign bit in MSB)
 */
export async function computeBlsPublicKeyCompressed(privateKeyHex: string): Promise<string> {
  return await computeBn254G1PublicKeyCompressed(privateKeyHex);
}

export function deriveEthAttester(
  mnemonic: string,
  baseAccountIndex: number,
  addressIndex: number,
  remoteSigner?: string,
): EthAccount | EthPrivateKey {
  const acct = mnemonicToAccount(mnemonic, { accountIndex: baseAccountIndex, addressIndex });
  return remoteSigner
    ? ({ address: acct.address as unknown as EthAddress, remoteSignerUrl: remoteSigner } as EthAccount)
    : (('0x' + Buffer.from(acct.getHdKey().privateKey!).toString('hex')) as EthPrivateKey);
}

/**
 * Resolve a `--funding-account` value into a keystore `EthAccount`. A 66-char value is a private key
 * (used verbatim). A 42-char value is an address: with an explicit `remoteSigner` URL it becomes an
 * `{ address, remoteSignerUrl }` pair; without one it is stored as a bare address that falls back to
 * the keystore-level remote signer at runtime. Callers must validate the value first (see
 * `validateFundingAccountOptions`).
 */
export function resolveFundingAccount(fundingAccount: string, remoteSigner?: string): EthAccount {
  if (fundingAccount.length === 66) {
    return fundingAccount as EthPrivateKey;
  }
  const address = EthAddress.fromString(fundingAccount);
  return remoteSigner ? ({ address, remoteSignerUrl: remoteSigner } as EthAccount) : address;
}

export async function buildValidatorEntries(input: BuildValidatorsInput) {
  const {
    validatorCount,
    publisherCount = 0,
    publishers,
    accountIndex,
    baseAddressIndex,
    mnemonic,
    ikm,
    blsPath,
    feeRecipient,
    coinbase,
    remoteSigner,
    blsKeyDerivation = resolveBlsKeyDerivationPolicy({}),
    generatedMnemonic,
  } = input;

  const summaries: ValidatorSummary[] = [];

  const validators = await Promise.all(
    times(validatorCount, async i => {
      const addressIndex = baseAddressIndex + i;
      const basePath = blsPath ?? defaultBlsPath;
      const perValidatorPath = withValidatorIndex(basePath, accountIndex, addressIndex);

      const blsKey =
        ikm || mnemonic
          ? selectBlsKey(blsKeyDerivation, { mnemonic, ikm, perValidatorPath, generatedMnemonic })
          : undefined;
      const blsPrivKey = blsKey?.privateKey;
      const blsPubCompressed = blsPrivKey ? await computeBlsPublicKeyCompressed(blsPrivKey) : undefined;

      const ethAttester = deriveEthAttester(mnemonic, accountIndex, addressIndex, remoteSigner);
      const attester = blsPrivKey ? { eth: ethAttester, bls: blsPrivKey } : ethAttester;

      let publisherField: EthAccount | EthPrivateKey | (EthAccount | EthPrivateKey)[] | undefined;
      const publisherAddresses: string[] = [];
      if (publishers && publishers.length > 0) {
        publisherAddresses.push(...publishers);
        publisherField = publishers.length === 1 ? (publishers[0] as EthPrivateKey) : (publishers as EthPrivateKey[]);
      } else if (publisherCount > 0) {
        const publishersBaseIndex = baseAddressIndex + validatorCount + i * publisherCount;
        const publisherAccounts = times(publisherCount, j => {
          const publisherAddressIndex = publishersBaseIndex + j;
          const pubAcct = mnemonicToAccount(mnemonic, {
            accountIndex,
            addressIndex: publisherAddressIndex,
          });
          publisherAddresses.push(pubAcct.address as unknown as string);
          return remoteSigner
            ? ({ address: pubAcct.address as unknown as EthAddress, remoteSignerUrl: remoteSigner } as EthAccount)
            : (('0x' + Buffer.from(pubAcct.getHdKey().privateKey!).toString('hex')) as EthPrivateKey);
        });
        publisherField = publisherCount === 1 ? publisherAccounts[0] : publisherAccounts;
      }

      const acct = mnemonicToAccount(mnemonic, {
        accountIndex,
        addressIndex,
      });
      const attesterEthAddress = acct.address as unknown as string;
      summaries.push({
        attesterEth: attesterEthAddress,
        attesterBls: blsPubCompressed,
        blsPath: blsKey?.path,
        blsCandidate: blsKey?.candidate,
        blsMaxGas: blsKey?.maxGas,
        publisherEth: publisherAddresses.length > 0 ? publisherAddresses : undefined,
      });

      return {
        attester,
        ...(publisherField !== undefined ? { publisher: publisherField } : {}),
        feeRecipient,
        coinbase: coinbase ?? attesterEthAddress,
      } as ValidatorKeyStore;
    }),
  );

  return { validators, summaries };
}

export async function resolveKeystoreOutputPath(dataDir?: string, file?: string) {
  const defaultDataDir = join(homedir(), '.aztec', 'keystore');
  const resolvedDir = dataDir && dataDir.length > 0 ? dataDir : defaultDataDir;
  let outputPath: string;
  if (file && file.length > 0) {
    outputPath = isAbsolute(file) ? file : join(resolvedDir, file);
  } else {
    let index = 1;
    while (true) {
      const candidate = join(resolvedDir, `key${index}.json`);
      try {
        await access(candidate, fsConstants.F_OK);
        index += 1;
      } catch {
        outputPath = candidate;
        break;
      }
    }
  }
  return { resolvedDir, outputPath: outputPath! };
}

export async function writeKeystoreFile(path: string, keystore: unknown) {
  mkdirSync(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(keystore, null, 2), { encoding: 'utf-8' });
}

export function logValidatorSummaries(log: LogFn, summaries: ValidatorSummary[]) {
  const lines: string[] = [];
  for (let i = 0; i < summaries.length; i++) {
    const v = summaries[i];
    lines.push(`acc${i + 1}:`);
    lines.push(`  attester:`);
    if (v.attesterEth) {
      lines.push(`    eth: ${v.attesterEth}`);
    }
    if (v.attesterBls) {
      lines.push(`    bls: ${v.attesterBls}`);
    }
    if (v.blsCandidate) {
      const maxGas = v.blsMaxGas !== undefined ? `, max gas ${v.blsMaxGas}` : '';
      lines.push(`    bls derivation path: ${v.blsPath} (candidate ${v.blsCandidate}${maxGas})`);
    }
    if (v.publisherEth && v.publisherEth.length > 0) {
      lines.push(`  publisher:`);
      for (const addr of v.publisherEth) {
        lines.push(`    - ${addr}`);
      }
    }
  }
  if (summaries.some(v => v.blsCandidate)) {
    lines.push(
      'Some BLS keys were derived from a retry candidate (see "bls derivation path" above).',
      'To regenerate them from the mnemonic, re-run with --bls-key-derivation-v6 and the same --bls-key-derivation-max-gas, if any.',
    );
  }
  if (lines.length > 0) {
    log(lines.join('\n'));
  }
}

/** BLS keys in `summaries` that came from a retry candidate, for reporting alongside JSON output. */
export function getBlsKeyCandidates(summaries: ValidatorSummary[]) {
  return summaries
    .filter(v => v.blsCandidate)
    .map(v => ({
      attesterEth: v.attesterEth,
      bls: v.attesterBls,
      path: v.blsPath,
      candidate: v.blsCandidate,
      ...(v.blsMaxGas !== undefined ? { maxGas: v.blsMaxGas } : {}),
    }));
}

/** Derivation path of each BLS key in `summaries`, keyed by its compressed public key. */
export function getBlsDerivationPaths(summaries: ValidatorSummary[]): Map<string, string> {
  return new Map(summaries.flatMap(v => (v.attesterBls && v.blsPath ? [[v.attesterBls, v.blsPath] as const] : [])));
}

export function maybePrintJson(log: LogFn, jsonFlag: boolean | undefined, obj: unknown) {
  if (jsonFlag) {
    log(prettyPrintJSON(obj as Record<string, any>));
  }
}

/**
 * Writes a BN254 keystore file for a BN254 BLS private key.
 * Returns the absolute path to the written file.
 *
 * @param outDir - Directory to write the keystore file to
 * @param fileNameBase - Base name for the keystore file (will be sanitized)
 * @param password - Password for encrypting the private key
 * @param privateKeyHex - Private key as 0x-prefixed hex string (32 bytes)
 * @param pubkeyHex - Public key as hex string
 * @param derivationPath - BIP-44 style derivation path
 * @returns Absolute path to the written keystore file
 */
export async function writeBn254BlsKeystore(
  outDir: string,
  fileNameBase: string,
  password: string,
  privateKeyHex: string,
  pubkeyHex: string,
  derivationPath: string,
): Promise<string> {
  mkdirSync(outDir, { recursive: true });

  const keystore = await createBn254Keystore(password, privateKeyHex, pubkeyHex, derivationPath);

  const safeBase = fileNameBase.replace(/[^a-zA-Z0-9_-]/g, '_');
  const outPath = join(outDir, `keystore-${safeBase}.json`);
  await writeFile(outPath, JSON.stringify(keystore, null, 2), { encoding: 'utf-8' });
  return outPath;
}

/**
 * Lists every attester entry of the validators: a single attester or each entry of an attester array, which may be an
 * ETH key, an object with `eth` and optional `bls`, a remote signer or a mnemonic config. Each comes with its validator
 * index, a file label and a setter that replaces the entry in place.
 */
function listAttesters(validators: ValidatorKeyStore[]) {
  return validators.flatMap((v, i) => {
    if (!v || typeof v !== 'object' || !('attester' in v)) {
      return [];
    }
    const att = v.attester;
    if (Array.isArray(att)) {
      return att.map((a, j) => ({
        att: a,
        i,
        label: `attester_${i + 1}_${j + 1}`,
        set: (account: EncryptedKeyFileConfig) => (att[j] = account),
      }));
    }
    return [{ att, i, label: `attester_${i + 1}`, set: (account: EncryptedKeyFileConfig) => (v.attester = account) }];
  });
}

/**
 * Replace plaintext BLS keys in validators with { path, password } pointing to BN254 keystore files. Each file records
 * the key's derivation path from `derivationPaths` (keyed by compressed public key), or an empty path for keys missing
 * from it, such as keys that were already in a keystore file, whose origin is unknown.
 */
export async function writeBlsBn254ToFile(
  validators: ValidatorKeyStore[],
  options: { outDir: string; password: string; derivationPaths?: Map<string, string> },
): Promise<void> {
  await Promise.all(
    listAttesters(validators).map(async ({ att, i }) => {
      // Shapes: { eth: <ethAccount>, bls?: <hex> }, plain EthAccount, or mnemonic config
      if (typeof att !== 'object' || !('bls' in att)) {
        return;
      }
      const blsKey = att.bls;
      if (!blsKey || typeof blsKey !== 'string') {
        return;
      }

      const pub = await computeBlsPublicKeyCompressed(blsKey);
      const path = options.derivationPaths?.get(pub) ?? '';
      const fileBase = `${String(i + 1)}_${pub.slice(2, 18)}`;
      const keystorePath = await writeBn254BlsKeystore(options.outDir, fileBase, options.password, blsKey, pub, path);

      att.bls = { path: keystorePath, password: options.password };
    }),
  );
}

/** Writes an Ethereum JSON V3 keystore using ethers, returns absolute path */
export async function writeEthJsonV3Keystore(
  outDir: string,
  fileNameBase: string,
  password: string,
  privateKeyHex: string,
): Promise<string> {
  const safeBase = fileNameBase.replace(/[^a-zA-Z0-9_-]/g, '_');
  mkdirSync(outDir, { recursive: true });
  const json = await encryptEthJsonV3(privateKeyHex, password);
  const outPath = join(outDir, `keystore-eth-${safeBase}.json`);
  await writeFile(outPath, json, { encoding: 'utf-8' });
  return outPath;
}

/**
 * If `account` is a plaintext ETH private key, encrypt it to a JSON V3 file and return a
 * { path, password } reference; otherwise return it unchanged.
 */
async function maybeEncryptEthAccount(account: any, label: string, options: { outDir: string; password: string }) {
  if (typeof account === 'string' && account.startsWith('0x') && account.length === 66) {
    const fileBase = `${label}_${account.slice(2, 10)}`;
    const p = await writeEthJsonV3Keystore(options.outDir, fileBase, options.password, account);
    return { path: p, password: options.password };
  }
  return account;
}

/** Encrypt a plaintext funding-account key to a JSON V3 file, replacing it with a { path, password } reference. */
export async function encryptFundingAccountToFile(
  account: EthAccount,
  options: { outDir: string; password: string },
): Promise<EthAccount> {
  return (await maybeEncryptEthAccount(account, 'funding', options)) as EthAccount;
}

/** Replace plaintext ETH keys in validators with { path, password } pointing to JSON V3 files. */
export async function writeEthJsonV3ToFile(
  validators: ValidatorKeyStore[],
  options: { outDir: string; password: string },
): Promise<void> {
  const tasks: (() => Promise<void>)[] = [];

  const maybeQueueEncryptEth = (account: any, label: string, setEncryptedAccount: (account: any) => void) => {
    if (typeof account === 'string' && account.startsWith('0x') && account.length === 66) {
      tasks.push(async () => {
        const fileBase = `${label}_${account.slice(2, 10)}`;
        const path = await writeEthJsonV3Keystore(options.outDir, fileBase, options.password, account);
        setEncryptedAccount({ path, password: options.password });
      });
    }
  };

  const maybeQueueEncryptAttester = (
    att: AttesterAccount | MnemonicConfig,
    label: string,
    setEncryptedAttester: (account: EncryptedKeyFileConfig) => void,
  ) => {
    if (typeof att === 'string') {
      maybeQueueEncryptEth(att, label, setEncryptedAttester);
    } else if (att && typeof att === 'object' && 'eth' in att) {
      maybeQueueEncryptEth(att.eth, label, account => (att.eth = account));
    }
  };

  for (const { att, label, set } of listAttesters(validators)) {
    maybeQueueEncryptAttester(att, label, set);
  }

  for (let i = 0; i < validators.length; i++) {
    const v = validators[i];
    if (!v || typeof v !== 'object') {
      continue;
    }

    maybeQueueEncryptEth(v.fundingAccount, `funding_${i + 1}`, account => (v.fundingAccount = account));

    // publisher can be single or array
    if ('publisher' in v) {
      const pub = (v as any).publisher;
      if (Array.isArray(pub)) {
        for (let j = 0; j < pub.length; j++) {
          maybeQueueEncryptEth(pub[j], `publisher_${i + 1}_${j + 1}`, account => (pub[j] = account));
        }
      } else if (pub !== undefined) {
        maybeQueueEncryptEth(pub, `publisher_${i + 1}`, account => ((v as any).publisher = account));
      }
    }
  }

  await asyncPool(maxEthKeystoreWorkers, tasks, task => task());
}
