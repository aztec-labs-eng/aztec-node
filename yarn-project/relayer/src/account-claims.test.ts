import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';

import { AccountClaims } from './account-claims.js';
import { SETTLEMENT_TASK, getCollectionTask } from './work-keys.js';

describe('AccountClaims', () => {
  const [first, second, held] = [1n, 2n, 3n].map(value => EthAddress.fromField(new Fr(value)));
  const isHeld = (account: EthAddress) => account.equals(held);

  it('leaves one free account to each task that claims any', () => {
    const claims = new AccountClaims();
    expect(claims.canExecuteWith(first, [first])).toBe(true);
    claims.set(SETTLEMENT_TASK, { isHeld });
    expect(claims.canExecuteWith(first, [first])).toBe(false);
    expect(claims.canExecuteWith(first, [first, held])).toBe(false);
    expect(claims.canExecuteWith(first, [first, second])).toBe(true);
    claims.delete(SETTLEMENT_TASK);
    expect(claims.canExecuteWith(first, [first])).toBe(true);
  });

  it('does not count the same account for two tasks', () => {
    const claims = new AccountClaims();
    const collection = getCollectionTask(first);
    const third = EthAddress.fromField(new Fr(4n));
    claims.set(SETTLEMENT_TASK, { isHeld });
    claims.set(collection, { account: first, isHeld });
    expect(claims.canExecuteWith(second, [first, second])).toBe(false);
    expect(claims.canExecuteWith(second, [first, second, third])).toBe(true);
    claims.set(collection, { isHeld });
    expect(claims.canExecuteWith(second, [first, second])).toBe(false);
    expect(claims.canExecuteWith(second, [first, second, held])).toBe(false);
    expect(claims.canExecuteWith(second, [first, second, third])).toBe(true);
  });

  it('leaves the only account that a task can use', () => {
    const claims = new AccountClaims();
    claims.set(SETTLEMENT_TASK, { account: first, isHeld });
    expect(claims.canExecuteWith(first, [first, second])).toBe(false);
    expect(claims.canExecuteWith(second, [first, second])).toBe(true);
  });
});
