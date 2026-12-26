import type { ViemClient } from '@aztec-labs/ethereum/types';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { RelayDeployerAbi, RelayVaultAbi } from '@aztec-labs/l1-contracts.js';
import { RELAY_DEPLOYMENTS, type RelayManifest, computeRelayContractAddresses } from '@aztec-labs/relay-lib';

import { isWrongContractError, parseLedger, readVaultBindings } from './bindings.js';
import { RelayDeploymentError } from './errors.js';
import { hasCode } from './network.js';
import { findOxideAdapter, makeLedgerInstance } from './prepare.js';
import { readInRanges } from './ranges.js';
import type { RelayRelease } from './release.js';

/**
 * Makes the manifest of a deployment from what is on L1, given its vault. **Its values are only as good as the vault**:
 * they say what it was deployed for, not whether that is right. It does not have the proof forwarder.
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

  const latest = await client.getBlockNumber({ cacheTime: 0 });
  // Anyone can emit this event, so it only counts if the contract that did it creates this vault.
  const deployments = await readInRanges(fromBlock, latest, range =>
    client.getContractEvents({
      ...range,
      abi: RelayDeployerAbi,
      eventName: 'RelayDeployed',
      args: { vault: vault.toString() },
      strict: true,
    }),
  );
  for (const { address, transactionHash, blockNumber } of deployments) {
    const transaction = await client.getTransaction({ hash: transactionHash });
    const account = EthAddress.fromString(transaction.from);
    const predicted = computeRelayContractAddresses(account, transaction.nonce);
    if (!predicted.deployer.equals(EthAddress.fromString(address)) || !predicted.vault.equals(vault)) {
      continue;
    }
    const executors = await readInRanges(blockNumber, latest, range =>
      client.getContractEvents({
        ...range,
        address: vault.toString(),
        abi: RelayVaultAbi,
        eventName: 'ExecutionAuthorityRegistered',
        strict: true,
      }),
    );
    const oxideAdapter = await findOxideAdapter(client);
    return {
      release,
      l1ChainId: await client.getChainId(),
      rollup: EthAddress.fromString(bindings.rollup),
      rollupVersion: Number(bindings.version),
      governance: EthAddress.fromString(bindings.governance),
      account,
      nonce: transaction.nonce,
      preparedAtBlock: Number(blockNumber) - 1,
      transaction: { hash: transactionHash, blockNumber: Number(blockNumber) },
      deployer: predicted.deployer,
      vault,
      executors: [
        { authorityId: 0, address: predicted.executor },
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
  throw new RelayDeploymentError(
    'not_deployed',
    `Did not find the deployment of ${vault} from L1 block ${fromBlock} on. It was before, or an account did not send it ` +
      `by itself, with RelayDeployer.`,
  );
}

/** Finds a vault among the known deployments. */
export function findKnownDeployment(
  l1ChainId: number,
  vault: EthAddress,
  deployments: readonly RelayManifest[] = RELAY_DEPLOYMENTS,
): RelayManifest | undefined {
  return deployments.find(entry => entry.l1ChainId === l1ChainId && entry.vault.equals(vault));
}
