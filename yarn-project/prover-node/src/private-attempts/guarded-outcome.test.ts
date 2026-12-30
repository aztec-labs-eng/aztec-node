import type { BundledTransaction } from '@aztec-labs/ethereum/private-bundles';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type Hex, pad } from 'viem';

import { getGuardedOutcome } from './guarded-outcome.js';

type State = BundledTransaction['state'];

describe('getGuardedOutcome', () => {
  const [blockA, blockB]: Hex[] = [pad('0x0a'), pad('0x0b')];
  const pending: State = { type: 'pending' };
  const minedIn = (blockHash: Hex, status: 'success' | 'reverted' = 'success', blockNumber = 1n): State => ({
    type: 'mined',
    irreversible: false,
    blockHash,
    blockNumber,
    status,
    cost: 1n,
  });
  const replaced = (irreversible: boolean): State => ({
    type: 'replaced',
    irreversible,
    blockNumber: 1n,
    blockHash: blockA,
  });

  /** @param states - Of the proof, the exit and the check. */
  const getOutcome = (states: State[], isAnother = false) => {
    const roles = ['proof', 'exit', 'check'] as const;
    const transactions = states.map(
      (state, i): BundledTransaction => ({
        role: roles[i],
        hash: pad(`0x${i + 1}`, { size: 32 }),
        sender: EthAddress.fromNumber(i + 1),
        nonce: i,
        gasLimit: 1n,
        maxFeePerGas: 1n,
        maxPriorityFeePerGas: 1n,
        maxSpend: 1n,
        state,
      }),
    );
    return getGuardedOutcome({ transactions }, () => isAnother);
  };

  it.each<[string, State[], string]>([
    ['nothing', [pending, pending, pending], 'none'],
    ['all of it', [minedIn(blockA), minedIn(blockA), minedIn(blockA)], 'whole'],
    ['all but an exit that was left out', [minedIn(blockA), pending, minedIn(blockA)], 'whole'],
    ['all, with an exit that failed', [minedIn(blockA), minedIn(blockA, 'reverted'), minedIn(blockA)], 'whole'],
    ['the proof alone', [minedIn(blockA), pending, pending], 'split'],
    ['the proof, and something else after it', [minedIn(blockA), pending, replaced(true)], 'split'],
    ['a proof that failed', [minedIn(blockA, 'reverted'), pending, pending], 'split'],
    ['a check that failed', [minedIn(blockA), minedIn(blockA), minedIn(blockA, 'reverted')], 'split'],
    ['a check without the proof', [replaced(true), pending, minedIn(blockA)], 'split'],
    ['an exit alone', [pending, minedIn(blockA), pending], 'split'],
    ['an exit after something else than the proof', [replaced(true), minedIn(blockA), pending], 'split'],
    ['the same request executed by another transaction', [minedIn(blockA), replaced(true), minedIn(blockA)], 'whole'],
    ['an exit in a later block', [minedIn(blockA), minedIn(blockB), minedIn(blockA)], 'split'],
    ['something else for good', [replaced(true), pending, replaced(true)], 'none'],
    ['something that is not known, in place of the proof', [replaced(false), pending, pending], 'unknown'],
    ['a proof, and something not known after it', [minedIn(blockA), minedIn(blockA), replaced(false)], 'unknown'],
  ])('knows that L1 has %s', (_, states, expected) => {
    expect(getOutcome(states).type).toEqual(expected);
  });

  it('knows that nothing of it was mined once another known transaction has its nonce', () => {
    expect(getOutcome([replaced(false), pending, pending], true).type).toEqual('none');
  });

  it('says which transaction shows a split, and in which block', () => {
    const later = minedIn(blockB, 'success', 2n);
    const sightings: [State[], number, bigint][] = [
      [[minedIn(blockA), later, minedIn(blockA)], 2, 2n],
      [[later, pending, pending], 1, 2n],
      [[minedIn(blockA), pending, minedIn(blockA, 'reverted')], 3, 1n],
    ];
    for (const [states, position, blockNumber] of sightings) {
      const hash = pad(`0x${position}`, { size: 32 });
      expect(getOutcome(states)).toMatchObject({ type: 'split', hash, blockNumber });
    }
  });
});
