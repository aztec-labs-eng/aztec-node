import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';

import { RelayerNetworkTest, TEST_TIMEOUT_MS } from './relayer_network_test.js';

/** Longer than relayers need to see a request, and to find that they cannot execute it. */
const WINDOW_S = 20 * 60;

// Requests that no relayer can execute, whose AZTEC goes back to their apps. Run these before any other, since the limits
// on what a relayer accepts are what keeps its funds safe.
// Runs against relayers that are deployed already, with the environment that config.ts describes.
describe('requests that nobody executes', () => {
  jest.setTimeout(TEST_TIMEOUT_MS);

  let t: RelayerNetworkTest;

  beforeAll(async () => {
    t = await RelayerNetworkTest.open();
  });

  afterAll(() => t?.close());

  it.each([
    ['its app is in no list', { scenario: 'expiry' }],
    ['its resolver sends to a host that is in no list', { scenario: 'resolver', app: 'unlisted-host' }],
    ['the answer of the server is wrong', { scenario: 'http', serverScenario: 'wrong-answer' }],
    ['the target cannot do what it asks for', { scenario: 'expiry', app: 'vanilla' }],
  ] as const)('refunds a request if %s', async (_, options) => {
    const { outcome, transactions, aztec, balances } = await t.run({ ...options, windowS: WINDOW_S });
    expect(outcome.execution).toBe('expired');
    expect(transactions.executions).toEqual([]);
    expect(aztec.refund).toBe(aztec.reserved);
    expect(balances.app.change + balances.appInVault.change).toBe(0n);
  });
});
