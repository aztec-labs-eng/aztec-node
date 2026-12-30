import type { L1Attempt } from '@aztec-labs/ethereum/l1-attempts';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { RelayDeployment } from '@aztec-labs/relay-lib';
import type { Hex } from 'viem';

const EXECUTION_PREFIX = 'execute:';

/** Returns whether an attempt was for a deployment. The journal also has those for the vaults that the relayer used before. */
export function isAttemptFor(attempt: L1Attempt, { vault, rollupVersion }: RelayDeployment): boolean {
  return attempt.deployment.vault.equals(vault) && attempt.deployment.rollupVersion === rollupVersion;
}

/** Returns the key with which the journal of L1 attempts records the execution of a request. */
export function getExecutionWorkKey(id: Fr): string {
  return `${EXECUTION_PREFIX}${id}`;
}

export function isExecutionWorkKey(key: string): boolean {
  return key.startsWith(EXECUTION_PREFIX);
}

/** Returns the ID of the request that a key is for, or undefined if it is not for an execution. */
export function getExecutedRequestId(key: string): string | undefined {
  return isExecutionWorkKey(key) ? key.slice(EXECUTION_PREFIX.length) : undefined;
}

/** What the relayer sends to the vault. */
export type VaultAction = (typeof VAULT_ACTIONS)[number];

export const VAULT_ACTIONS = ['settle', 'collect'] as const;

/** Something to do in the vault, with one transaction at a time so that no two do the same. */
export type VaultTask = VaultAction | `${VaultAction}:${string}`;

/** The same for all settlements, so that no two include the same request. */
export const SETTLEMENT_TASK: VaultTask = 'settle';

export function getCollectionTask(beneficiary: EthAddress): VaultTask {
  return `collect:${beneficiary}`;
}

/**
 * Returns the key with which the journal of L1 attempts records a task. The journal ties a key to an account for good if
 * that account stops working. Each one has its own key, so that another can then do the task.
 * @param after - Hash of the last transaction of the account for the same task, if a block has it but is not final. The
 *   journal ties the key of that one to its nonce, so the next one needs its own.
 */
export function getVaultWorkKey(task: VaultTask, account: EthAddress, after?: Hex): string {
  return after ? `${task}@${account}@${after}` : `${task}@${account}`;
}

/** Returns the task of a key, or undefined if it is for something else. */
export function getVaultTask(key: string): string | undefined {
  return getVaultAction(key) && key.split('@')[0];
}

/** Returns what a key does in the vault, or undefined if it is for something else. */
export function getVaultAction(key: string): VaultAction | undefined {
  const [prefix] = key.split(/[:@]/);
  return VAULT_ACTIONS.find(action => action === prefix);
}
