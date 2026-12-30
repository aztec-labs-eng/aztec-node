import { mock } from 'jest-mock-extended';

import { type PriorityFeeL1Client, estimateRelayPriorityFees } from './priority_fee.js';

describe('relay priority fees', () => {
  const client = mock<PriorityFeeL1Client>();
  const history = (tips: bigint[]) => ({
    oldestBlock: 1n,
    baseFeePerGas: tips.map(() => 659502n),
    gasUsedRatio: tips.map(() => 0.5),
    reward: tips.map(tip => [tip]),
  });

  beforeEach(() => {
    client.estimateMaxPriorityFeePerGas.mockResolvedValue(2n);
  });

  it('uses the median including zero rewards for execution and the RPC tip for settlement', async () => {
    client.getFeeHistory.mockResolvedValue(history([0n, 0n, 0n, 0n, 10n, 20n, 30n, 40n]));
    await expect(estimateRelayPriorityFees(client)).resolves.toMatchObject({ execution: 5n, settlement: 2n });
  });

  it('uses the requested history and never bids less than the RPC tip', async () => {
    client.getFeeHistory.mockImplementation(({ blockCount, rewardPercentiles }) =>
      Promise.resolve(history(Array<bigint>(blockCount).fill(BigInt(rewardPercentiles?.[0] ?? 0)))),
    );
    await expect(estimateRelayPriorityFees(client, { percentile: 0, blockCount: 3 })).resolves.toMatchObject({
      execution: 2n,
      settlement: 2n,
    });
    await expect(estimateRelayPriorityFees(client, { percentile: 40, blockCount: 3 })).resolves.toMatchObject({
      execution: 40n,
      settlement: 2n,
    });
  });

  it('falls back to the RPC tip for unavailable or incomplete history', async () => {
    client.getFeeHistory.mockRejectedValueOnce(new Error('unsupported')).mockResolvedValueOnce(history([100n]));
    const fallback = { execution: 2n, settlement: 2n };
    await expect(estimateRelayPriorityFees(client)).resolves.toMatchObject(fallback);
    await expect(estimateRelayPriorityFees(client)).resolves.toMatchObject(fallback);
  });
});
