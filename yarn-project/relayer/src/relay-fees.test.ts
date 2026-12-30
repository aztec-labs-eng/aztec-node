import type { L1Attempt } from '@aztec-labs/ethereum/l1-attempts';
import { EthAddress } from '@aztec-labs/foundation/eth-address';

import { computeNextBaseFee } from './l1-state.js';
import {
  computeExecutionFees,
  computeFeesAfterProof,
  computeHighestBaseFee,
  computeRelayFees,
  computeSettlementFees,
  getReplaceableAttempts,
} from './relay-fees.js';

describe('computeRelayFees', () => {
  const makeInputs = (maxFeePerGas = 1_000_000n, priorityFee = 1000n) => ({ priorityFee, maxFeePerGas });

  it('pays the next base fee and the priority fee, without a margin for later blocks', () => {
    expect(computeRelayFees(makeInputs(), 20_000n, [])).toEqual({ maxFeePerGas: 21_000n, maxPriorityFeePerGas: 1000n });
  });

  it('gives up priority to stay within the limit of the operator', () => {
    const fees = computeRelayFees(makeInputs(20_300n), 20_000n, []);
    expect(fees.maxFeePerGas).toEqual(20_300n);
  });

  it('rejects a base fee above the limit of the operator', () => {
    expect(() => computeRelayFees(makeInputs(19_999n), 20_000n, [])).toThrow(/L1_GAS_PRICE_MAX/);
  });

  it('pays at least 10% more than each transaction that it replaces, in both fees', () => {
    const replaced = [
      { maxFeePerGas: 100_000n, maxPriorityFeePerGas: 10n },
      { maxFeePerGas: 50_000n, maxPriorityFeePerGas: 2000n },
    ];
    const fees = computeRelayFees(makeInputs(), 20_000n, replaced);
    expect(fees.maxFeePerGas).toBeGreaterThanOrEqual(110_000n);
    expect(fees.maxPriorityFeePerGas).toBeGreaterThanOrEqual(2200n);
  });

  it('does not refuse for good to replace a transaction that paid close to the limit, which may be gone', () => {
    const replaced = [{ maxFeePerGas: 100_000n, maxPriorityFeePerGas: 1000n }];
    const fees = computeRelayFees(makeInputs(105_000n), 20_000n, replaced);
    expect(fees).toEqual({ maxFeePerGas: 105_000n, maxPriorityFeePerGas: 1100n });
  });
});

describe('computeExecutionFees and computeSettlementFees', () => {
  const market = {
    executionPriorityFee: 2_500_000n,
    settlementPriorityFee: 2n,
    maxFeePerGas: 10_000_000n,
  };

  it('bids executionPriorityFee for executions and settlementPriorityFee for settlements', () => {
    expect(computeExecutionFees(market, 1_000_000n, [])).toEqual({
      maxFeePerGas: 3_500_000n,
      maxPriorityFeePerGas: 2_500_000n,
    });
    expect(computeSettlementFees(market, 1_000_000n, [], 5_000_000n)).toEqual({
      maxFeePerGas: 1_000_002n,
      maxPriorityFeePerGas: 2n,
    });
  });

  it('respects the lower of operator total cap and settlement max gas price', () => {
    expect(computeSettlementFees(market, 1_000_000n, [], 1_000_001n)).toEqual({
      maxFeePerGas: 1_000_001n,
      maxPriorityFeePerGas: 2n,
    });
  });
});

describe('computeFeesAfterProof', () => {
  const market = { executionPriorityFee: 1000n, settlementPriorityFee: 2n, maxFeePerGas: 1_000_000n };

  it.each([1n, 500n, 1000n, 5000n])('always offers less than a proof with a priority fee of %s', proofFee => {
    const { maxPriorityFeePerGas } = computeFeesAfterProof(market, 20_000n, { maxPriorityFeePerGas: proofFee }, []);
    expect(maxPriorityFeePerGas).toBeLessThan(proofFee);
    expect(maxPriorityFeePerGas).toBeLessThanOrEqual(market.executionPriorityFee);
  });

  it('cannot follow a proof that offers nothing, nor replace a transaction that offered as much as the proof', () => {
    expect(() => computeFeesAfterProof(market, 20_000n, { maxPriorityFeePerGas: 0n }, [])).toThrow(/priority/);
    const replaced = [{ maxFeePerGas: 21_000n, maxPriorityFeePerGas: 1000n }];
    expect(() => computeFeesAfterProof(market, 20_000n, { maxPriorityFeePerGas: 1000n }, replaced)).toThrow(/priority/);
  });
});

describe('computeHighestBaseFee', () => {
  it('is enough for a block after others that are full', () => {
    const block = { gasLimit: 60_000_000n, gasUsed: 60_000_000n };
    for (const baseFee of [7n, 20_001n, 333_333n]) {
      const next = computeNextBaseFee({ ...block, baseFeePerGas: baseFee });
      const last = computeNextBaseFee({ ...block, baseFeePerGas: next });
      expect(computeHighestBaseFee(baseFee, 2)).toBeGreaterThanOrEqual(last);
    }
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
