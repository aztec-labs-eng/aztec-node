import { DEPLOYER_ADDRESS } from '@aztec-labs/ethereum/deploy-aztec-l1-contracts';
import type { ExtendedViemWalletClient, ViemClient } from '@aztec-labs/ethereum/types';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { Logger } from '@aztec-labs/foundation/log';
import { sleep } from '@aztec-labs/foundation/sleep';
import { Timer } from '@aztec-labs/foundation/timer';
import { type Hex, concatHex } from 'viem';

import { type DeployedCode, findCodeMismatch } from './code.js';
import { RelayDeploymentError } from './errors.js';
import { hasCode } from './network.js';
import { sendTransaction, signTransaction, waitForPendingTransactions } from './transaction.js';

/** A contract whose address comes from its creation code and a salt, through the deterministic deployment proxy. */
export type ProxyDeployment = {
  /** For messages, such as `proof forwarder`. */
  name: string;
  address: EthAddress;
  salt: Hex;
  /** Creation code, with the arguments of the constructor. */
  initCode: Hex;
  /** What it has to have once it is deployed. */
  deployedCode: DeployedCode;
};

/** Deploys a contract through the deterministic deployment proxy, unless it is there already. Any account can do it. */
export async function deployThroughProxy(
  client: ExtendedViemWalletClient,
  { name, address, salt, initCode, deployedCode }: ProxyDeployment,
  { log, timeoutMs }: { log?: Logger; timeoutMs: number },
): Promise<void> {
  const isDeployed = () => hasCode(client, address);
  if (!(await isDeployed())) {
    await waitForPendingTransactions(client, name, isDeployed, { log, timeoutMs });
  }
  if (!(await isDeployed())) {
    if (!(await hasCode(client, EthAddress.fromString(DEPLOYER_ADDRESS)))) {
      throw new RelayDeploymentError(
        'not_deployed',
        `This chain does not have the deterministic deployment proxy, at ${DEPLOYER_ADDRESS}. Deploy it first.`,
      );
    }
    // The next nonce of the blocks, so that if the RPC lost an earlier transaction, only one of the two can be included.
    const nonce = await client.getTransactionCount({ address: client.account.address, blockTag: 'latest' });
    const data = concatHex([salt, initCode]);
    const { serializedTransaction } = await signTransaction(client, { to: DEPLOYER_ADDRESS, data, nonce });
    const hash = await sendTransaction(client, serializedTransaction);
    log?.info(`Sent the deployment of the ${name}`, { hash });
    await waitUntilDeployed(client, address, hash, timeoutMs);
  }
  const mismatch = findCodeMismatch(await client.getCode({ address: address.toString() }), deployedCode);
  if (mismatch) {
    throw new RelayDeploymentError(
      'not_deployed',
      `The ${name} is not at ${address}: ${mismatch}. Run this again to continue.`,
    );
  }
}

/**
 * Waits until a contract is deployed, by this transaction or by any other. It does not use the function of viem that
 * waits for a receipt, which only asks again when there is a new block, and misses the ones that come while it looks for
 * a replacement of the transaction.
 */
async function waitUntilDeployed(client: ViemClient, address: EthAddress, hash: Hex, timeoutMs: number) {
  const timer = new Timer();
  while (timer.ms() < timeoutMs) {
    // It has been sent, so a failure of the RPC is no reason to stop.
    const receipt = await client.getTransactionReceipt({ hash }).catch(() => undefined);
    if (await hasCode(client, address).catch(() => false)) {
      return;
    }
    if (receipt?.status === 'reverted') {
      throw new RelayDeploymentError('not_deployed', `The transaction ${hash} failed. Run this again to continue.`);
    }
    await sleep(client.pollingInterval);
  }
  throw new RelayDeploymentError(
    'not_included',
    `The transaction ${hash} is not included after ${Math.round(timeoutMs / 1000)}s. Run this again to continue.`,
  );
}
