import { DEPLOYER_ADDRESS } from '@aztec-labs/ethereum/deploy-aztec-l1-contracts';
import { describeWithAnvil } from '@aztec-labs/ethereum/test';
import { unique } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { createLogger } from '@aztec-labs/foundation/log';
import { retryUntil } from '@aztec-labs/foundation/retry';
import { Timer } from '@aztec-labs/foundation/timer';
import { RelayTestAnswersAbi } from '@aztec-labs/l1-contracts.js';
import {
  type L1Fixtures,
  type ServerScenario,
  buildResolverAnswerRequest,
  buildServerAnswerRequest,
  computeL1Fixtures,
} from '@aztec-labs/relay-testing';
import { RelayTestServer } from '@aztec-labs/relay-testing/server';
import { jest } from '@jest/globals';
import { Buffer } from 'buffer';
import { concatHex, padHex } from 'viem';

import { AllowedHosts } from './allowed-hosts.js';
import { FakeAppServer, type ReceivedRequest } from './test/fake_app_server.js';
import { TestNetworkL1, type TestRelayNetwork, type TestRequest } from './test/relay_network.js';

const HOST = 'relay-test.one.test';

/** The server and the contracts that test relayers on live networks, with the whole relayer. */
describeWithAnvil('relayers with the server of the live tests', () => {
  jest.setTimeout(120_000);

  let host: TestNetworkL1;
  let network: TestRelayNetwork;
  let testServer: RelayTestServer;
  /** Has the certificate, and passes the requests on as they are. */
  let ingress: FakeAppServer;
  let fixtures: L1Fixtures;

  beforeAll(async () => {
    host = await TestNetworkL1.start();
  });

  afterAll(async () => {
    await host?.stop();
  });

  beforeEach(async () => {
    network = await host.createNetwork();
    testServer = new RelayTestServer({ port: 0, host: '127.0.0.1' }, createLogger('relayer:test:server'));
    const port = await testServer.start();
    ingress = await FakeAppServer.start();
    network.servers[HOST] = ingress;

    const forward = async ({ method, url, headers, bytes }: ReceivedRequest) => {
      const type = headers['content-type']!;
      const init = { method, headers: { 'content-type': type }, body: new Uint8Array(bytes) };
      const response = await fetch(`http://127.0.0.1:${port}${url}`, init);
      return { response, body: Buffer.from(await response.arrayBuffer()) };
    };
    ingress.respond = (_, res) => {
      forward(ingress.requests.at(-1)!).then(
        ({ response, body }) =>
          res.writeHead(response.status, { 'content-type': response.headers.get('content-type')! }).end(body),
        () => res.destroy(),
      );
    };

    fixtures = computeL1Fixtures({
      operator: EthAddress.random(),
      recipient: EthAddress.random(),
      rollup: network.l1.contracts.rollup,
      serverHost: HOST,
      salt: padHex('0x01', { size: 32 }),
    });
    for (const { salt, initCode } of [fixtures.answers, fixtures.resolver]) {
      const isDeployed = await network.sendFromOthers(
        EthAddress.fromString(DEPLOYER_ADDRESS),
        concatHex([salt, initCode]),
      );
      expect(isDeployed).toBe(true);
    }
  });

  afterEach(async () => {
    await host.reset();
    await testServer.stop();
  });

  /** Adds a request with the payload, the gas and the length of the arguments that the app of the live tests asks for. */
  const addRequest = (from: 'server' | 'resolver', scenario: ServerScenario): Promise<TestRequest> => {
    const anchorTimestamp = BigInt(network.getTime());
    const context = { deployment: network.l1.deployment, app: network.app, salt: Fr.random(), anchorTimestamp };
    const terms = {
      maxAztecPerGas: 1n,
      maxPriorityAztecPerGas: 1n,
      relayTip: 1n,
      deadline: anchorTimestamp + 3600n,
    };
    const params = { answers: fixtures.answers.address, question: Fr.random(), scenario };
    const built =
      from === 'server'
        ? buildServerAnswerRequest(context, { ...params, serverHost: HOST }, terms)
        : buildResolverAnswerRequest(context, { ...params, resolver: fixtures.resolver.address }, terms);
    const { maxTotalGasLimit, maxArgsLen } = built.terms;
    return network.addRequest('execution', { maxTotalGasLimit, maxArgsLen }, { ...built.payload!, messages: [] });
  };

  const getAnswerCount = async () => {
    const address = fixtures.answers.address.toString();
    const events = await network.l1.publicClient.getContractEvents({
      address,
      abi: RelayTestAnswersAbi,
      eventName: 'Answered',
      fromBlock: 0n,
    });
    return events.length;
  };

  describe.each(['server', 'resolver'] as const)('with arguments from a %s', from => {
    it.each<ServerScenario>(['ok', 'delay-200'])('executes a request with scenario %s', async scenario => {
      await network.addOperator('alice');
      const request = await addRequest(from, scenario);
      await network.actUntil(() => ingress.requests.length > 0, 'the question');
      await network.mineUntil(() => network.isExecuted(request), 'the execution');
      expect(await getAnswerCount()).toBe(1);
      expect(ingress.requests).toHaveLength(1);
    });

    it('asks the same again until the server answers', async () => {
      await network.addOperator('alice');
      const request = await addRequest(from, 'fail-2');
      await network.mineUntil(() => network.isExecuted(request), 'the execution');
      expect(await getAnswerCount()).toBe(1);
      expect(ingress.requests).toHaveLength(3);
      expect(unique(ingress.requests.map(({ url, body }) => `${url} ${body}`))).toHaveLength(1);
    });

    it.each<ServerScenario>(['bad-json', 'bad-hex', 'bad-type', 'bad-status', 'wrong-answer', 'too-large'])(
      'sends no transaction with scenario %s, and still executes others',
      async scenario => {
        const alice = await network.addOperator('alice');
        const request = await addRequest(from, scenario);
        await network.actUntil(() => ingress.requests.length > 0, 'the question');
        await network.mine(6);
        expect(await alice.getSent()).toEqual([]);

        const other = await addRequest(from, 'ok');
        await network.mineUntil(() => network.isExecuted(other), 'the execution of the other');
        expect(await network.isExecuted(request)).toBe(false);
        expect(await getAnswerCount()).toBe(1);
      },
    );

    it('leaves a server that takes too long', async () => {
      const alice = await network.addOperator('alice');
      const request = await addRequest(from, 'delay-10000');
      await network.actUntil(() => ingress.requests.length > 0, 'the question');
      const timer = new Timer();
      const hasLeft = () =>
        ingress.waitUntilUnused().then(
          () => true,
          () => false,
        );
      await retryUntil(hasLeft, 'the relayer to leave', 20, 0.1);
      expect(timer.ms()).toBeLessThan(9000);
      await network.mine();
      expect([await alice.getSent(), await network.isExecuted(request)]).toEqual([[], false]);
    });

    it('does not connect to the server if its host is not in the list of the operator', async () => {
      const allowedHosts = AllowedHosts.fromSetting('RELAYER_ALLOWED_HTTP_HOSTS', ['other.one.test']);
      const alice = await network.addOperator('alice', { rules: { hosts: allowedHosts } });
      const request = await addRequest(from, 'ok');
      await network.mine(6);
      expect(ingress.connectionCount).toBe(0);

      alice.setRules({ hosts: AllowedHosts.fromSetting('RELAYER_ALLOWED_HTTP_HOSTS', [HOST]) });
      await alice.restart();
      await network.mineUntil(() => network.isExecuted(request), 'the execution');
      expect(ingress.connectionCount).toBe(1);
    });
  });
});
