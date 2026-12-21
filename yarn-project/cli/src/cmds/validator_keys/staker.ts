import { GSEAbi } from '@aztec-foundation/l1-artifacts/GSEAbi';

import { prettyPrintJSON } from '@aztec-labs/cli/utils';
import {
  AMSTERDAM_PROOF_OF_POSSESSION_GAS_MODEL,
  computeBn254RegistrationDigest,
  estimateProofOfPossessionGas,
} from '@aztec-labs/ethereum/bn254';
import { createEthereumChain } from '@aztec-labs/ethereum/chain';
import { GSEContract } from '@aztec-labs/ethereum/contracts';
import { decryptBn254Keystore } from '@aztec-labs/foundation/crypto/bls/bn254_keystore';
import { computeBn254G1PublicKey, computeBn254G2PublicKey } from '@aztec-labs/foundation/crypto/bn254';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { LogFn } from '@aztec-labs/foundation/log';
import { loadKeystoreFile } from '@aztec-labs/node-keystore/loader';
import type {
  AttesterAccount,
  AttesterAccounts,
  BLSAccount,
  EncryptedKeyFileConfig,
  EthAccount,
  MnemonicConfig,
} from '@aztec-labs/node-keystore/types';
import { Wallet } from '@ethersproject/wallet';
import { readFileSync, writeFileSync } from 'fs';
import { basename, dirname, join } from 'path';
import { createPublicClient, fallback, http } from 'viem';
import { privateKeyToAddress } from 'viem/accounts';

import { LATEST_BLS_KEY_DERIVATION } from './bls_key_derivation.js';

export type StakerOptions = {
  from: string;
  password?: string;
  output?: string;
  gseAddress: EthAddress;
  l1RpcUrls: string[];
  l1ChainId: number;
};

export type StakerOutput = {
  attester: string;
  publicKeyG1: {
    x: string;
    y: string;
  };
  publicKeyG2: {
    x0: string;
    x1: string;
    y0: string;
    y1: string;
  };
  proofOfPossession: {
    x: string;
    y: string;
  };
};

/**
 * Check if an object is a MnemonicConfig
 */
function isMnemonicConfig(obj: unknown): obj is MnemonicConfig {
  return typeof obj === 'object' && obj !== null && 'mnemonic' in obj;
}

/**
 * Check if a value is an encrypted keystore file config
 */
function isEncryptedKeyFileConfig(value: unknown): value is EncryptedKeyFileConfig {
  return typeof value === 'object' && value !== null && 'path' in value;
}

/**
 * Check if a BLSAccount is a private key string (not an encrypted keystore file)
 */
function isBlsPrivateKey(bls: unknown): bls is string {
  return typeof bls === 'string' && bls.startsWith('0x');
}

/**
 * Check if an EthAccount is a private key string (66 chars: 0x + 64 hex)
 */
function isEthPrivateKey(eth: unknown): eth is string {
  return typeof eth === 'string' && eth.startsWith('0x') && eth.length === 66;
}

/**
 * Check if a string is an Ethereum address (42 chars: 0x + 40 hex)
 */
function isEthAddress(value: unknown): value is string {
  return typeof value === 'string' && /^0x[0-9a-fA-F]{40}$/.test(value);
}

/** Describes an account by its type or field names only, since its values may hold keys or passwords. */
function describeAccountShape(account: unknown): string {
  return typeof account === 'object' && account !== null
    ? `an object with fields ${Object.keys(account).join(', ') || '(none)'}`
    : `a ${typeof account}`;
}

/**
 * Decrypt a BLS private key from an encrypted keystore file
 */
function decryptBlsKey(bls: BLSAccount, password?: string): string | undefined {
  if (isBlsPrivateKey(bls)) {
    return bls;
  }

  if (isEncryptedKeyFileConfig(bls)) {
    if (!password && !bls.password) {
      return undefined; // Can't decrypt without password
    }
    const pwd = password ?? bls.password!;
    return decryptBn254Keystore(bls.path, pwd);
  }

  throw new Error(`Unrecognised BLS account in the keystore: ${describeAccountShape(bls)}`);
}

/**
 * Decrypt an Ethereum private key from an encrypted keystore file
 */
async function decryptEthKey(eth: EthAccount, password?: string): Promise<string | undefined> {
  if (isEthPrivateKey(eth)) {
    return eth;
  }

  if (isEncryptedKeyFileConfig(eth)) {
    if (!password && !eth.password) {
      return undefined; // Can't decrypt without password
    }
    const pwd = password ?? eth.password!;
    const json = readFileSync(eth.path, 'utf-8');
    const wallet = await Wallet.fromEncryptedJson(json, pwd);
    return wallet.privateKey as string;
  }

  return undefined;
}

/**
 * Extract Ethereum address from an EthAccount (or private key)
 */
async function getEthAddress(eth: EthAccount | string, password?: string): Promise<EthAddress | undefined> {
  // Case 1: It's a private key string - derive the address
  if (isEthPrivateKey(eth)) {
    return EthAddress.fromString(privateKeyToAddress(eth as `0x${string}`));
  }

  // Case 2: It's just an address directly (EthRemoteSignerAccount can be just EthAddress). The keystore loader parses
  // these into EthAddress instances, while keystores built in memory may hold the address string.
  if (eth instanceof EthAddress) {
    return eth;
  }
  if (isEthAddress(eth)) {
    return EthAddress.fromString(eth);
  }

  // Case 3: It's an object with an address property (remote signer config). The loader parses the address into an
  // EthAddress, while `validator-keys new` passes the string.
  if (typeof eth === 'object' && eth !== null && 'address' in eth) {
    const address: unknown = eth.address;
    return address instanceof EthAddress ? address : EthAddress.fromString(String(address));
  }

  // Case 4: It's an encrypted keystore file - decrypt and derive address
  if (isEncryptedKeyFileConfig(eth)) {
    const privateKey = await decryptEthKey(eth, password);
    if (privateKey) {
      return EthAddress.fromString(privateKeyToAddress(privateKey as `0x${string}`));
    }
    return undefined;
  }

  throw new Error(`Unrecognised ETH account in the keystore: ${describeAccountShape(eth)}`);
}

/**
 * Extract BLS private key and Ethereum address from an AttesterAccount
 */
async function extractAttesterInfo(
  attester: AttesterAccount,
  password?: string,
): Promise<{ blsPrivateKey?: string; ethAddress?: EthAddress; ethKeystorePath?: string; hasBlsAccount: boolean }> {
  // Case 1: attester is { eth: EthAccount, bls?: BLSAccount }
  if (typeof attester === 'object' && attester !== null && 'eth' in attester) {
    const ethAddress = await getEthAddress(attester.eth, password);
    const ethKeystorePath = isEncryptedKeyFileConfig(attester.eth) ? attester.eth.path : undefined;
    const blsPrivateKey = attester.bls ? decryptBlsKey(attester.bls, password) : undefined;
    return { blsPrivateKey, ethAddress, ethKeystorePath, hasBlsAccount: attester.bls !== undefined };
  }

  // Case 2: attester is just an EthAccount directly (no BLS key)
  return {
    blsPrivateKey: undefined,
    ethAddress: await getEthAddress(attester as EthAccount, password),
    ethKeystorePath: isEncryptedKeyFileConfig(attester) ? attester.path : undefined,
    hasBlsAccount: false,
  };
}

/**
 * Process a single attester entry and output staking JSON
 */
async function processAttester(
  attester: AttesterAccount,
  gse: GSEContract,
  password?: string,
  log?: LogFn,
): Promise<StakerOutput | undefined> {
  const { blsPrivateKey, ethAddress, ethKeystorePath, hasBlsAccount } = await extractAttesterInfo(attester, password);

  if (!hasBlsAccount) {
    log?.(
      `Skipping attester ${ethAddress?.toChecksumString() ?? ethKeystorePath}: it has no BLS key, which registering it as a validator needs`,
    );
    return undefined;
  }
  if (!ethAddress) {
    log?.(`Skipping attester ${ethKeystorePath}: its ETH key is in an encrypted keystore and no password was given`);
    return undefined;
  }
  if (!blsPrivateKey) {
    log?.(
      `Skipping attester ${ethAddress.toChecksumString()}: its BLS key is in an encrypted keystore and no password was given`,
    );
    return undefined;
  }

  // Derive G1 and G2 public keys
  const g1PublicKey = await computeBn254G1PublicKey(blsPrivateKey);
  const g2PublicKey = await computeBn254G2PublicKey(blsPrivateKey);

  // Generate proof of possession
  const bn254SecretKeyFieldElement = Fr.fromString(blsPrivateKey);
  const registrationTuple = await gse.makeRegistrationTuple(bn254SecretKeyFieldElement.toBigInt());

  return {
    attester: ethAddress.toChecksumString(),
    publicKeyG1: {
      x: '0x' + g1PublicKey.x.toString(16).padStart(64, '0'),
      y: '0x' + g1PublicKey.y.toString(16).padStart(64, '0'),
    },
    publicKeyG2: {
      x0: '0x' + g2PublicKey.x.c0.toString(16).padStart(64, '0'),
      x1: '0x' + g2PublicKey.x.c1.toString(16).padStart(64, '0'),
      y0: '0x' + g2PublicKey.y.c0.toString(16).padStart(64, '0'),
      y1: '0x' + g2PublicKey.y.c1.toString(16).padStart(64, '0'),
    },
    proofOfPossession: {
      x: '0x' + registrationTuple.proofOfPossession.x.toString(16),
      y: '0x' + registrationTuple.proofOfPossession.y.toString(16),
    },
  };
}

/**
 * Process AttesterAccounts (which can be a single attester, array, or mnemonic)
 * @param log - Told about each attester that gets no staker output, and why.
 */
export async function processAttesterAccounts(
  attesterAccounts: AttesterAccounts,
  gse: GSEContract,
  password?: string,
  log?: LogFn,
): Promise<StakerOutput[]> {
  if (isMnemonicConfig(attesterAccounts)) {
    log?.('Skipping attesters given as a mnemonic: staker output needs their keys listed one by one');
    return [];
  }

  // Handle array of attesters
  if (Array.isArray(attesterAccounts)) {
    const results: StakerOutput[] = [];
    for (const attester of attesterAccounts) {
      const result = await processAttester(attester, gse, password, log);
      if (result) {
        results.push(result);
      }
    }
    return results;
  }

  // Handle single attester
  const result = await processAttester(attesterAccounts, gse, password, log);
  return result ? [result] : [];
}

/**
 * Throws when registering any of `outputs` could fail because the proof-of-possession check of its BLS key is estimated
 * to need more gas than the GSE gives it. Governance sets that limit and can change it, so it is read from L1.
 */
export async function assertWithinProofOfPossessionGasLimit(gse: GSEContract, outputs: StakerOutput[]): Promise<void> {
  const gasLimit = Number(
    await gse.client.readContract({
      address: gse.address.toString(),
      abi: GSEAbi,
      functionName: 'proofOfPossessionGasLimit',
    }),
  );

  const overLimit = outputs
    .map(output => {
      const { attempts, sqrtCalls } = computeBn254RegistrationDigest({
        x: BigInt(output.publicKeyG1.x),
        y: BigInt(output.publicKeyG1.y),
      });
      return {
        attester: output.attester,
        estimatedGas: estimateProofOfPossessionGas(AMSTERDAM_PROOF_OF_POSSESSION_GAS_MODEL, attempts, sqrtCalls),
      };
    })
    .filter(({ estimatedGas }) => estimatedGas > gasLimit);
  if (overLimit.length === 0) {
    return;
  }

  // Leave the same 10% margin below the limit that the derivation version budgets leave below the cap they target.
  const { version, budget } = LATEST_BLS_KEY_DERIVATION;
  const maxGas = Math.floor(gasLimit * 0.9);
  const flags =
    maxGas < budget
      ? `--bls-key-derivation-v${version} --bls-key-derivation-max-gas ${maxGas}`
      : `--bls-key-derivation-v${version}`;
  throw new Error(
    `Registering these validators could fail: the GSE at ${gse.address} gives each proof-of-possession check ` +
      `${gasLimit} gas, and the BLS keys of these attesters are estimated to need more: ` +
      `${overLimit.map(({ attester, estimatedGas }) => `${attester} (estimated at ${estimatedGas} gas)`).join(', ')}. ` +
      `To replace their BLS keys and keep their ETH keys, regenerate them with validator-keys new, the same mnemonic ` +
      `or IKM and indices, and ${flags}.`,
  );
}

/**
 * Main staker command function
 */
export async function generateStakerJson(options: StakerOptions, log: LogFn): Promise<void> {
  const { from, password, gseAddress, l1RpcUrls, l1ChainId, output } = options;

  // Load the keystore file
  const keystore = loadKeystoreFile(from);

  if (!gseAddress) {
    throw new Error('GSE contract address is required');
  }
  log(`Calling GSE contract ${gseAddress} on chain ${l1ChainId}, using ${l1RpcUrls.join(', ')} to get staker outputs`);

  if (!keystore.validators || keystore.validators.length === 0) {
    log('No validators found in keystore');
    return;
  }

  const allOutputs: StakerOutput[] = [];

  // L1 client for proof of possession
  const chain = createEthereumChain(l1RpcUrls, l1ChainId);
  const publicClient = createPublicClient({
    chain: chain.chainInfo,
    transport: fallback(l1RpcUrls.map(url => http(url, { batch: false }))),
  });
  const gse = new GSEContract(publicClient, gseAddress);

  const keystoreBaseName = basename(from, '.json');
  const outputDir = output ? output : dirname(from);

  for (let i = 0; i < keystore.validators.length; i++) {
    const validator = keystore.validators[i];
    const outputs = await processAttesterAccounts(validator.attester, gse, password, log);

    for (let j = 0; j < outputs.length; j++) {
      allOutputs.push(outputs[j]);
    }
  }

  if (allOutputs.length === 0) {
    log('No attesters with BLS keys found (skipping mnemonics and encrypted keystores without password)');
    return;
  }

  await assertWithinProofOfPossessionGasLimit(gse, allOutputs);

  // Write a single JSON file with all staker outputs
  const stakerOutputPath = join(outputDir, `${keystoreBaseName}_staker_output.json`);
  writeFileSync(stakerOutputPath, prettyPrintJSON(allOutputs), 'utf-8');
  log(`Wrote staker output for ${allOutputs.length} validator(s) to ${stakerOutputPath}`);
}
