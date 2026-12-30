import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';

import { RelayerNetworkTest, TEST_TIMEOUT_MS } from './relayer_network_test.js';

const AZTEC = 10n ** 18n;

// Requests that relayers can execute as soon as L1 has their checkpoint, all of apps that only operator a accepts.
// Runs against relayers that are deployed already, with the environment that config.ts describes.
describe('calls that wait for no proof', () => {
  jest.setTimeout(TEST_TIMEOUT_MS);

  let t: RelayerNetworkTest;

  beforeAll(async () => {
    t = await RelayerNetworkTest.open();
  });

  afterAll(() => t?.close());

  it('executes a vanilla call before its epoch is proven', async () => {
    const { outcome, times } = await t.run({ scenario: 'vanilla' });
    expect(outcome).toMatchObject({ execution: 'executed', executedBy: 'a' });
    expect(times.executed).toBeGreaterThanOrEqual(times.checkpointed!);
    expect(times.executed).toBeLessThan(times.proven ?? Infinity);
  });

  it('does not execute a sweep before its deposit', async () => {
    const depositDelayS = 5 * 60;
    const { outcome, times } = await t.run({ scenario: 'sweep', depositDelayS });
    expect(outcome).toMatchObject({ execution: 'executed', executedBy: 'a' });
    expect(times.executed).toBeGreaterThanOrEqual(times.checkpointed! + depositDelayS);
  });

  it.each([
    ['http', 'ok'],
    ['http', 'delay-3000'],
    ['http', 'fail-2'],
    ['resolver', 'ok'],
    ['resolver', 'fail-2'],
  ] as const)('executes a call whose arguments come from the server: %s, %s', async (scenario, serverScenario) => {
    const { outcome } = await t.run({ scenario, serverScenario });
    expect(outcome).toMatchObject({ execution: 'executed', executedBy: 'a' });
  });

  it('finishes a withdrawal of the ledger', async () => {
    const { outcome, balances } = await t.run({ scenario: 'withdrawal', amount: AZTEC });
    expect(outcome).toMatchObject({ execution: 'executed', executedBy: 'a' });
    expect(balances.recovery.change).toBeGreaterThanOrEqual(AZTEC);
  });
});
