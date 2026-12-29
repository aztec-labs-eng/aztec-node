import { OutboxAbi } from '@aztec-foundation/l1-artifacts/OutboxAbi';

import { describeErrorWithoutUrls } from '@aztec-labs/ethereum/utils';
import type { UnsignedL1Call } from '@aztec-labs/relay-lib';
import type { MarketL1Client } from '@aztec-labs/relay-lib/client';
import {
  type Account,
  type Hex,
  type LocalAccount,
  type PublicClient,
  type Transaction,
  TransactionNotFoundError,
  type TransactionReceipt,
  type TransactionSerialized,
  decodeErrorResult,
  formatEther,
  isHex,
  keccak256,
  parseAbi,
} from 'viem';

import { RelayClientError } from './errors.js';

/** Share of the estimated gas that the limit has on top, in percent. The state can change before the inclusion. */
export const GAS_MARGIN_PERCENT = 20n;

/** How long to wait for the inclusion of a transaction that anyone can send again. */
export const INCLUSION_TIMEOUT_MS = 10 * 60 * 1000;

/** Characters to show of an error that is not known. */
const MAX_REVERT_DATA_LENGTH = 202;

/** Errors of the relay contracts that callers can get, besides the ones of the Outbox and the token. */
const RELAY_ERRORS_ABI = parseAbi([
  'error ProofObservation__Unresolved(uint256 epoch, uint256 index)',
  'error RelayVault__InvalidReceipt(bytes32 requestId, address payee, uint96 gasPayment)',
  'error RelayVault__NoPendingCredits(bytes32 app)',
  'error RelayVault__OutcomePending(bytes32 requestId, uint40 deadline)',
]);

/** A transaction for an account to sign, with all its values. */
export type PreparedTransaction = UnsignedL1Call & {
  nonce: number;
  gas: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
};

/** A viem client with public actions. With an account, it can also send transactions. */
export type RelayL1Wallet = MarketL1Client &
  Pick<
    PublicClient,
    | 'call'
    | 'estimateGas'
    | 'getBalance'
    | 'getBlockNumber'
    | 'getTransaction'
    | 'getTransactionCount'
    | 'getTransactionReceipt'
    | 'sendRawTransaction'
    | 'waitForTransactionReceipt'
  > & {
    /** With a key that the caller has, or in a wallet such as the one of a browser. */
    account?: Account;
    /** What a wallet with the account sends. Not used with a key. */
    sendTransaction?: (
      transaction: Omit<PreparedTransaction, 'chainId'> & { account: Account; chain: null },
    ) => Promise<Hex>;
  };

/** Returns the L1 account of a client, or fails if it only reads. */
export function requireL1Account({ account }: RelayL1Wallet): Account {
  if (!account) {
    throw new RelayClientError('no_l1_account', 'This needs a client with an L1 account.');
  }
  return account;
}

/** Whether the caller has the key of an account, so that it knows a transaction before it is sent. */
export function isLocalAccount(account: Account): account is LocalAccount {
  return account.type === 'local';
}

/**
 * Simulates a call from an account and decides its nonce, gas and fees. Nothing replaces the transaction with a higher fee
 * later, so it can pay for a base fee that doubles.
 */
export async function prepareTransaction(
  l1: RelayL1Wallet,
  account: Account,
  call: UnsignedL1Call,
): Promise<PreparedTransaction> {
  const { to, data, value } = call;
  const { address } = account;
  let estimatedGas: bigint;
  try {
    await l1.call({ account, to, data, value });
    // Without `prepare`, which can take the gas from an RPC method that does not run the call.
    estimatedGas = await l1.estimateGas({ account, to, data, value, prepare: false });
  } catch (err) {
    throw new RelayClientError(
      'simulation_failed',
      findRevertData(err)
        ? `The call fails in a simulation, so nothing was sent. The contracts reject it with ${describeRevert(err)}.`
        : `The call could not be simulated, so nothing was sent: ${describeErrorWithoutUrls(err)}`,
    );
  }
  const gas = (estimatedGas * (100n + GAS_MARGIN_PERCENT)) / 100n;
  const { baseFeePerGas, maxPriorityFeePerGas } = await estimateFees(l1);
  const maxFeePerGas = 2n * baseFeePerGas + maxPriorityFeePerGas;
  const balance = await l1.getBalance({ address });
  if (balance < gas * maxFeePerGas) {
    throw new RelayClientError(
      'insufficient_funds',
      `Account ${address} has ${formatEther(balance)} ETH, and the transaction can take ${formatEther(gas * maxFeePerGas)}.`,
    );
  }
  const nonce = await l1.getTransactionCount({ address, blockTag: 'pending' });
  return { ...call, nonce, gas, maxFeePerGas, maxPriorityFeePerGas };
}

/** Reads what a transaction pays per gas now, in wei. */
export async function estimateFees(
  l1: RelayL1Wallet,
): Promise<{ baseFeePerGas: bigint; maxPriorityFeePerGas: bigint }> {
  const { baseFeePerGas } = await l1.getBlock({ includeTransactions: false });
  return { baseFeePerGas: baseFeePerGas ?? 0n, maxPriorityFeePerGas: await l1.estimateMaxPriorityFeePerGas() };
}

/** Finds what a call returned when it reverted. Clients can wrap the errors of the RPC, so viem does not always find it. */
export function findRevertData(error: unknown): Hex | undefined {
  if (!(error instanceof Error)) {
    return undefined;
  }
  return 'data' in error && isHex(error.data) ? error.data : findRevertData(error.cause);
}

/** Names the error with which the contracts rejected a call, or says what failed if they did not. */
export function describeRevert(error: unknown): string {
  const data = findRevertData(error);
  if (!data) {
    return describeErrorWithoutUrls(error);
  }
  try {
    return decodeErrorResult({ abi: [...OutboxAbi, ...RELAY_ERRORS_ABI], data }).errorName;
  } catch {
    return data === '0x' ? 'no reason' : `error ${data.slice(0, MAX_REVERT_DATA_LENGTH)}`;
  }
}

/** Signs a transaction with a key that the caller has. */
export async function signTransaction(
  account: LocalAccount,
  transaction: PreparedTransaction,
): Promise<{ txHash: Hex; signedTransaction: TransactionSerialized }> {
  const signed = await account.signTransaction({ ...transaction, type: 'eip1559' });
  const signedTransaction = signed as TransactionSerialized;
  return { txHash: keccak256(signedTransaction), signedTransaction };
}

/** Has the wallet of an account sign and send a transaction. */
export async function sendWithWallet(
  l1: RelayL1Wallet,
  account: Account,
  { chainId: _chainId, ...transaction }: PreparedTransaction,
): Promise<Hex> {
  if (!l1.sendTransaction) {
    throw new RelayClientError('no_l1_account', 'The L1 client has an account, but no wallet actions to send with it.');
  }
  return await l1.sendTransaction({ ...transaction, account, chain: null });
}

/** Sends a signed transaction, unless the RPC has it. If the RPC fails, it can have accepted it anyway. */
export async function broadcast(l1: RelayL1Wallet, signedTransaction: TransactionSerialized): Promise<void> {
  const hash = keccak256(signedTransaction);
  if (await hasTransaction(l1, hash)) {
    return;
  }
  try {
    await l1.sendRawTransaction({ serializedTransaction: signedTransaction });
  } catch (err) {
    if (!(await hasTransaction(l1, hash))) {
      throw err;
    }
  }
}

/** Sends a call that anyone can send, and waits until a block has it. Fails if it reverts. */
export async function sendCall(l1: RelayL1Wallet, call: UnsignedL1Call): Promise<TransactionReceipt> {
  const account = requireL1Account(l1);
  const transaction = await prepareTransaction(l1, account, call);
  let hash: Hex;
  if (isLocalAccount(account)) {
    const { txHash, signedTransaction } = await signTransaction(account, transaction);
    await broadcast(l1, signedTransaction);
    hash = txHash;
  } else {
    hash = await sendWithWallet(l1, account, transaction);
  }
  const receipt = await l1.waitForTransactionReceipt({ hash, timeout: INCLUSION_TIMEOUT_MS });
  if (receipt.status !== 'success') {
    throw new Error(`L1 transaction ${receipt.transactionHash} to ${call.to} reverted`);
  }
  return receipt;
}

/** Returns a transaction, or undefined if the RPC says that it does not have it. */
export async function findTransaction(l1: RelayL1Wallet, hash: Hex): Promise<Transaction | undefined> {
  try {
    return await l1.getTransaction({ hash });
  } catch (err) {
    if (err instanceof TransactionNotFoundError) {
      return undefined;
    }
    throw err;
  }
}

/** Whether the RPC gives a transaction. If it fails, it does not. */
async function hasTransaction(l1: RelayL1Wallet, hash: Hex): Promise<boolean> {
  try {
    return (await findTransaction(l1, hash)) !== undefined;
  } catch {
    return false;
  }
}
