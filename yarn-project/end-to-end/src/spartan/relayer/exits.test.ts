import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';

import { RelayerNetworkTest, TEST_TIMEOUT_MS } from './relayer_network_test.js';

const LATENCY_TIP = 5n * 10n ** 18n;

// Requests that wait for a proof, or pay for one. Operator b proves for the tips of the apps that it accepts, and another
// prover of the network can always be faster, which is not a failure.
// Runs against relayers that are deployed already, with the environment that config.ts describes.
describe('exits and tips for proofs', () => {
  jest.setTimeout(TEST_TIMEOUT_MS);

  let t: RelayerNetworkTest;

  beforeAll(async () => {
    t = await RelayerNetworkTest.open();
  });

  afterAll(() => t?.close());

  it('executes an exit once the network proves its epoch', async () => {
    const { outcome, times } = await t.run({ scenario: 'exit' });
    expect(outcome).toMatchObject({ execution: 'executed', executedBy: 'a' });
    expect(times.executed).toBeGreaterThanOrEqual(times.proven!);
  });

  it('proves and executes an exit with the same operator', async () => {
    const report = await t.run({ scenario: 'exit', app: 'combined', latencyTip: LATENCY_TIP });
    expect(report.outcome).toMatchObject({ execution: 'executed', executedBy: 'b' });
    t.expectTipPaid(report);
  });

  it('proves an exit with one operator, and executes it with the other', async () => {
    const report = await t.run({ scenario: 'exit', app: 'split', latencyTip: LATENCY_TIP });
    expect(report.outcome).toMatchObject({ execution: 'executed', executedBy: 'a' });
    t.expectTipPaid(report);
  });

  it('pays for a proof without any call', async () => {
    const report = await t.run({ scenario: 'proof', latencyTip: LATENCY_TIP });
    expect(report.outcome.execution).toBe('no-call');
    expect(report.transactions.executions).toEqual([]);
    t.expectTipPaid(report);
  });

  it('executes and pays once if both operators want an exit', async () => {
    const report = await t.run({ scenario: 'exit', app: 'competition', latencyTip: LATENCY_TIP });
    expect(report.outcome.execution).toBe('executed');
    expect(['a', 'b']).toContain(report.outcome.executedBy);
    expect(report.transactions.executions).toHaveLength(1);
    t.expectTipPaid(report);
  });
});
