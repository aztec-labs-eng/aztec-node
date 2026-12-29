import type { ViemClient } from '@aztec-labs/ethereum/types';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { RelayVaultAbi } from '@aztec-labs/l1-contracts.js';
import {
  RELAY_DEPLOYMENTS,
  RELAY_FACTORY_CODE_HASH,
  RELAY_FACTORY_KINDS,
  type RelayManifest,
  computeRelayContractAddresses,
  computeRelayFactoryAddress,
} from '@aztec-labs/relay-lib';
import { readInRanges } from '@aztec-labs/relay-lib/client';

import { isWrongContractError, parseLedger, readVaultBindings } from './bindings.js';
import { findDeploymentTransaction } from './deploy.js';
import { RelayDeploymentError } from './errors.js';
import { getDeploymentCount, hasCode } from './network.js';
import { findOxideAdapter, makeLedgerInstance } from './prepare.js';
import type { RelayRelease } from './release.js';

/**
 * Makes the manifest of a deployment from what is on L1, given its vault. **Its values are only as good as the vault**:
 * they say what it was deployed for, not whether that is right, and anyone can deploy one for anything with the same
 * factories. It does not have the proof forwarder.
 * @param fromBlock - Any L1 block before the deployment.
 */
export async function readRelayDeployment(
  client: ViemClient,
  vault: EthAddress,
  { release, ledgerClassId }: RelayRelease,
  fromBlock: bigint,
): Promise<RelayManifest> {
  const notAVault = (reason: string) =>
    new RelayDeploymentError('not_deployed', `There is no vault at ${vault}: ${reason}.`);
  if (!(await hasCode(client, vault))) {
    throw notAVault('it has no code');
  }
  const bindings = await readVaultBindings(client, vault).catch(err => {
    throw isWrongContractError(err) ? notAVault('the contract does not have the functions of a vault') : err;
  });
  const ledger = parseLedger(bindings.ledger);
  if (!ledger) {
    throw notAVault(`its ledger is ${bindings.ledger}, which is not an L2 address`);
  }

  const origin = await findOrigin(client, vault);
  if (!origin) {
    throw new RelayDeploymentError(
      'not_deployed',
      `No factory of this release deployed ${vault}. If another release did, use that one.`,
    );
  }
  const preparedAtBlock = Math.max(Number(fromBlock) - 1, 0);
  const transaction = await findDeploymentTransaction(client, { ...origin, vault, preparedAtBlock });
  if (!transaction) {
    throw new RelayDeploymentError(
      'not_deployed',
      `Did not find the deployment of ${vault} from L1 block ${fromBlock} on. It was before.`,
    );
  }

  const latest = await client.getBlockNumber({ cacheTime: 0 });
  const executors = await readInRanges(BigInt(transaction.blockNumber), latest, range =>
    client.getContractEvents({
      ...range,
      address: vault.toString(),
      abi: RelayVaultAbi,
      eventName: 'ExecutionAuthorityRegistered',
      strict: true,
    }),
  );
  const oxideAdapter = await findOxideAdapter(client);
  const { executor, ...factory } = origin;
  return {
    release,
    l1ChainId: await client.getChainId(),
    rollup: EthAddress.fromString(bindings.rollup),
    rollupVersion: Number(bindings.version),
    governance: EthAddress.fromString(bindings.governance),
    ...factory,
    factoryCodeHash: RELAY_FACTORY_CODE_HASH,
    preparedAtBlock: transaction.blockNumber - 1,
    transaction,
    vault,
    executors: [
      { authorityId: 0, address: executor },
      ...executors
        .filter(({ args }) => args.id !== 0)
        .map(({ args }) => ({ authorityId: args.id, address: EthAddress.fromString(args.executor) }))
        .sort((a, b) => a.authorityId - b.authorityId),
    ],
    ...(oxideAdapter && { oxideAdapter }),
    ledger,
    ledgerInstance: makeLedgerInstance(vault, ledgerClassId),
  };
}

/**
 * Finds which factory of this release deployed a vault, and when, from the addresses of all that it deployed. An event
 * would not prove it, since any contract can emit it.
 */
async function findOrigin(client: ViemClient, vault: EthAddress) {
  for (const factoryKind of RELAY_FACTORY_KINDS) {
    const factory = computeRelayFactoryAddress(factoryKind);
    const count = await getDeploymentCount(client, factory);
    for (let deploymentIndex = 0; deploymentIndex < count; deploymentIndex++) {
      const predicted = computeRelayContractAddresses(factory, deploymentIndex);
      if (predicted.vault.equals(vault)) {
        return { factoryKind, factory, deploymentIndex, executor: predicted.executor };
      }
    }
  }
  return undefined;
}

/** Finds a vault among the known deployments. */
export function findKnownDeployment(
  l1ChainId: number,
  vault: EthAddress,
  deployments: readonly RelayManifest[] = RELAY_DEPLOYMENTS,
): RelayManifest | undefined {
  return deployments.find(entry => entry.l1ChainId === l1ChainId && entry.vault.equals(vault));
}
