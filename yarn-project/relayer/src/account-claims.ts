import { compactArray } from '@aztec-labs/foundation/collection';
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
 * Lets the calls to the vault that cannot wait have the next free account before new executions, and before those that are
 * tried again at once each time that a private endpoint accepts their transaction and no block has it. Others that missed
 * their block do not look at this, since they can only be tried again with their account and their nonce.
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
   * Whether an execution that gives way can use an account, without leaving a task that claims one with none.
   * @param free - The accounts that can sign now.
   */
  public canExecuteWith(account: EthAddress, free: EthAddress[]): boolean {
    const claims = [...this.claims.values()];
    const taken = [account, ...compactArray(claims.map(claim => claim.account))];
    const left = free.filter(other => !taken.some(address => address.equals(other)));
    const anyAccount = claims.filter(claim => !claim.account);
    return (
      claims.every(claim => !claim.account?.equals(account)) &&
      // All of these can use the same accounts, so it is enough to count them.
      anyAccount.every(({ isHeld }) => left.filter(other => !isHeld(other)).length >= anyAccount.length)
    );
  }
}
