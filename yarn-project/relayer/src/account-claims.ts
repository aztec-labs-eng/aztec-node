import type { EthAddress } from '@aztec-labs/foundation/eth-address';

import type { VaultTask } from './work-keys.js';

/** What a task needs to send its transaction. */
export type AccountClaim = {
  /** The only account that it can use, if there is one. */
  account?: EthAddress;
  /** Whether an execution that missed its block goes before the task with an account. */
  isHeld: (account: EthAddress) => boolean;
};

/**
 * Lets the calls to the vault that cannot wait have the next free account before new executions. An execution that missed
 * its block does not look at this, since it can only be tried again with its account and its nonce.
 */
export class AccountClaims {
  private readonly claims = new Map<VaultTask, AccountClaim>();
  private executions = 0;

  /** How many executions were signed since the relayer started. */
  public get executionCount(): number {
    return this.executions;
  }

  public recordExecution(): void {
    this.executions++;
  }

  public set(task: VaultTask, claim: AccountClaim): void {
    this.claims.set(task, claim);
  }

  public delete(task: VaultTask): void {
    this.claims.delete(task);
  }

  /**
   * Whether a new execution can use an account, without leaving a task that claims one with none.
   * @param free - The accounts that can sign now.
   */
  public canExecuteWith(account: EthAddress, free: EthAddress[]): boolean {
    return [...this.claims.values()].every(({ account: only, isHeld }) =>
      only ? !only.equals(account) : free.some(other => !other.equals(account) && !isHeld(other)),
    );
  }
}
