import { describeErrorWithoutUrls } from '@aztec-labs/ethereum/utils';
import type { LogFn } from '@aztec-labs/foundation/log';
import { RELAY_VAULT_ABI, type RelayWithdrawalRecord, computeWithdrawalId } from '@aztec-labs/relay-lib';
import {
  type StatusL1Block,
  type WithdrawalNode,
  type WithdrawalStatus,
  type WithdrawalStatusOptions,
  describeWithdrawalStatus,
  getWithdrawalStatus,
} from '@aztec-labs/relay-lib/client';
import { type Hex, type TransactionReceipt, formatEther, parseEventLogs } from 'viem';

import {
  INCLUSION_TIMEOUT_MS,
  type PreparedTransaction,
  type RelayL1Wallet,
  broadcast,
  isLocalAccount,
  prepareTransaction,
  requireL1Account,
  sendWithWallet,
  signTransaction,
} from './l1_transactions.js';

/** Options to finalize a withdrawal. */
export type FinalizeWithdrawalOptions = {
  /** An L1 block from before the deployment of the vault, to look for the payment in its events. */
  fromBlock?: bigint;
  /** Gets a sentence for each thing that is done, such as the hash of the transaction before it is sent. */
  log?: LogFn;
};

/**
 * Finalizes a withdrawal on L1, unless it is already. It sends one transaction at most, which any account can pay for. The
 * vault pays each withdrawal once, so call it again after a failure.
 * @returns How the withdrawal is at the end. If it is not `finalized`, nothing was sent.
 */
export async function finalizeWithdrawal(
  record: RelayWithdrawalRecord,
  { l1, node }: { l1: RelayL1Wallet; node: WithdrawalNode },
  { fromBlock, log = () => {} }: FinalizeWithdrawalOptions = {},
): Promise<WithdrawalStatus> {
  const account = requireL1Account(l1);
  const { address } = account;
  const readStatus = (options: WithdrawalStatusOptions = {}) =>
    getWithdrawalStatus(record, { l1, node }, { ...options, ...(fromBlock !== undefined && { fromBlock }) });

  const status = await readStatus();
  if (status.status !== 'ready') {
    return status;
  }
  const { call } = status;
  log(describeWithdrawalStatus(record, status));
  const shownCall = JSON.stringify({ ...call, value: call.value.toString() }, null, 2);
  log(`The account that pays the gas is ${address}. The call is:\n${shownCall}`);

  let transaction: PreparedTransaction;
  try {
    await assertNothingWaits(l1, address);
    transaction = await prepareTransaction(l1, account, call);
  } catch (err) {
    // Somebody else can finalize it at any time, and then the call fails.
    const statusAfter = await readStatus();
    if (statusAfter.status === 'finalized') {
      return statusAfter;
    }
    throw err;
  }
  const { gas, maxFeePerGas } = transaction;
  log(`It works in a simulation. It takes at most ${gas} gas and ${formatEther(gas * maxFeePerGas)} ETH.`);

  const lastStatus = await readStatus();
  if (lastStatus.status !== 'ready') {
    return lastStatus;
  }
  if (lastStatus.call.data !== call.data) {
    throw new Error('The proof of the withdrawal changed meanwhile, so nothing was sent. Run this again.');
  }

  const nonce = await getNonce(l1, address, lastStatus.l1Block);
  const receipt = await sendOnce(l1, { ...transaction, nonce }, log);
  if (hasPaid(receipt, record)) {
    const { transactionHash, blockNumber: number, blockHash: hash } = receipt;
    return { status: 'finalized', l1Block: { number, hash }, transactionHash };
  }
  const finalStatus = await readStatus({ blockHash: receipt.blockHash });
  if (finalStatus.status !== 'finalized') {
    throw new Error(
      `Transaction ${receipt.transactionHash} did not finalize the withdrawal: it was ${receipt.status}.`,
    );
  }
  log(`Transaction ${receipt.transactionHash} failed, since another one finalized the withdrawal before.`);
  return finalStatus;
}

async function assertNothingWaits(l1: RelayL1Wallet, address: Hex): Promise<void> {
  const includedCount = await l1.getTransactionCount({ address, blockTag: 'latest' });
  if ((await l1.getTransactionCount({ address, blockTag: 'pending' })) > includedCount) {
    throw new Error(
      `Account ${address} has transactions that are not included yet, and one of them can be the one that finalizes ` +
        `this withdrawal. Run this again once they are included.`,
    );
  }
}

/**
 * Returns the nonce of the account on the L1 block on which the withdrawal is ready. If an earlier run sent a transaction
 * that finalized it later, the next one then has the same nonce, so L1 cannot include both.
 */
async function getNonce(l1: RelayL1Wallet, address: Hex, l1Block: StatusL1Block): Promise<number> {
  const nonce = await l1.getTransactionCount({ address, blockHash: l1Block.hash });
  const latestNonce = await l1.getTransactionCount({ address, blockTag: 'latest' });
  if (latestNonce > nonce) {
    throw new Error(
      `The L1 RPC answers from different blocks: account ${address} has sent ${nonce} transactions on block ` +
        `${l1Block.number}, and ${latestNonce} on the last one. One of them can be the one that finalizes this ` +
        `withdrawal, so nothing was sent. Run this again later.`,
    );
  }
  return nonce;
}

/** Signs a transaction, sends it, and waits for it. Never signs another one. */
async function sendOnce(l1: RelayL1Wallet, transaction: PreparedTransaction, log: LogFn): Promise<TransactionReceipt> {
  const account = requireL1Account(l1);
  const howToContinue =
    'Look for it before anything else. Then run this again with the same account: it sends nothing if the withdrawal ' +
    'is finalized, and L1 cannot include both transactions, since they have the same nonce.';
  let hash: Hex;
  if (isLocalAccount(account)) {
    const { txHash, signedTransaction } = await signTransaction(account, transaction);
    hash = txHash;
    log(`Sending transaction ${hash}.`);
    try {
      await broadcast(l1, signedTransaction);
    } catch (err) {
      throw new Error(
        `Transaction ${hash} may have been sent, but the RPC failed: ${describeErrorWithoutUrls(err)}. ${howToContinue}`,
      );
    }
  } else {
    hash = await sendWithWallet(l1, account, transaction);
    log(`Sent transaction ${hash}.`);
  }
  try {
    return await l1.waitForTransactionReceipt({ hash, timeout: INCLUSION_TIMEOUT_MS });
  } catch (err) {
    throw new Error(
      `Transaction ${hash} was sent, but it is not known if it was included: ${describeErrorWithoutUrls(err)}. ${howToContinue}`,
    );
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
