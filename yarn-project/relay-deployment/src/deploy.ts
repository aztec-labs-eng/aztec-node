import type { ExtendedViemWalletClient, ViemClient } from '@aztec-labs/ethereum/types';
import { describeErrorWithoutUrls } from '@aztec-labs/ethereum/utils';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { Logger } from '@aztec-labs/foundation/log';
import { sleep } from '@aztec-labs/foundation/sleep';
import { Timer } from '@aztec-labs/foundation/timer';
import { RelayDeployerAbi, RelayDeployerBytecode } from '@aztec-labs/l1-contracts.js';
import {
  type RelayDeploymentTransaction,
  type RelayManifest,
  assertLedgerAddress,
  assertRelayManifest,
} from '@aztec-labs/relay-lib';
import { type Hex, type Log, encodeDeployData, parseEventLogs } from 'viem';

import { isSameHex } from './bindings.js';
import { RelayDeploymentError } from './errors.js';
import { hasCode } from './network.js';
import { assertPlainAccount, checkRollup, findOxideAdapter } from './prepare.js';
import { readInRanges } from './ranges.js';
import { type RelayRelease, assertManifestOfRelease } from './release.js';
import { signTransaction } from './transaction.js';

export const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;

/** How to wait for the transaction, and what to do meanwhile. */
export type DeployRelayOptions = {
  log?: Logger;
  /** How long to wait until the transaction is included. */
  timeoutMs?: number;
};

/** How the deployment of a manifest is on L1. */
type DeploymentState =
  | { status: 'deployed' }
  /** `isPending` if the account has sent something with the nonce of the manifest. */
  | { status: 'open'; isPending: boolean }
  /** The nonce was used, and there are no contracts. Another L1 block can still replace the one that used it. */
  | { status: 'nonce_used'; isFinal: boolean };

/**
 * Deploys the vault and its executor at the addresses of a manifest, which has to be saved before. Run it again after
 * any failure: it goes on from where it stopped. **It never deploys the contracts twice**, since every transaction that
 * it sends has the nonce of the manifest.
 * @param client - Client of the account of the manifest.
 * @returns The manifest with the transaction that deployed them. Verify it once the transaction is final, before
 * deploying the ledger.
 */
export async function deployRelayContracts(
  client: ExtendedViemWalletClient,
  manifest: RelayManifest,
  release: RelayRelease,
  { log, timeoutMs = DEFAULT_TIMEOUT_MS }: DeployRelayOptions = {},
): Promise<RelayManifest> {
  assertRelayManifest(manifest);
  await assertLedgerAddress(manifest);
  assertManifestOfRelease(manifest, release);
  await assertChain(client, manifest);
  if (!EthAddress.fromString(client.account.address).equals(manifest.account)) {
    throw new RelayDeploymentError(
      'wrong_manifest',
      `The manifest is for account ${manifest.account}, but the key is the one of ${client.account.address}.`,
    );
  }

  const state = await readState(client, manifest);
  if (state.status === 'open') {
    if (state.isPending) {
      log?.info(`Account ${manifest.account} already sent a transaction with nonce ${manifest.nonce}. Waiting for it`);
    } else {
      await sendDeployment(client, manifest, log);
    }
    await waitUntilDeployed(client, manifest, timeoutMs);
  } else if (state.status === 'nonce_used') {
    throw nonceUsedError(manifest, state.isFinal);
  }

  const transaction = await findDeploymentTransaction(client, manifest);
  if (!transaction) {
    throw new RelayDeploymentError(
      'not_deployed',
      `There is a contract at ${manifest.deployer}, but the RPC does not have the event of its deployment. Try again, ` +
        `or use another RPC.`,
    );
  }
  log?.info(`The relay contracts were deployed in L1 block ${transaction.blockNumber}`, { ...transaction });
  const oxideAdapter = manifest.oxideAdapter ?? (await findOxideAdapter(client));
  return { ...manifest, transaction, ...(oxideAdapter && { oxideAdapter }) };
}

/** Returns the creation code of the contracts of a manifest, with their arguments. */
export function encodeRelayDeployment({ rollup, ledger, governance, vault }: RelayManifest): Hex {
  return encodeDeployData({
    abi: RelayDeployerAbi,
    bytecode: RelayDeployerBytecode,
    args: [rollup.toString(), ledger.toString(), governance.toString(), vault.toString()],
  });
}

/** Finds the transaction that deployed the contracts of a manifest. */
export async function findDeploymentTransaction(
  client: ViemClient,
  { deployer, vault, executors, preparedAtBlock }: RelayManifest,
): Promise<RelayDeploymentTransaction | undefined> {
  const latest = await client.getBlockNumber({ cacheTime: 0 });
  const events = await readInRanges(BigInt(preparedAtBlock) + 1n, latest, range =>
    client.getContractEvents({
      ...range,
      address: deployer.toString(),
      abi: RelayDeployerAbi,
      eventName: 'RelayDeployed',
      args: { vault: vault.toString(), executor: executors[0].address.toString() },
      strict: true,
    }),
  );
  return events[0] && { hash: events[0].transactionHash, blockNumber: Number(events[0].blockNumber) };
}

/** Fails if the client is not for the chain of a manifest. */
export async function assertChain(client: ViemClient, { l1ChainId }: RelayManifest): Promise<void> {
  const chainId = await client.getChainId();
  if (chainId !== l1ChainId) {
    throw new RelayDeploymentError('wrong_manifest', `The manifest is for L1 chain ${l1ChainId}, not for ${chainId}.`);
  }
}

async function readState(client: ViemClient, manifest: RelayManifest): Promise<DeploymentState> {
  const latest = await client.getBlockNumber({ cacheTime: 0 });
  const { hasContracts, nonce } = await readAtBlock(client, manifest, latest);
  if (hasContracts) {
    return { status: 'deployed' };
  }
  if (nonce > manifest.nonce) {
    // An RPC can answer the nonce from the block that it is adding, and the code from the one before.
    if (await hasCode(client, manifest.deployer)) {
      return { status: 'deployed' };
    }
    const { number: finalized } = await client.getBlock({ blockTag: 'finalized', includeTransactions: false });
    const final = await readAtBlock(client, manifest, finalized);
    return { status: 'nonce_used', isFinal: !final.hasContracts && final.nonce > manifest.nonce };
  }
  if (nonce < manifest.nonce) {
    throw new RelayDeploymentError(
      'unusable_account',
      `The next nonce of account ${manifest.account} is ${nonce}, lower than ${manifest.nonce}, the one of the ` +
        `manifest. The transactions in between have to be included first.`,
    );
  }
  const pending = await client.getTransactionCount({ address: manifest.account.toString(), blockTag: 'pending' });
  return { status: 'open', isPending: pending > manifest.nonce };
}

/** Reads both values from the same block. If they were from two, a contract deployed in between would look lost. */
async function readAtBlock(client: ViemClient, { account, deployer }: RelayManifest, blockNumber: bigint) {
  const nonce = await client.getTransactionCount({ address: account.toString(), blockNumber });
  const code = await client.getCode({ address: deployer.toString(), blockNumber });
  return { nonce, hasContracts: code !== undefined && code !== '0x' };
}

function nonceUsedError({ account, nonce, deployer }: RelayManifest, isFinal: boolean): RelayDeploymentError {
  return new RelayDeploymentError(
    'nonce_used',
    `Account ${account} used nonce ${nonce}, but there is no contract at ${deployer}: the deployment failed, or the ` +
      `account sent something else. ` +
      (isFinal
        ? 'The addresses of the manifest can never be used. Prepare another one, which has other addresses.'
        : 'That is not final yet, so run this again in some minutes, and do not prepare another deployment before.'),
  );
}

async function sendDeployment(client: ExtendedViemWalletClient, manifest: RelayManifest, log?: Logger): Promise<void> {
  const { account, nonce, rollup, rollupVersion } = manifest;
  await assertPlainAccount(client, account);
  await checkRollup(client, { rollup, rollupVersion });

  const { serializedTransaction, logs, gas, maxFeePerGas } = await signTransaction(client, {
    data: encodeRelayDeployment(manifest),
    nonce,
  });
  assertDeployedAddresses(manifest, logs);
  try {
    const hash = await client.sendRawTransaction({ serializedTransaction });
    log?.info(`Sent the deployment of the relay contracts, with nonce ${nonce}`, { hash, gas, maxFeePerGas });
  } catch (err) {
    // The RPC may have accepted it even if it did not answer.
    const state = await readState(client, manifest);
    if (state.status === 'open' && !state.isPending) {
      throw new RelayDeploymentError(
        'not_included',
        `Could not send the deployment: ${describeErrorWithoutUrls(err)} Run this again to continue.`,
      );
    }
    log?.warn(`The RPC failed when it got the deployment, but it has a transaction of the account`, {
      reason: describeErrorWithoutUrls(err),
    });
  }
}

/** Fails if the contracts would have other addresses than the ones of the manifest. */
function assertDeployedAddresses({ deployer, vault, executors }: RelayManifest, logs: Log[]): void {
  const [event] = parseEventLogs({ abi: RelayDeployerAbi, eventName: 'RelayDeployed', logs });
  const actual = event && [event.address, event.args.vault, event.args.executor];
  const expected = [deployer, vault, executors[0].address].map(String);
  if (!actual?.every((address, index) => isSameHex(address, expected[index]))) {
    throw new RelayDeploymentError(
      'simulation_failed',
      `The transaction would deploy ${actual?.join(', ') ?? 'nothing'} instead of ${expected.join(', ')}.`,
    );
  }
}

async function waitUntilDeployed(client: ViemClient, manifest: RelayManifest, timeoutMs: number): Promise<void> {
  const timer = new Timer();
  let lastError: unknown;
  while (timer.ms() < timeoutMs) {
    let state: DeploymentState | undefined;
    try {
      state = await readState(client, manifest);
    } catch (err) {
      // It has been sent, so a failure of the RPC is no reason to stop.
      lastError = err;
    }
    if (state?.status === 'deployed') {
      return;
    }
    if (state?.status === 'nonce_used') {
      throw nonceUsedError(manifest, state.isFinal);
    }
    await sleep(client.pollingInterval);
  }
  throw new RelayDeploymentError(
    'not_included',
    `The transaction with nonce ${manifest.nonce} of account ${manifest.account} is not included after ` +
      `${Math.round(timeoutMs / 1000)}s${lastError ? ` (last error: ${describeErrorWithoutUrls(lastError)})` : ''}. Run ` +
      `this again to continue. Do not prepare another deployment meanwhile.`,
  );
}
