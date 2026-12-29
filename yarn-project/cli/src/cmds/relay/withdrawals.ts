import { OutboxAbi } from '@aztec-foundation/l1-artifacts/OutboxAbi';

import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';
import { describeErrorWithoutUrls } from '@aztec-labs/ethereum/utils';
import { compact } from '@aztec-labs/foundation/collection';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { LogFn } from '@aztec-labs/foundation/log';
import { findKnownDeployment } from '@aztec-labs/relay-deployment';
import {
  RELAY_VAULT_ABI,
  type RelayManifest,
  type RelayWithdrawalRecord,
  type UnsignedL1Call,
  computeWithdrawalId,
  createRelayWithdrawalRecord,
  parseRelayWithdrawalRecord,
  toRelayDeployment,
} from '@aztec-labs/relay-lib';
import {
  type StatusL1Block,
  type WithdrawalClients,
  type WithdrawalStatus,
  type WithdrawalStatusOptions,
  describeWithdrawalStatus,
  getWithdrawalStatus,
} from '@aztec-labs/relay-lib/client';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import type { TxHash } from '@aztec-labs/stdlib/tx';
import { readFile } from 'fs/promises';
import {
  type Hex,
  type TransactionReceipt,
  decodeErrorResult,
  formatEther,
  isHex,
  keccak256,
  parseEventLogs,
} from 'viem';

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

const INCLUSION_TIMEOUT_MS = 10 * 60 * 1000;

/** Share of the estimated gas that the limit has on top, in percent. */
const GAS_MARGIN_PERCENT = 20n;

/** Characters of an error that is not known to print. */
const MAX_REVERT_DATA_LENGTH = 202;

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

/** A withdrawal, and how to read its status. */
type OpenWithdrawal = {
  record: RelayWithdrawalRecord;
  readStatus: (options?: Pick<WithdrawalStatusOptions, 'blockHash'>) => Promise<WithdrawalStatus>;
};

/** Prints how a withdrawal is. */
export function printWithdrawalStatus(options: WithdrawalOptions): Promise<void> {
  return withSafeErrors(async () => {
    const { record, readStatus } = await openWithdrawal(options);
    const status = await readStatus();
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
    const { record, readStatus } = await openWithdrawal(options);
    const status = await readStatus();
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
    const { record, readStatus } = await openWithdrawal(options);
    // Before anything else, so that a wrong key fails also when there is nothing to send.
    const signer = { privateKey, mnemonic, mnemonicIndex };
    const client = getSigningClient(l1RpcUrls, record.deployment.l1ChainId, signer);

    const status = await readStatus();
    if (status.status !== 'ready') {
      report(record, status, options);
      setExitCode(status);
      return;
    }
    const { call } = status;
    const { address } = client.account;
    log(describeWithdrawalStatus(record, status));
    log(`The account that pays the gas is ${address}. The call is:\n${JSON.stringify(toJsonCall(call), null, 2)}`);

    let transaction;
    try {
      transaction = await prepareTransaction(client, call);
    } catch (err) {
      // Somebody else can finalize it at any time, and then the call fails.
      const statusAfter = await readStatus();
      if (statusAfter.status === 'finalized') {
        report(record, statusAfter, options);
        return;
      }
      throw err;
    }
    const { gas, maxFeePerGas } = transaction;
    log(`It works in a simulation. It takes at most ${gas} gas and ${formatEther(gas * maxFeePerGas)} ETH.`);

    const lastStatus = await readStatus();
    if (lastStatus.status !== 'ready') {
      report(record, lastStatus, options);
      setExitCode(lastStatus);
      return;
    }
    if (lastStatus.call.data !== call.data) {
      throw new Error('The proof of the withdrawal changed meanwhile, so nothing was sent. Run this again.');
    }

    const nonce = await getNonce(client, lastStatus.l1Block);
    const receipt = await sendOnce(client, { ...transaction, nonce }, log);
    if (hasPaid(receipt, record)) {
      const { transactionHash, blockNumber: number, blockHash: hash } = receipt;
      report(record, { status: 'finalized', l1Block: { number, hash }, transactionHash }, options);
      return;
    }
    const finalStatus = await readStatus({ blockHash: receipt.blockHash });
    if (finalStatus.status !== 'finalized') {
      throw new Error(
        `Transaction ${receipt.transactionHash} did not finalize the withdrawal: it was ${receipt.status}.`,
      );
    }
    log(`Transaction ${receipt.transactionHash} failed, since another one finalized the withdrawal before.`);
    report(record, finalStatus, options);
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
  return {
    record,
    readStatus: statusOptions =>
      getWithdrawalStatus(record, clients, compact({ ...statusOptions, fromBlock: firstBlock })),
  };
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

type PreparedTransaction = UnsignedL1Call & {
  gas: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
};

/** Simulates the call from the account of the client, and decides its gas and fees. */
async function prepareTransaction(
  client: ExtendedViemWalletClient,
  call: UnsignedL1Call,
): Promise<PreparedTransaction> {
  const { address } = client.account;
  const includedCount = await client.getTransactionCount({ address, blockTag: 'latest' });
  if ((await client.getTransactionCount({ address, blockTag: 'pending' })) > includedCount) {
    throw new Error(
      `Account ${address} has transactions that are not included yet, and one of them can be the one that finalizes ` +
        `this withdrawal. Run this again once they are included.`,
    );
  }
  const { to, data, value } = call;
  let estimatedGas: bigint;
  try {
    await client.call({ account: client.account, to, data, value });
    // Without `prepare`, which can take the gas from an RPC method that does not run the call.
    estimatedGas = await client.estimateGas({ account: client.account, to, data, value, prepare: false });
  } catch (err) {
    const revertData = findRevertData(err);
    throw new Error(
      revertData
        ? `The call fails in a simulation, so nothing was sent. The contracts reject it with ${describeRevert(revertData)}.`
        : `The call could not be simulated, so nothing was sent: ${describeErrorWithoutUrls(err)}`,
    );
  }
  const gas = (estimatedGas * (100n + GAS_MARGIN_PERCENT)) / 100n;
  const { baseFeePerGas } = await client.getBlock({ includeTransactions: false });
  const { maxPriorityFeePerGas } = await client.estimateFeesPerGas();
  // Nothing replaces the transaction with a higher fee later, so leave room for the base fee to rise.
  const maxFeePerGas = 2n * (baseFeePerGas ?? 0n) + maxPriorityFeePerGas;
  const balance = await client.getBalance({ address });
  if (balance < gas * maxFeePerGas) {
    throw new Error(
      `Account ${address} has ${formatEther(balance)} ETH, and the transaction can take ${formatEther(gas * maxFeePerGas)}.`,
    );
  }
  return { ...call, gas, maxFeePerGas, maxPriorityFeePerGas };
}

/**
 * Returns the nonce of the account on the L1 block on which the withdrawal is ready. If an earlier run sent a transaction
 * that finalized it later, the next one then has the same nonce, so L1 cannot include both.
 */
async function getNonce(client: ExtendedViemWalletClient, l1Block: StatusL1Block): Promise<number> {
  const { address } = client.account;
  const nonce = await client.getTransactionCount({ address, blockHash: l1Block.hash });
  const latestNonce = await client.getTransactionCount({ address, blockTag: 'latest' });
  if (latestNonce > nonce) {
    throw new Error(
      `The L1 RPC answers from different blocks: account ${address} has sent ${nonce} transactions on block ` +
        `${l1Block.number}, and ${latestNonce} on the last one. One of them can be the one that finalizes this ` +
        `withdrawal, so nothing was sent. Run this again later.`,
    );
  }
  return nonce;
}

/** Finds what the call returned when it reverted. The client wraps the errors of the RPC, so viem does not find it. */
function findRevertData(error: unknown): Hex | undefined {
  if (!(error instanceof Error)) {
    return undefined;
  }
  return 'data' in error && isHex(error.data) ? error.data : findRevertData(error.cause);
}

function describeRevert(data: Hex): string {
  try {
    return decodeErrorResult({ abi: OutboxAbi, data }).errorName;
  } catch {
    return data === '0x' ? 'no reason' : `error ${data.slice(0, MAX_REVERT_DATA_LENGTH)}`;
  }
}

/** Signs a transaction, sends it, and waits for it. Never signs another one. */
async function sendOnce(
  client: ExtendedViemWalletClient,
  { chainId: _chainId, ...transaction }: PreparedTransaction & { nonce: number },
  log: LogFn,
): Promise<TransactionReceipt> {
  const serializedTransaction = await client.signTransaction({ ...transaction, type: 'eip1559' });
  const hash = keccak256(serializedTransaction);
  const howToContinue =
    'Look for it before anything else. Then run this again with the same account: it sends nothing if the withdrawal ' +
    'is finalized, and L1 cannot include both transactions, since they have the same nonce.';
  log(`Sending transaction ${hash}.`);
  try {
    await client.sendRawTransaction({ serializedTransaction });
  } catch (err) {
    // The RPC may have accepted it anyway. If it does not say so, that is not known either.
    if (!(await isTransactionKnown(client, hash))) {
      throw new Error(
        `Transaction ${hash} may have been sent, but the RPC failed: ${describeErrorWithoutUrls(err)}. ${howToContinue}`,
      );
    }
  }
  try {
    return await client.waitForTransactionReceipt({ hash, timeout: INCLUSION_TIMEOUT_MS });
  } catch (err) {
    throw new Error(
      `Transaction ${hash} was sent, but it is not known if it was included: ${describeErrorWithoutUrls(err)}. ${howToContinue}`,
    );
  }
}

async function isTransactionKnown(client: ExtendedViemWalletClient, hash: Hex): Promise<boolean> {
  try {
    return !!(await client.getTransaction({ hash }));
  } catch {
    return false;
  }
}

function hasPaid({ logs }: TransactionReceipt, { deployment, withdrawal }: RelayWithdrawalRecord): boolean {
  const withdrawalId = computeWithdrawalId(withdrawal, deployment).toString();
  const vault = deployment.vault.toString().toLowerCase();
  return parseEventLogs({
    abi: RELAY_VAULT_ABI,
    eventName: 'WithdrawalFinalized',
    args: { withdrawalId },
    logs: logs.filter(({ address }) => address.toLowerCase() === vault),
  }).some(event => event.args.withdrawalId === withdrawalId);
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
