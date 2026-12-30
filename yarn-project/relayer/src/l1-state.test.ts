import { times } from '@aztec-labs/foundation/collection';

import { computeNextBaseFee, findTipFees } from './l1-state.js';

describe('computeNextBaseFee', () => {
  const block = { baseFeePerGas: 1000n, gasLimit: 60_000_000n };

  it.each([
    ['keeps it after a block with half of its gas', { gasUsed: 30_000_000n }, 1000n],
    ['raises it by an eighth after a full block', { gasUsed: 60_000_000n }, 1125n],
    ['lowers it by an eighth after an empty block', { gasUsed: 0n }, 875n],
    ['raises it by at least 1 wei', { baseFeePerGas: 7n, gasUsed: 30_000_001n }, 8n],
  ])('%s', (_name, overrides, expected) => {
    expect(computeNextBaseFee({ ...block, ...overrides })).toEqual(expected);
  });
});

describe('findTipFees', () => {
  const policies = [
    { effectiveAt: 0, bps: 0 },
    { effectiveAt: 300, bps: 500 },
    { effectiveAt: 301, bps: 100 },
    { effectiveAt: 700, bps: 500 },
  ];

  it('finds the fee of each deadline with a few reads', async () => {
    let reads = 0;
    const getPolicy = (deadline: bigint) => {
      reads++;
      return Promise.resolve(policies.findLast(({ effectiveAt }) => effectiveAt <= deadline)!);
    };
    const deadlines = times(1000, i => BigInt((i * 7) % 1000));
    const fees = await findTipFees([...deadlines, 5n], getPolicy);
    const getFee = (deadline: number) => (deadline < 300 ? 0 : deadline === 300 ? 500 : deadline < 700 ? 100 : 500);
    expect(fees).toEqual(new Map(deadlines.map(deadline => [deadline, getFee(Number(deadline))])));
    expect(reads).toBeLessThan(100);
    await expect(findTipFees([], getPolicy)).resolves.toEqual(new Map());
    await expect(findTipFees([300n], getPolicy)).resolves.toEqual(new Map([[300n, 500]]));
  });
});
