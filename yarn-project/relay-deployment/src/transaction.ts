import { getMaxL1TxGasLimit, isAmsterdamBlock } from '@aztec-labs/ethereum/l1-tx-utils';
import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';
import { describeErrorWithoutUrls } from '@aztec-labs/ethereum/utils';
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
 */
export async function signTransaction(
  client: ExtendedViemWalletClient,
  request: TransactionRequest,
): Promise<SignedTransaction> {
  const block = await client.getBlock({ includeTransactions: false });
  const maxForFork = getMaxL1TxGasLimit(isAmsterdamBlock(block));
  const maxGas = block.gasLimit < maxForFork ? block.gasLimit : maxForFork;
  const { gasUsed } = await simulate(client, request, maxGas);
  const withMargin = (gasUsed * (100n + GAS_MARGIN_PERCENT)) / 100n;
  const gas = withMargin < maxGas ? withMargin : maxGas;
  const { logs } = await simulate(client, request, gas);

  const { maxPriorityFeePerGas } = await client.estimateFeesPerGas();
  // Nothing replaces the transaction with a higher fee later, so leave room for the base fee to rise.
  const maxFeePerGas = 2n * (block.baseFeePerGas ?? 0n) + maxPriorityFeePerGas;
  const { address } = client.account;
  const balance = await client.getBalance({ address });
  if (balance < gas * maxFeePerGas) {
    throw new RelayDeploymentError(
      'insufficient_funds',
      `Account ${address} has ${formatEther(balance)} ETH, and the deployment can take ${formatEther(gas * maxFeePerGas)}.`,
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
        `Could not send the deployment: ${describeErrorWithoutUrls(err)} Run this again to continue.`,
      );
    }
  }
  return hash;
}

async function simulate(client: ExtendedViemWalletClient, { to, data, nonce }: TransactionRequest, gas: bigint) {
  const failure = (reason: string) =>
    new RelayDeploymentError('simulation_failed', `The deployment does not work with ${gas} gas: ${reason}`);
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
