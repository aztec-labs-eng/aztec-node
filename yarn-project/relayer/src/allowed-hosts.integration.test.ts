import { describeWithAnvil } from '@aztec-labs/ethereum/test';
import { times } from '@aztec-labs/foundation/collection';
import { RelayFlag, RelayPayloadType } from '@aztec-labs/relay-lib';
import { jest } from '@jest/globals';
import { Buffer } from 'buffer';

import { AllowedHosts } from './allowed-hosts.js';
import { FakeAppServer } from './test/fake_app_server.js';
import { TestProverJobs } from './test/prover_jobs.js';
import { TestNetworkL1, type TestRelayNetwork } from './test/relay_network.js';

const AZTEC = 10n ** 18n;
const LISTED = 'listed.one.test';
const OTHER = 'other.one.test';

describeWithAnvil('operators with a list of hosts', () => {
  jest.setTimeout(120_000);

  let host: TestNetworkL1;
  let network: TestRelayNetwork;
  let allowedHosts: AllowedHosts;

  beforeAll(async () => {
    host = await TestNetworkL1.start();
  });

  afterAll(async () => {
    await host?.stop();
  });

  beforeEach(async () => {
    network = await host.createNetwork();
    for (const name of [LISTED, OTHER]) {
      network.servers[name] = await FakeAppServer.start();
    }
    allowedHosts = AllowedHosts.fromSetting('RELAYER_ALLOWED_HTTP_HOSTS', [LISTED]);
  });

  afterEach(async () => {
    await host.reset();
  });

  const makeRequest = (hostname: string, flags = 0, relayTip = 1000n * AZTEC) => {
    const handlerData = Buffer.from(`https://${hostname}/quote`);
    const lookup = { payloadType: RelayPayloadType.PLAIN_HTTP, flags: RelayFlag.RESOLVED_ARGS | flags, handlerData };
    return network.makeRequest('execution', { relayTip }, lookup);
  };
  const countConnections = () => [LISTED, OTHER].map(name => network.servers[name].connectionCount);

  it('only execute what needs the listed ones, and the rest after a restart with another list', async () => {
    const alice = await network.addOperator('alice', { rules: { hosts: allowedHosts } });
    const [ignored, request] = await network.addBlock([makeRequest(OTHER), makeRequest(LISTED)]);
    await network.actUntil(async () => (await alice.getSent()).length > 0, 'the execution');
    await network.mine(6);
    expect([await network.isExecuted(request), await network.isExecuted(ignored)]).toEqual([true, false]);
    expect(countConnections()).toEqual([1, 0]);

    alice.setRules({});
    await alice.restart();
    await network.mineUntil(() => network.isExecuted(ignored), 'the execution');
    expect(countConnections()).toEqual([1, 1]);
  });

  it('do not let exits that need others keep one out of a bundle', async () => {
    const alice = await network.addOperator('alice', {
      rules: { hosts: allowedHosts },
      provingJobs: new TestProverJobs(network.chain),
    });
    await network.l1.cheatCodes.setBalance(network.l1.contracts.rollup, 10n ** 18n);
    for (let i = 0; i < 2; i++) {
      await network.addBlock(times(8, () => makeRequest(OTHER, RelayFlag.REQUIRE_PROVEN, 9000n * AZTEC)));
    }
    await network.addRequest('execution', { relayTip: 5000n * AZTEC }, { flags: RelayFlag.REQUIRE_PROVEN });
    await network.checkpoint();
    await network.act();
    await expect(alice.planExits()).resolves.toHaveLength(1);
  });

  it('only ask the listed ones while a proof is being made', async () => {
    const jobs = new TestProverJobs(network.chain);
    await network.addOperator('alice', { rules: { hosts: allowedHosts }, provingJobs: jobs });
    await network.addBlock([
      makeRequest(OTHER, RelayFlag.REQUIRE_PROVEN),
      makeRequest(LISTED, RelayFlag.REQUIRE_PROVEN),
    ]);
    await network.checkpoint();
    await network.act();
    jobs.update(jobs.prove(network.chain.length), 'publishing-proof');
    await network.actUntil(() => countConnections()[0] === 1, 'the early lookup');
    await network.mine(3);
    expect(countConnections()).toEqual([1, 0]);
  });
});
