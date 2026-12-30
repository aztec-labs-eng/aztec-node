import { getMaxL1TxGasLimit, isAmsterdamBlock } from '@aztec-labs/ethereum/l1-tx-utils';
import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';
import { describeErrorWithoutUrls } from '@aztec-labs/ethereum/utils';
import type { Logger } from '@aztec-labs/foundation/log';
import { sleep } from '@aztec-labs/foundation/sleep';
import { Timer } from '@aztec-labs/foundation/timer';
import { type Address, type Hex, type Log, type TransactionSerializedEIP1559, formatEther, keccak256 } from 'viem';

import { RelayDeploymentError } from './errors.js';

/** Share of the simulated gas that the limit has on top, in percent. */
const GAS_MARGIN_PERCENT = 15n;

type TransactionRequest = {
  to: Address;
  data: Hex;
  nonce: number;
};

/** A transaction that works in a simulation, ready to be sent. */
export type SignedTransaction = {
  serializedTransaction: TransactionSerializedEIP1559;
  gas: bigint;
  maxFeePerGas: bigint;
  /** What it emits in the simulation. */
  logs: Log[];
};

/**
 * Simulates and signs a transaction. It does not use the gas estimates of the RPC, since some limit their gas, and the
 * rules of Amsterdam charge several times more for code than those before it. Nothing here logs the errors of viem, which
 * have the URL of the RPC.
 * @param baseFeeMargin - How many times the base fee of the last block it can pay. Nothing replaces the transaction with a
 * higher fee later, so this leaves room for the base fee to rise.
 */
export async function signTransaction(
  client: ExtendedViemWalletClient,
  request: TransactionRequest,
  baseFeeMargin = 2n,
): Promise<SignedTransaction> {
  const block = await client.getBlock({ includeTransactions: false });
  const maxForFork = getMaxL1TxGasLimit(isAmsterdamBlock(block));
  const maxGas = block.gasLimit < maxForFork ? block.gasLimit : maxForFork;
  const { gasUsed } = await simulate(client, request, maxGas);
  const withMargin = (gasUsed * (100n + GAS_MARGIN_PERCENT)) / 100n;
  const gas = withMargin < maxGas ? withMargin : maxGas;
  const { logs } = await simulate(client, request, gas);

  const { maxPriorityFeePerGas } = await client.estimateFeesPerGas();
  const maxFeePerGas = baseFeeMargin * (block.baseFeePerGas ?? 0n) + maxPriorityFeePerGas;
  const { address } = client.account;
  const balance = await client.getBalance({ address });
  if (balance < gas * maxFeePerGas) {
    throw new RelayDeploymentError(
      'insufficient_funds',
      `Account ${address} has ${formatEther(balance)} ETH, and the transaction can take ${formatEther(gas * maxFeePerGas)}.`,
    );
  }

  const serializedTransaction = await client.signTransaction({
    ...request,
    type: 'eip1559',
    gas,
    maxFeePerGas,
    maxPriorityFeePerGas,
  });
  return { serializedTransaction, gas, maxFeePerGas, logs };
}

/**
 * Waits until everything that an account sent is in a block, since one of its transactions can be the deployment, from a
 * run that stopped. Look for the contract again after it, before sending anything.
 * @param name - What is deployed, for messages.
 * @param isDeployed - Whether there is nothing left to wait for, no matter which transactions there are.
 * @returns Whether it had to wait.
 */
export async function waitForPendingTransactions(
  client: ExtendedViemWalletClient,
  name: string,
  isDeployed: () => Promise<boolean>,
  { log, timeoutMs }: { log?: Logger; timeoutMs: number },
): Promise<boolean> {
  if (!(await hasPendingTransactions(client))) {
    return false;
  }
  const { address } = client.account;
  log?.info(`Account ${address} has transactions that are not included yet. Waiting for them`);
  const timer = new Timer();
  let lastError: unknown;
  do {
    try {
      if ((await isDeployed()) || !(await hasPendingTransactions(client))) {
        return true;
      }
    } catch (err) {
      // A failure of the RPC is no reason to stop.
      if (err instanceof RelayDeploymentError) {
        throw err;
      }
      lastError = err;
    }
    await sleep(client.pollingInterval);
  } while (timer.ms() < timeoutMs);
  throw new RelayDeploymentError(
    'not_included',
    `The ${name} is not deployed after ${Math.round(timeoutMs / 1000)}s: account ${address} has transactions that are ` +
      `not included, and one of them can be the deployment` +
      `${lastError ? ` (last error: ${describeErrorWithoutUrls(lastError)})` : ''}. Run this again to continue. Do not ` +
      `prepare another deployment meanwhile.`,
  );
}

/** Whether the account has sent anything that is not in a block, as far as the RPC knows. */
async function hasPendingTransactions(client: ExtendedViemWalletClient): Promise<boolean> {
  const { address } = client.account;
  const included = await client.getTransactionCount({ address, blockTag: 'latest' });
  return (await client.getTransactionCount({ address, blockTag: 'pending' })) > included;
}

/**
 * Sends a signed transaction. If the RPC fails, it may have accepted it anyway, so this only fails if it does not know it.
 * @returns The hash of the transaction.
 */
export async function sendTransaction(
  client: ExtendedViemWalletClient,
  serializedTransaction: TransactionSerializedEIP1559,
): Promise<Hex> {
  const hash = keccak256(serializedTransaction);
  try {
    await client.sendRawTransaction({ serializedTransaction });
  } catch (err) {
    if (!(await client.getTransaction({ hash }).catch(() => undefined))) {
      throw new RelayDeploymentError(
        'not_included',
        `Could not send the transaction: ${describeErrorWithoutUrls(err)} Run this again to continue.`,
      );
    }
  }
  return hash;
}

async function simulate(client: ExtendedViemWalletClient, { to, data, nonce }: TransactionRequest, gas: bigint) {
  const failure = (reason: string) =>
    new RelayDeploymentError('simulation_failed', `The transaction does not work with ${gas} gas: ${reason}`);
  let call;
  try {
    const [block] = await client.simulateBlocks({
      blocks: [{ calls: [{ account: client.account.address, to, data, gas, nonce }] }],
    });
    call = block.calls[0];
  } catch (err) {
    throw failure(`${describeErrorWithoutUrls(err)}. The RPC has to support eth_simulateV1, with that gas.`);
  }
  if (call.status !== 'success') {
    throw failure(`the transaction fails with ${call.error ? describeErrorWithoutUrls(call.error) : call.data}`);
  }
  return { gasUsed: call.gasUsed, logs: call.logs ?? [] };
}
