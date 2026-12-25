import { computeNextBaseFee } from './l1-state.js';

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
