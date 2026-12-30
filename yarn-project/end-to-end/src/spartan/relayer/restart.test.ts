import { retryUntil } from '@aztec-labs/foundation/retry';
import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { access, rm } from 'fs/promises';
import { join } from 'path';

import { RelayerNetworkTest, TEST_TIMEOUT_MS } from './relayer_network_test.js';

const PERSON_TIMEOUT_S = 45 * 60;

// Both the tests and a relayer stop with a request on the way, and go on with what they saved. A person has to restart
// the relayer, since the tests have no access to the cluster.
// Runs against relayers that are deployed already, with the environment that config.ts describes.
describe('restarts', () => {
  jest.setTimeout(TEST_TIMEOUT_MS);

  let t: RelayerNetworkTest;

  beforeAll(async () => {
    t = await RelayerNetworkTest.open();
  });

  afterAll(() => t?.close());

  it('executes once a request that was on the way when the relayer restarted', async () => {
    // The call cannot work before the restart, however long that takes.
    const depositDelayS = PERSON_TIMEOUT_S;
    const run = await t.request({ scenario: 'sweep', depositDelayS });
    await waitForPerson('Restart the node of operator a now, and wait until its relayer runs again');

    await t.reopen();
    const { outcome, times } = await t.waitUntilSettled(run);
    expect(outcome).toMatchObject({ execution: 'executed', executedBy: 'a' });
    expect(times.executed).toBeGreaterThanOrEqual(times.checkpointed! + depositDelayS);
  });
});

/** Asks for something, and waits until a person creates a file to say that it is done. */
async function waitForPerson(request: string): Promise<void> {
  const path = join(process.env.RELAY_TEST_DIRECTORY!, 'done');
  await rm(path, { force: true });
  // The logger could hide it.
  process.stdout.write(`\n${request}. Then run: touch ${path}\n\n`);
  const isDone = () =>
    access(path).then(
      () => true,
      () => false,
    );
  await retryUntil(isDone, request, PERSON_TIMEOUT_S, 5);
  await rm(path, { force: true });
}
