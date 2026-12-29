import { describeErrorWithoutUrls } from '@aztec-labs/ethereum/utils';
import { compact } from '@aztec-labs/foundation/collection';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { LogFn } from '@aztec-labs/foundation/log';
import { finalizeWithdrawal as sendFinalization } from '@aztec-labs/relay-client';
import { findKnownDeployment } from '@aztec-labs/relay-deployment';
import {
  type RelayManifest,
  type RelayWithdrawalRecord,
  type UnsignedL1Call,
  computeWithdrawalId,
  createRelayWithdrawalRecord,
  parseRelayWithdrawalRecord,
  toRelayDeployment,
} from '@aztec-labs/relay-lib';
import {
  type WithdrawalClients,
  type WithdrawalStatus,
  describeWithdrawalStatus,
  getWithdrawalStatus,
} from '@aztec-labs/relay-lib/client';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import type { TxHash } from '@aztec-labs/stdlib/tx';
import { readFile } from 'fs/promises';

import {
  type SignerOptions,
  createNodeClient,
  getReadingClient,
  getSigningClient,
  readManifestFile,
  withSafeErrors,
} from './shared.js';

/** Exit codes of `prepare` and `finalize` for each status, which scripts use. Any error has code 1. */
const EXIT_CODES: Record<WithdrawalStatus['status'], number> = {
  finalized: 0,
  ready: 0,
  waiting: 2,
  mismatch: 3,
  unknown: 4,
};

type WithdrawalOptions = {
  l1RpcUrls: string[];
  nodeUrl: string;
  withdrawal?: string;
  app?: AztecAddress;
  salt?: Fr;
  amount?: bigint;
  recipient?: EthAddress;
  txHash?: TxHash;
  manifest?: string;
  vault?: EthAddress;
  fromBlock?: bigint;
  json?: boolean;
  log: LogFn;
};

/** A withdrawal, and where to read its status from. */
type OpenWithdrawal = {
  record: RelayWithdrawalRecord;
  clients: WithdrawalClients;
  fromBlock?: bigint;
};

/** Prints how a withdrawal is. */
export function printWithdrawalStatus(options: WithdrawalOptions): Promise<void> {
  return withSafeErrors(async () => {
    const withdrawal = await openWithdrawal(options);
    const { record } = withdrawal;
    const status = await readStatus(withdrawal);
    report(record, status, options);
    // To wait is an answer here, while the other commands could not do what they were asked to.
    if (status.status !== 'waiting') {
      setExitCode(status);
    }
  });
}

/** Prints the call that finalizes a withdrawal, or how the withdrawal is if there is nothing to send. */
export function prepareWithdrawal(options: WithdrawalOptions): Promise<void> {
  return withSafeErrors(async () => {
    const withdrawal = await openWithdrawal(options);
    const { record } = withdrawal;
    const status = await readStatus(withdrawal);
    if (status.status === 'ready') {
      options.log(JSON.stringify(toJsonCall(status.call), null, 2));
    } else {
      report(record, status, options);
    }
    setExitCode(status);
  });
}

/** Finalizes a withdrawal on L1, unless it is already. Sends one transaction at most. */
export function finalizeWithdrawal(options: WithdrawalOptions & SignerOptions): Promise<void> {
  return withSafeErrors(async () => {
    const { l1RpcUrls, privateKey, mnemonic, mnemonicIndex, log } = options;
    const { record, clients, fromBlock } = await openWithdrawal(options);
    // Before anything else, so that a wrong key fails also when there is nothing to send.
    const signer = { privateKey, mnemonic, mnemonicIndex };
    const l1 = getSigningClient(l1RpcUrls, record.deployment.l1ChainId, signer);
    const status = await sendFinalization(record, { ...clients, l1 }, { fromBlock, log });
    report(record, status, options);
    setExitCode(status);
  });
}

/** Reads the data of a withdrawal from the options, and connects to both chains. */
async function openWithdrawal(options: WithdrawalOptions): Promise<OpenWithdrawal> {
  const { l1RpcUrls, nodeUrl, withdrawal: path, fromBlock } = options;
  const saved = path === undefined ? undefined : parseRelayWithdrawalRecord(await readFile(path, 'utf8'));
  const manifest = await findManifest(options, saved?.deployment.l1ChainId);
  const record = saved ?? makeRecord(options, manifest);
  if (saved && manifest) {
    assertSameDeployment(saved, manifest);
  }
  if (saved && options.vault && !options.vault.equals(saved.deployment.vault)) {
    throw new Error(`The withdrawal is from vault ${saved.deployment.vault} and not from ${options.vault}.`);
  }
  const l1 = await getReadingClient(l1RpcUrls, record.deployment.l1ChainId);
  const clients: WithdrawalClients = { l1, node: createNodeClient(nodeUrl) };
  const firstBlock = fromBlock ?? (manifest && BigInt(manifest.transaction?.blockNumber ?? manifest.preparedAtBlock));
  return { record, clients, fromBlock: firstBlock };
}

function readStatus({ record, clients, fromBlock }: OpenWithdrawal): Promise<WithdrawalStatus> {
  return getWithdrawalStatus(record, clients, compact({ fromBlock }));
}

/** Returns the manifest of the deployment that the options name, if they do and it is known. */
async function findManifest(
  { l1RpcUrls, manifest: path, vault }: WithdrawalOptions,
  l1ChainId: number | undefined,
): Promise<RelayManifest | undefined> {
  if (path !== undefined) {
    return await readManifestFile(path);
  }
  if (!vault) {
    return undefined;
  }
  return findKnownDeployment(l1ChainId ?? (await (await getReadingClient(l1RpcUrls)).getChainId()), vault);
}

function makeRecord(
  { app, salt, amount, recipient, txHash, vault }: WithdrawalOptions,
  manifest: RelayManifest | undefined,
): RelayWithdrawalRecord {
  if (!app || !salt || amount === undefined || !recipient || !txHash) {
    throw new Error(
      'Pass the file of the withdrawal with --withdrawal, or all of --app, --salt, --amount, --recipient and --tx-hash.',
    );
  }
  if (!manifest) {
    throw new Error(
      vault
        ? `This release does not know the vault ${vault}. Pass the manifest of its deployment with --manifest.`
        : 'Pass the deployment that the withdrawal was made in, with --manifest or --vault. No other one can pay it.',
    );
  }
  return createRelayWithdrawalRecord(toRelayDeployment(manifest), { app, salt, amount, recipient }, txHash);
}

function assertSameDeployment({ deployment }: RelayWithdrawalRecord, manifest: RelayManifest): void {
  const { l1ChainId, rollupVersion, ledger, vault } = manifest;
  if (
    l1ChainId !== deployment.l1ChainId ||
    rollupVersion !== deployment.rollupVersion ||
    !ledger.equals(deployment.ledger) ||
    !vault.equals(deployment.vault)
  ) {
    throw new Error(
      `The withdrawal is from vault ${deployment.vault} on L1 chain ${deployment.l1ChainId}, and the manifest is of ` +
        `another deployment, with vault ${vault} on ${l1ChainId}.`,
    );
  }
}

function report(
  record: RelayWithdrawalRecord,
  status: WithdrawalStatus,
  { log, json }: Pick<WithdrawalOptions, 'log' | 'json'>,
): void {
  const { l1Block } = status;
  const cause = status.status === 'unknown' && status.cause ? describeErrorWithoutUrls(status.cause) : undefined;
  const message = describeWithdrawalStatus(record, status);
  if (!json) {
    log(`[${status.status}] ${message}`);
    if (cause) {
      log(`What failed: ${cause}`);
    }
    if (l1Block) {
      log(`This is as of L1 block ${l1Block.number}, ${l1Block.hash}.`);
    }
    return;
  }
  const output = {
    status: status.status,
    reason: 'reason' in status ? status.reason : undefined,
    message,
    withdrawalId: computeWithdrawalId(record.withdrawal, record.deployment).toString(),
    l1Block: l1Block && { number: Number(l1Block.number), hash: l1Block.hash },
    transactionHash: status.status === 'finalized' ? status.transactionHash : undefined,
    hasNoPayment: status.status === 'unknown' ? status.hasNoPayment : undefined,
    cause,
    call: status.status === 'ready' ? toJsonCall(status.call) : undefined,
  };
  log(JSON.stringify(output, null, 2));
}

function toJsonCall({ chainId, to, data, value }: UnsignedL1Call): object {
  return { chainId, to, data, value: value.toString() };
}

function setExitCode({ status }: WithdrawalStatus): void {
  process.exitCode = EXIT_CODES[status];
}
