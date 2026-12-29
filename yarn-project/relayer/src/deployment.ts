import type { L1ContractAddresses } from '@aztec-labs/ethereum/l1-contract-addresses';
import type { ViemPublicClient } from '@aztec-labs/ethereum/types';
import { compactArray } from '@aztec-labs/foundation/collection';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { Logger } from '@aztec-labs/foundation/log';
import {
  type SubmissionGuardBindings,
  type VaultBindings,
  findBindingMismatches,
  findSubmissionGuard,
  isWrongContractError,
  parseLedger,
  readVaultBindings,
} from '@aztec-labs/relay-deployment';
import { RELAY_DEPLOYMENTS, type RelayDeployment, type RelayManifest } from '@aztec-labs/relay-lib';
import type { RelayerVault } from '@aztec-labs/stdlib/interfaces/server';

/** The deployment that a node works with, which the vault of its relayer has to belong to. */
export type NodeDeployment = { l1ChainId: number; rollupVersion: number } & Pick<
  L1ContractAddresses,
  'rollupAddress' | 'inboxAddress' | 'outboxAddress' | 'feeJuiceAddress' | 'governanceAddress'
>;

/** Something on L1 keeps the relayer from working with the settings that it has, and the operator has to act. */
export class RelayDeploymentError extends Error {
  constructor(
    message: string,
    /** Whether the same settings may pass a later check, such as when a contract is not deployed yet. */
    public readonly canRecover: boolean,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'RelayDeploymentError';
  }
}

/** The vault cannot be used with this node. */
export class RelayVaultMismatchError extends RelayDeploymentError {
  constructor(message: string, { source }: RelayerVault, canRecover: boolean, options?: ErrorOptions) {
    super(
      source === 'default'
        ? `${message} It is the default of this release. Set RELAYER_VAULT_ADDRESS to use another one.`
        : `${message} Check RELAYER_VAULT_ADDRESS.`,
      canRecover,
      options,
    );
    this.name = 'RelayVaultMismatchError';
  }
}

/**
 * Checks that the vault belongs to the deployment of the node, and reads its ledger. Only warns if the vault has another
 * governance, or if other vaults are known for the same rollup.
 * @param knownDeployments - Where to look for other vaults. They are never used instead of the given one.
 * @throws RelayVaultMismatchError if it does not. Any other error means that L1 could not be read.
 */
export async function verifyRelayVault(
  client: ViemPublicClient,
  vault: RelayerVault,
  node: NodeDeployment,
  log: Logger,
  knownDeployments: readonly RelayManifest[] = RELAY_DEPLOYMENTS,
): Promise<RelayDeployment> {
  const address = vault.address.toString();
  const code = await client.getCode({ address });
  if (!code || code === '0x') {
    throw new RelayVaultMismatchError(`There is no contract at ${address} on L1 chain ${node.l1ChainId}.`, vault, true);
  }

  const bindings = await readBindings(client, vault);
  const mismatches = findBindingMismatches(bindings, {
    rollup: node.rollupAddress.toString(),
    version: BigInt(node.rollupVersion),
    inbox: node.inboxAddress.toString(),
    outbox: node.outboxAddress.toString(),
    feeAsset: node.feeJuiceAddress.toString(),
  });
  if (mismatches.length > 0) {
    const details = mismatches.map(({ name, actual, expected }) => `its ${name} is ${actual} and not ${expected}`);
    throw new RelayVaultMismatchError(
      `The vault at ${address} is for another deployment than this node's: ${details.join(', ')}.`,
      vault,
      false,
    );
  }

  const ledger = parseLedger(bindings.ledger);
  if (!ledger) {
    throw new RelayVaultMismatchError(
      `The vault at ${address} has ${bindings.ledger} as its ledger, which is not an L2 address.`,
      vault,
      false,
    );
  }

  // The vault keeps its governance forever, while the one of the node changes if governance migrates. The vault still
  // works then, and can hold payments that are not settled.
  if (!EthAddress.fromString(bindings.governance).equals(node.governanceAddress)) {
    log.warn(
      `The governance of the vault at ${address} is ${bindings.governance}, but the current one is ` +
        `${node.governanceAddress}. The governance of the vault controls which executors it accepts.`,
    );
  }

  const others = knownDeployments.filter(
    ({ l1ChainId, rollup, rollupVersion, vault: other }) =>
      l1ChainId === node.l1ChainId &&
      rollup.equals(node.rollupAddress) &&
      rollupVersion === node.rollupVersion &&
      !other.equals(vault.address),
  );
  if (others.length > 0) {
    const vaults = others.map(({ vault, release }) => `${vault} of release ${release}`).join(', ');
    log.warn(
      `The relayer only works with the vault at ${address}, but there are others for the same rollup: ${vaults}. It ` +
        `does not execute or settle the requests of those.`,
    );
  }

  return { l1ChainId: node.l1ChainId, rollupVersion: node.rollupVersion, ledger, vault: vault.address };
}

/**
 * Checks that L1 has what proofs that need exits depend on: the guard for this node, and publishers without code.
 * @param guard.executor - The first executor of the vault, if it has one.
 * @param publishers - The L1 accounts of the prover. The guard refuses the ones with delegated code.
 * @throws RelayDeploymentError with everything that is missing. Any other error means that L1 could not be read.
 */
export async function verifyGuardedProofs(
  client: ViemPublicClient,
  { executor = EthAddress.ZERO, ...guard }: Omit<SubmissionGuardBindings, 'executor'> & { executor?: EthAddress },
  publishers: EthAddress[],
): Promise<void> {
  const [found, codes] = await Promise.all([
    findSubmissionGuard(client, { ...guard, executor }),
    Promise.all(publishers.map(publisher => client.getCode({ address: publisher.toString() }))),
  ]);
  const withCode = publishers.filter((_, i) => (codes[i] ?? '0x') !== '0x');
  const problems = compactArray([
    'problem' in found ? found.problem : undefined,
    withCode.length > 0
      ? `these accounts of the prover have code, such as from a delegation: ${withCode.join(', ')}`
      : undefined,
  ]);
  if (problems.length > 0) {
    throw new RelayDeploymentError(
      `RELAYER_PARTIAL_PROOFS_EXITS is 'guarded', and it cannot work: ${problems.join('; and ')}.`,
      true,
    );
  }
}

async function readBindings(client: ViemPublicClient, vault: RelayerVault): Promise<VaultBindings> {
  try {
    return await readVaultBindings(client, vault.address);
  } catch (err) {
    if (isWrongContractError(err)) {
      const message = `The contract at ${vault.address} does not answer like a relay vault.`;
      throw new RelayVaultMismatchError(message, vault, true, { cause: err });
    }
    throw err;
  }
}
