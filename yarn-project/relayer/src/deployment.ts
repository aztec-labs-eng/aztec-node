import type { L1ContractAddresses } from '@aztec-labs/ethereum/l1-contract-addresses';
import type { ViemPublicClient } from '@aztec-labs/ethereum/types';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { Logger } from '@aztec-labs/foundation/log';
import {
  type VaultBindings,
  findBindingMismatches,
  isWrongContractError,
  parseLedger,
  readVaultBindings,
} from '@aztec-labs/relay-deployment';
import type { RelayDeployment } from '@aztec-labs/relay-lib';

/** The deployment that a node works with, which the vault of its relayer has to belong to. */
export type NodeDeployment = { l1ChainId: number; rollupVersion: number } & Pick<
  L1ContractAddresses,
  'rollupAddress' | 'inboxAddress' | 'outboxAddress' | 'feeJuiceAddress' | 'governanceAddress'
>;

/** The configured vault cannot be used with this node, and the operator has to act. */
export class RelayVaultMismatchError extends Error {
  constructor(
    message: string,
    /** Whether the same address may pass a later check, such as when the vault is not deployed yet. */
    public readonly canRecover: boolean,
    options?: ErrorOptions,
  ) {
    super(`${message} Check RELAYER_VAULT_ADDRESS.`, options);
    this.name = 'RelayVaultMismatchError';
  }
}

/**
 * Checks that the vault belongs to the deployment of the node, and reads its ledger. Only warns if the vault has another
 * governance.
 * @throws RelayVaultMismatchError if it does not. Any other error means that L1 could not be read.
 */
export async function verifyRelayVault(
  client: ViemPublicClient,
  vaultAddress: EthAddress,
  node: NodeDeployment,
  log: Logger,
): Promise<RelayDeployment> {
  const address = vaultAddress.toString();
  const code = await client.getCode({ address });
  if (!code || code === '0x') {
    throw new RelayVaultMismatchError(`There is no contract at ${address} on L1 chain ${node.l1ChainId}.`, true);
  }

  const bindings = await readBindings(client, vaultAddress);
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
      false,
    );
  }

  const ledger = parseLedger(bindings.ledger);
  if (!ledger) {
    throw new RelayVaultMismatchError(
      `The vault at ${address} has ${bindings.ledger} as its ledger, which is not an L2 address.`,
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

  return { l1ChainId: node.l1ChainId, rollupVersion: node.rollupVersion, ledger, vault: vaultAddress };
}

async function readBindings(client: ViemPublicClient, vaultAddress: EthAddress): Promise<VaultBindings> {
  try {
    return await readVaultBindings(client, vaultAddress);
  } catch (err) {
    if (isWrongContractError(err)) {
      throw new RelayVaultMismatchError(`The contract at ${vaultAddress} does not answer like a relay vault.`, true, {
        cause: err,
      });
    }
    throw err;
  }
}
