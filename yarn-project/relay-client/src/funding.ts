import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { maxBigint } from '@aztec-labs/foundation/bigint';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { sleep } from '@aztec-labs/foundation/sleep';
import { Timer } from '@aztec-labs/foundation/timer';
import {
  RELAY_VAULT_ABI,
  type RelayDeployment,
  type RelayDepositRecord,
  type SentCredit,
  assertRelayDepositRecord,
  computeRelayDomain,
  encodeDeposit,
  findSentCredits,
  isDepositTransaction,
} from '@aztec-labs/relay-lib';
import { readInRanges, readSpendableBalance } from '@aztec-labs/relay-lib/client';
import {
  type Hex,
  type Log,
  type TransactionReceipt,
  TransactionReceiptNotFoundError,
  encodeFunctionData,
  erc20Abi,
  formatEther,
  getAbiItem,
  isAddressEqual,
  parseEventLogs,
  zeroAddress,
} from 'viem';

import type { L2Sender, RelayClientContext } from './context.js';
import { DEFAULT_TIMEOUT_S, tryDeliverCredit } from './credits.js';
import { RelayClientError } from './errors.js';
import {
  type RelayL1Wallet,
  broadcast,
  findTransaction,
  isLocalAccount,
  prepareTransaction,
  requireL1Account,
  sendWithWallet,
  signTransaction,
} from './l1_transactions.js';

/**
 * How many blocks before the last one to look from, for what is about to be sent. A reorg can put it in an earlier block
 * than the last one now.
 */
export const REORG_MARGIN_BLOCKS = 64n;

/** Options to fund an app, or to go on with it. */
export type FundingOptions = Partial<L2Sender> & {
  /**
   * Saves the record of the deposit, each time that it changes. The client always waits for it before the next step. The
   * first time is before anything is sent, with the signed transaction if the account has a local key, and nothing is sent
   * if it fails. A browser wallet signs and sends at once, so the hash can only be saved after that.
   *
   * **Without it, a failure can leave a deposit that nobody knows of**: there is nothing to give to `resumeFunding`, and
   * another call to `fundApp` can deposit twice.
   */
  save?: (record: RelayDepositRecord) => Promise<void>;
  /** How long to wait for the deposit and its delivery. Then the result says how far it is. */
  timeoutS?: number;
};

/**
 * How a deposit is. Call `resumeFunding` with the record to go on. The only reason to make another deposit instead of this
 * one is a final `not-deposited`.
 */
export type FundingResult = { record: RelayDepositRecord } & (
  | {
      /** The app has it, whoever delivered it. */
      status: 'delivered';
      credit: SentCredit;
      /** Whether the deposit is in a final L1 block. Until then, a reorg can undo it: keep the record. */
      isFinal: boolean;
      /** What the app can spend now, in AZTEC base units. */
      balance: bigint;
    }
  | {
      /** The vault has it, and the app does not yet. */
      status: 'deposited';
      credit: SentCredit;
      /** Whether the deposit is in a final L1 block. */
      isFinal: boolean;
      /** L2 does not have the message of the deposit yet, or there is no account to deliver it with. */
      reason: 'not-delivered' | 'no-l2-account';
    }
  | {
      /** No L1 block has the transaction, but one still can. */
      status: 'pending';
    }
  | {
      /** The transaction reverted, or the account used its nonce for another one, which is in a block. */
      status: 'not-deposited';
      reason: 'reverted' | 'nonce-used';
      /** The transaction that reverted, or the other one. */
      transactionHash: Hex;
      /** Whether that is in a final L1 block. Until then, a reorg can still bring the deposit back. */
      isFinal: boolean;
    }
  | {
      /**
       * Nobody can tell whether the deposit was made. Look for its transaction in the wallet before making another one,
       * and give its hash to `resumeFunding`.
       */
      status: 'unknown';
      /**
       * - `nonce-not-confirmed`: the RPC never showed the transaction of the wallet, which can have used another nonce.
       * - `history-unavailable`: the RPC does not have or give the blocks that would tell. Another one can.
       * - `contradictory`: the transaction is not the call to the vault of the record, or its events do not match it.
       */
      reason: UnknownDepositReason;
      /** Transactions that can be the deposit: they deposited the same amount for the same app from the same account. */
      candidates: Hex[];
      /** Why the history is not available, if the RPC failed. It can have the URL of the RPC. */
      cause?: unknown;
    }
);

export type UnknownDepositReason = 'nonce-not-confirmed' | 'history-unavailable' | 'contradictory';

/** Makes a deposit of AZTEC for an app, and delivers it to the balance of the app in the ledger. */
export async function fundApp(
  context: RelayClientContext,
  app: AztecAddress,
  amount: bigint,
  options: FundingOptions = {},
): Promise<FundingResult> {
  const { l1, deployment } = context;
  const data = encodeDeposit(app, amount);
  const account = requireL1Account(l1);
  await approveDeposit(context, amount);

  const to = deployment.vault.toString();
  const transaction = await prepareTransaction(l1, account, { chainId: deployment.l1ChainId, to, data, value: 0n });
  const record: RelayDepositRecord = {
    deployment,
    app,
    amount,
    depositor: EthAddress.fromString(account.address),
    nonce: transaction.nonce,
    fromBlock: await getStartBlock(l1),
  };
  if (isLocalAccount(account)) {
    const signed = { ...record, ...(await signTransaction(account, transaction)) };
    await options.save?.(signed);
    return await resumeFunding(context, signed, options);
  }
  await options.save?.(record);
  const sent = { ...record, txHash: await sendWithWallet(l1, account, transaction) };
  await options.save?.(sent);
  return await resumeFunding(context, sent, options);
}

/**
 * Goes on with a deposit from its record, or from the hash of its transaction. It never makes another one: at most it sends
 * again the transaction that was signed, which L1 only includes once.
 */
export async function resumeFunding(
  context: RelayClientContext,
  source: RelayDepositRecord | { txHash: Hex },
  { from, fee, save, timeoutS = DEFAULT_TIMEOUT_S }: FundingOptions = {},
): Promise<FundingResult> {
  const { node, deployment, chainTip, pollingIntervalMs } = context;
  const timer = new Timer();
  let record = 'app' in source ? source : await makeRecord(context, source.txHash);
  assertSameDeployment(context, record);
  await assertRelayDepositRecord(record);

  while (true) {
    const { isNonceConfirmed } = record;
    record = await confirmNonce(context, record);
    if (record.isNonceConfirmed !== isNonceConfirmed) {
      await save?.(record);
    }
    // Each time from the start, since a reorg can move the deposit, or remove it.
    const found = await findDeposit(context, record);
    let result: FundingResult;
    if (found.status === 'deposited') {
      const { credit, txHash, isFinal } = found;
      if (record.txHash !== txHash) {
        record = { ...record, txHash, signedTransaction: undefined, isNonceConfirmed: true };
        await save?.(record);
      }
      if (!from || !context.ledger) {
        return { status: found.status, record, credit, isFinal, reason: 'no-l2-account' };
      }
      if ((await tryDeliverCredit(context, credit, { from, fee })) === 'delivered') {
        const balance = await readSpendableBalance(record.app, deployment, node, chainTip);
        return { status: 'delivered', record, credit, isFinal, balance };
      }
      result = { status: found.status, record, credit, isFinal, reason: 'not-delivered' };
    } else if (found.status === 'pending') {
      await sendAgain(context, record);
      result = { status: found.status, record };
    } else {
      return { ...found, record };
    }
    if (timer.s() >= timeoutS) {
      return result;
    }
    await sleep(pollingIntervalMs);
  }
}

/** Returns an L1 block from which to look for what is sent now, even if a reorg moves it. */
export async function getStartBlock(l1: Pick<RelayL1Wallet, 'getBlockNumber'>): Promise<bigint> {
  return maxBigint(0n, (await l1.getBlockNumber({ cacheTime: 0 })) - REORG_MARGIN_BLOCKS);
}

/**
 * Lets the vault take exactly the amount of one deposit, unless it can already. It replaces a lower allowance, which some
 * tokens only accept if it is zero before.
 */
async function approveDeposit({ l1, deployment, senders }: RelayClientContext, amount: bigint): Promise<void> {
  const { address: owner } = requireL1Account(l1);
  const vault = deployment.vault.toString();
  const address = await l1.readContract({ address: vault, abi: RELAY_VAULT_ABI, functionName: 'AZTEC' });
  const token = { address, abi: erc20Abi } as const;
  const balance = await l1.readContract({ ...token, functionName: 'balanceOf', args: [owner] });
  if (balance < amount) {
    throw new RelayClientError(
      'insufficient_funds',
      `Account ${owner} has ${formatEther(balance)} AZTEC, and the deposit is of ${formatEther(amount)}.`,
    );
  }
  const allowance = await l1.readContract({ ...token, functionName: 'allowance', args: [owner, vault] });
  if (allowance >= amount) {
    return;
  }
  const approve = (value: bigint) =>
    senders.sendL1(`approve:${value}`, {
      chainId: deployment.l1ChainId,
      to: address,
      data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [vault, value] }),
      value: 0n,
    });
  try {
    await approve(amount);
  } catch (err) {
    if (allowance === 0n || !(err instanceof RelayClientError && err.reason === 'simulation_failed')) {
      throw err;
    }
    await approve(0n);
    await approve(amount);
  }
}

type FoundDeposit =
  | { status: 'deposited'; credit: SentCredit; txHash: Hex; isFinal: boolean }
  | { status: 'pending' }
  | { status: 'not-deposited'; reason: 'reverted' | 'nonce-used'; transactionHash: Hex; isFinal: boolean }
  | { status: 'unknown'; reason: UnknownDepositReason; candidates: Hex[]; cause?: unknown };

/** Takes the nonce of a deposit from its transaction, once the RPC has it. A wallet can use another one than it was asked. */
async function confirmNonce({ l1 }: RelayClientContext, record: RelayDepositRecord): Promise<RelayDepositRecord> {
  const { txHash, signedTransaction, isNonceConfirmed } = record;
  if (!txHash || signedTransaction || isNonceConfirmed) {
    return record;
  }
  const transaction = await findTransaction(l1, txHash);
  const confirmed = transaction && { ...record, nonce: transaction.nonce, isNonceConfirmed: true };
  return confirmed && isDepositTransaction(confirmed, transaction) ? confirmed : record;
}

/** Tells from L1 how the deposit of a record is. It only says that there is none if it finds what is in its place. */
async function findDeposit(context: RelayClientContext, record: RelayDepositRecord): Promise<FoundDeposit> {
  const { l1 } = context;
  const { txHash, nonce, depositor, signedTransaction, isNonceConfirmed } = record;
  // Before the receipt, since a block can have the transaction in the meantime.
  const nextNonce = await l1.getTransactionCount({ address: depositor.toString(), blockTag: 'latest' });
  const found = txHash && (await checkDeposit(context, record, txHash));
  if (found) {
    return found;
  }
  const isNonceUsed = nextNonce > nonce;
  if (txHash && !isNonceUsed) {
    return { status: 'pending' };
  }

  let candidates: Hex[] = [];
  try {
    // A wallet can replace a transaction with another one that pays more, which does the same with the same nonce.
    candidates = await findEqualDeposits(context, record);
    for (const hash of candidates) {
      const transaction = await findTransaction(l1, hash);
      const other =
        transaction && isDepositTransaction(record, transaction) && (await checkDeposit(context, record, hash));
      if (other) {
        return other;
      }
    }
    if (!isNonceUsed || !(signedTransaction || isNonceConfirmed)) {
      return { status: 'unknown', reason: 'nonce-not-confirmed', candidates };
    }
    const user = await findNonceUser(l1, record);
    if (!user) {
      return { status: 'unknown', reason: 'history-unavailable', candidates };
    }
    if (isDepositTransaction(record, user)) {
      const other = await checkDeposit(context, record, user.hash);
      return other ?? { status: 'unknown', reason: 'history-unavailable', candidates: [user.hash] };
    }
    if (candidates.includes(user.hash)) {
      return { status: 'unknown', reason: 'contradictory', candidates };
    }
    const isFinal = await isFinalBlock(l1, user.blockNumber);
    return { status: 'not-deposited', reason: 'nonce-used', transactionHash: user.hash, isFinal };
  } catch (cause) {
    return { status: 'unknown', reason: 'history-unavailable', candidates, cause };
  }
}

/** Tells whether a transaction made the deposit of a record. Returns undefined if it is in no block. */
async function checkDeposit(
  { l1, deployment }: RelayClientContext,
  record: RelayDepositRecord,
  hash: Hex,
): Promise<Exclude<FoundDeposit, { status: 'pending' }> | undefined> {
  const receipt = await tryGetReceipt(l1, hash);
  if (!receipt) {
    return undefined;
  }
  const transaction = await findTransaction(l1, hash);
  if (!transaction) {
    return { status: 'unknown', reason: 'history-unavailable', candidates: [hash] };
  }
  const contradictory: FoundDeposit = { status: 'unknown', reason: 'contradictory', candidates: [hash] };
  if (!isDepositTransaction(record, transaction)) {
    return contradictory;
  }
  const isFinal = await isFinalBlock(l1, receipt.blockNumber);
  if (receipt.status !== 'success') {
    return { status: 'not-deposited', reason: 'reverted', transactionHash: hash, isFinal };
  }
  const deposits = parseDeposits(receipt.logs, deployment);
  if (deposits.length !== 1 || !isDepositOf(deposits[0].args, record)) {
    return contradictory;
  }
  const [credit] = findSentCredits(deposits, record.app, deployment);
  return { status: 'deposited', credit, txHash: hash, isFinal };
}

/** Finds the transactions that deposited the same amount for the same app from the same account. */
async function findEqualDeposits({ l1, deployment }: RelayClientContext, record: RelayDepositRecord): Promise<Hex[]> {
  const logs = await readInRanges(record.fromBlock, await l1.getBlockNumber({ cacheTime: 0 }), range =>
    l1.getLogs({
      address: deployment.vault.toString(),
      event: getAbiItem({ abi: RELAY_VAULT_ABI, name: 'CreditSent' }),
      args: { app: record.app.toString(), depositor: record.depositor.toString() },
      strict: true,
      ...range,
    }),
  );
  return logs.filter(({ args }) => isDepositOf(args, record)).map(({ transactionHash }) => transactionHash);
}

/**
 * Finds the transaction in a block that has the nonce of a deposit, from the nonces of the account at past blocks. Returns
 * undefined if there is none in the block where the nonce changes, such as if the RPC does not have all its transactions.
 */
async function findNonceUser(l1: RelayL1Wallet, { depositor, nonce, fromBlock }: RelayDepositRecord) {
  const address = depositor.toString();
  const isUsedAt = async (blockNumber: bigint) => (await l1.getTransactionCount({ address, blockNumber })) > nonce;
  let before = fromBlock;
  let after = await l1.getBlockNumber({ cacheTime: 0 });
  if ((await isUsedAt(before)) || !(await isUsedAt(after))) {
    return undefined;
  }
  while (after - before > 1n) {
    const middle = (before + after) / 2n;
    if (await isUsedAt(middle)) {
      after = middle;
    } else {
      before = middle;
    }
  }
  const { transactions } = await l1.getBlock({ blockNumber: after, includeTransactions: true });
  return transactions.find(({ from, nonce: used }) => used === nonce && isAddressEqual(from, address));
}

async function isFinalBlock(l1: RelayL1Wallet, blockNumber: bigint): Promise<boolean> {
  const { number } = await l1.getBlock({ blockTag: 'finalized' });
  return blockNumber <= number;
}

/** Sends again the transaction of a deposit that no block has, if the record has it. */
async function sendAgain(context: RelayClientContext, record: RelayDepositRecord): Promise<void> {
  if (!record.signedTransaction) {
    return;
  }
  try {
    await broadcast(context.l1, record.signedTransaction);
  } catch (err) {
    // A block can take the nonce in the meantime.
    if ((await findDeposit(context, record)).status === 'pending') {
      throw err;
    }
  }
}

/** Makes the record of a deposit that is in a block. */
async function makeRecord({ l1, deployment }: RelayClientContext, txHash: Hex): Promise<RelayDepositRecord> {
  const receipt = await tryGetReceipt(l1, txHash);
  const transaction = receipt && (await findTransaction(l1, txHash));
  if (!receipt || !transaction) {
    throw new RelayClientError('not_a_deposit', `L1 transaction ${txHash} is in no block that the RPC has.`);
  }
  const deposits = parseDeposits(receipt.logs, deployment);
  if (deposits.length === 1) {
    const { app, amount, depositor } = deposits[0].args;
    const record: RelayDepositRecord = {
      deployment,
      app: AztecAddress.fromStringUnsafe(app),
      amount,
      depositor: EthAddress.fromString(depositor),
      nonce: transaction.nonce,
      isNonceConfirmed: true,
      fromBlock: maxBigint(0n, receipt.blockNumber - REORG_MARGIN_BLOCKS),
      txHash,
    };
    if (isDepositTransaction(record, transaction)) {
      return record;
    }
  }
  throw new RelayClientError(
    'not_a_deposit',
    `L1 transaction ${txHash} is not a call to deposit in vault ${deployment.vault}. If it made deposits in another way, ` +
      `recoverCredits delivers them.`,
  );
}

/** Returns the credits of deposits, and not the ones that were left of settled requests. */
function parseDeposits(logs: Log[], { vault }: RelayDeployment) {
  return parseEventLogs({
    abi: RELAY_VAULT_ABI,
    eventName: 'CreditSent',
    logs: logs.filter(({ address }) => isAddressEqual(address, vault.toString())),
  }).filter(({ args }) => !isAddressEqual(args.depositor, zeroAddress));
}

function isDepositOf(args: { app: Hex; amount: bigint; depositor: Hex }, record: RelayDepositRecord): boolean {
  return (
    args.app === record.app.toString() &&
    args.amount === record.amount &&
    isAddressEqual(args.depositor, record.depositor.toString())
  );
}

function assertSameDeployment({ deployment }: RelayClientContext, record: RelayDepositRecord): void {
  if (!computeRelayDomain(record.deployment).equals(computeRelayDomain(deployment))) {
    throw new RelayClientError('wrong_deployment', 'The record is of a deposit in another deployment.');
  }
}

async function tryGetReceipt(l1: RelayL1Wallet, hash: Hex): Promise<TransactionReceipt | undefined> {
  try {
    return await l1.getTransactionReceipt({ hash });
  } catch (err) {
    if (err instanceof TransactionReceiptNotFoundError) {
      return undefined;
    }
    throw err;
  }
}
