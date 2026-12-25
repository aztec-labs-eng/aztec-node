import type { L1Attempt } from '@aztec-labs/ethereum/l1-attempts';
import { EthAddress } from '@aztec-labs/foundation/eth-address';

import { computeRelayFees, getReplaceableAttempts } from './relay-fees.js';

describe('computeRelayFees', () => {
  const makeMarket = (maxFeePerGas = 1_000_000n) => ({
    fees: { maxFeePerGas: 500_000n, maxPriorityFeePerGas: 1000n },
    maxFeePerGas,
  });

  it('pays the next base fee and the priority fee, without a margin for later blocks', () => {
    expect(computeRelayFees(makeMarket(), 20_000n, [])).toEqual({ maxFeePerGas: 21_000n, maxPriorityFeePerGas: 1000n });
  });

  it('gives up priority to stay within the limit of the operator', () => {
    const fees = computeRelayFees(makeMarket(20_300n), 20_000n, []);
    expect(fees.maxFeePerGas).toEqual(20_300n);
  });

  it('rejects a base fee above the limit of the operator', () => {
    expect(() => computeRelayFees(makeMarket(19_999n), 20_000n, [])).toThrow(/L1_GAS_PRICE_MAX/);
  });

  it('pays at least 10% more than each transaction that it replaces, in both fees', () => {
    const replaced = [
      { maxFeePerGas: 100_000n, maxPriorityFeePerGas: 10n },
      { maxFeePerGas: 50_000n, maxPriorityFeePerGas: 2000n },
    ];
    const fees = computeRelayFees(makeMarket(), 20_000n, replaced);
    expect(fees.maxFeePerGas).toBeGreaterThanOrEqual(110_000n);
    expect(fees.maxPriorityFeePerGas).toBeGreaterThanOrEqual(2200n);
  });

  it('does not refuse for good to replace a transaction that paid close to the limit, which may be gone', () => {
    const replaced = [{ maxFeePerGas: 100_000n, maxPriorityFeePerGas: 1000n }];
    const fees = computeRelayFees(makeMarket(105_000n), 20_000n, replaced);
    expect(fees).toEqual({ maxFeePerGas: 105_000n, maxPriorityFeePerGas: 1100n });
  });
});

describe('getReplaceableAttempts', () => {
  const account = EthAddress.random();
  const makeAttempt = (overrides: Partial<L1Attempt> = {}) =>
    ({
      sender: account,
      state: { type: 'missed' },
      route: { type: 'ordinary', kind: 'initial' },
      target: { blockNumber: 100n },
      ...overrides,
    }) as L1Attempt;

  it('finds what the mempool can still have from the account', () => {
    const attempt = makeAttempt();
    const others = [
      makeAttempt({ sender: EthAddress.random() }),
      makeAttempt({ route: { type: 'private' } as L1Attempt['route'] }),
      makeAttempt({ state: { type: 'live' } as L1Attempt['state'] }),
    ];
    expect(getReplaceableAttempts([attempt, ...others], account, 101n)).toEqual([attempt]);
    expect(getReplaceableAttempts([attempt], account, 100_000n)).toEqual([]);
  });
});
