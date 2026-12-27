import { describeWithAnvil } from '@aztec-labs/ethereum/test';
import { times } from '@aztec-labs/foundation/collection';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { jest } from '@jest/globals';

import type { TestOperator } from './test/operator.js';
import { TestNetworkL1, type TestRelayNetwork, type TestRequest } from './test/relay_network.js';

describeWithAnvil('a relayer whose store is full of requests to settle', () => {
  jest.setTimeout(120_000);

  let host: TestNetworkL1;
  let network: TestRelayNetwork;
  let prover: EthAddress;

  beforeAll(async () => {
    host = await TestNetworkL1.start();
  });

  afterAll(async () => {
    await host?.stop();
  });

  beforeEach(async () => {
    network = await host.createNetwork();
    prover = network.addParty('prover');
  });

  afterEach(async () => {
    await host.reset();
  });

  const areExecuted = (requests: TestRequest[]) =>
    Promise.all(requests.map(request => network.isExecuted(request))).then(all => all.every(is => is));

  /** Executes as many requests as the store can keep, which only their settlement removes. */
  const fill = async (operator: TestOperator): Promise<TestRequest[]> => {
    const requests = await network.addBlock(times(2, () => network.makeRequest('execution')));
    await network.act();
    await network.mineUntil(() => areExecuted(requests), 'the executions');
    expect(operator.getTrackerHealth().isWorking).toBe(false);
    return requests;
  };

  it.each(['with one account', 'with two accounts'])(
    'executes nothing new until it settles some of them, also after a restart, %s',
    async accounts => {
      const operator = await network.addOperator('operator', {
        accountCount: accounts === 'with one account' ? 1 : 2,
        requestLimits: { maxRequests: 2, maxPayloadBytes: 1_000_000 },
      });
      expect(operator.getTrackerHealth()).toEqual({ isWorking: true, lastError: undefined });
      const requests = await fill(operator);
      expect(operator.getTrackerHealth().lastError?.message).toContain('full of requests to settle');

      const [refused] = await network.addBlock([network.makeRequest('execution')]);
      await network.mine(3);
      await operator.restart();
      await network.mine(3);
      await expect(network.isExecuted(refused)).resolves.toBe(false);
      expect(operator.getTrackerHealth().isWorking).toBe(false);

      await network.prove(prover);
      for (const request of requests) {
        await network.mineUntil(() => network.isSettled(request), 'the settlement');
      }
      await network.mineUntil(() => operator.getTrackerHealth().isWorking, 'the store to have room');
      const [next] = await network.addBlock([network.makeRequest('execution')]);
      await network.act();
      await network.mineUntil(() => network.isExecuted(next), 'the execution');
    },
  );

  it('does not even simulate what is in the mempool', async () => {
    const operator = await network.addOperator('operator', {
      timing: 'mempool',
      exposure: { maxExposureWei: 10n ** 18n },
      requestLimits: { maxRequests: 2, maxPayloadBytes: 1_000_000 },
    });
    await fill(operator);
    const simulated = network.simulatedTxs.length;
    const request = await network.addPendingRequest('execution');
    await network.act();
    await network.mine(3);
    expect(network.simulatedTxs).toHaveLength(simulated);
    await expect(network.isExecuted(request)).resolves.toBe(false);
  });
});
