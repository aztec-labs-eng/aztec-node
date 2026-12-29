import { describeWithAnvil } from '@aztec-labs/ethereum/test';
import { partition, timesAsync } from '@aztec-labs/foundation/collection';
import { OxidePortalMockAbi } from '@aztec-labs/l1-contracts.js';
import { computeReservation, unpackRelayTerms } from '@aztec-labs/relay-lib';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { jest } from '@jest/globals';
import type { RequestListener } from 'http';

import { FakeAppServer } from './test/fake_app_server.js';
import type { SentTransaction, TestOperator } from './test/operator.js';
import { TestOxideDeployment, deployOxideAdapter } from './test/oxide_deployment.js';
import { TestProverJobs } from './test/prover_jobs.js';
import { TestNetworkL1, type TestRelayNetwork, type TestRequest, splitTip } from './test/relay_network.js';

const AZTEC = 10n ** 18n;
const HOUR_S = 3600;
const DAY_S = 24 * HOUR_S;

describeWithAnvil('several relay operators and Oxide deployments', () => {
  jest.setTimeout(120_000);

  let host: TestNetworkL1;
  let network: TestRelayNetwork;

  beforeAll(async () => {
    host = await TestNetworkL1.start();
  });

  afterAll(async () => {
    await host?.stop();
  });

  beforeEach(async () => {
    network = await host.createNetwork();
  });

  afterEach(async () => {
    await host.reset();
  });

  describe('that compete for a request', () => {
    let alice: TestOperator;
    let bob: TestOperator;

    beforeEach(async () => {
      alice = await network.addOperator('alice');
      bob = await network.addOperator('bob');
    });

    const restartBoth = async () => {
      await alice.restart();
      await bob.restart();
    };

    /** Settles all the requests, and checks that nothing is left for later in either operator. */
    const expectSettled = async (...requests: TestRequest[]) => {
      await network.prove(network.addParty('prover'));
      for (const request of requests) {
        await network.mineUntil(() => network.isSettled(request), 'the settlement');
      }
      await network.mine(6);
      expect([alice.getAttempts(), bob.getAttempts()]).toEqual([[], []]);
    };

    it.each<[string, { beforeBlock: boolean; afterBlock: boolean }]>([
      ['neither restarts', { beforeBlock: false, afterBlock: false }],
      ['both restart before the block', { beforeBlock: true, afterBlock: false }],
      ['both restart after the block', { beforeBlock: false, afterBlock: true }],
    ])('pays one of them, and the other one stops after a transaction, if %s', async (_, restarts) => {
      const request = await network.addRequest('execution');
      await network.act();
      for (const operator of [alice, bob]) {
        await expect(operator.getActions()).resolves.toEqual(['execute']);
      }
      if (restarts.beforeBlock) {
        await restartBoth();
      }
      await network.mineOnly();
      if (restarts.afterBlock) {
        await restartBoth();
      }
      await network.mine(6);

      const { fee, payment, credit } = await network.getShares(request);
      const [{ payee }] = await network.getExecutions(request);
      const [winner, loser] = payee.equals(alice.payee) ? [alice, bob] : [bob, alice];
      await expectSettled(request);
      await expect(winner.getActions()).resolves.toEqual(['execute', 'settle']);
      await expect(loser.getActions()).resolves.toEqual(['execute']);
      await expect(network.getBalances()).resolves.toEqual({
        earned: { [winner === alice ? 'alice' : 'bob']: payment, protocol: fee },
        credits: { app: credit },
        reserved: 0n,
      });
    });

    it.each([false, true])(
      'lets the one whose transaction was not mined use its nonce for another request (with restarts: %s)',
      async hasRestarts => {
        const requests = await network.addBlock([network.makeRequest('execution'), network.makeRequest('execution')]);
        bob.dropsTransactions = true;
        await network.act();
        const lost = await bob.getSent();
        expect(lost).toHaveLength(2);
        if (hasRestarts) {
          await restartBoth();
        }
        // The last blocks make the executions final.
        await network.mine(6);
        await expect(bob.getSent()).resolves.toHaveLength(2);

        await alice.stop();
        bob.dropsTransactions = false;
        const others = await network.addBlock([network.makeRequest('execution'), network.makeRequest('execution')]);
        await network.mineUntil(
          async () => (await network.isExecuted(others[0])) && network.isExecuted(others[1]),
          'the executions',
        );
        const getNonces = (sent: SentTransaction[]) => new Set(sent.map(({ from, nonce }) => `${from}:${nonce}`));
        expect(getNonces(await bob.getSent())).toEqual(getNonces(lost));

        await alice.start();
        await expectSettled(...requests, ...others);
        const ofAlice = await network.getTotalShares(requests);
        const ofBob = await network.getTotalShares(others);
        const { fee, credit } = await network.getTotalShares([...requests, ...others]);
        await expect(network.getBalances()).resolves.toEqual({
          earned: { alice: ofAlice.payment, bob: ofBob.payment, protocol: fee },
          credits: { app: credit },
          reserved: 0n,
        });
      },
    );
  });

  const isSettlement = ({ action }: SentTransaction) => action === 'settle';

  it('settles once a request that pays two operators, although both try in the same block', async () => {
    const prover = network.addParty('prover of bob');
    const alice = await network.addOperator('alice');
    const bob = await network.addOperator('bob', { settlement: { proverIds: [prover] } });
    bob.dropsTransactions = true;
    const latencyTip = 500n * AZTEC;
    const request = await network.addRequest('execution', { latencyTip });
    await network.act();
    await network.mine(6);

    alice.dropsTransactions = true;
    await network.prove(prover);
    const getSettlements = async (...operators: TestOperator[]) =>
      (await Promise.all(operators.map(operator => operator.getSent()))).flat().filter(isSettlement);
    const haveBothTried = async () =>
      (await getSettlements(alice)).length > 0 && (await getSettlements(bob)).length > 0;
    await network.mineUntil(haveBothTried, 'both to try to settle');
    const lost = await getSettlements(alice, bob);
    await expect(network.isSettled(request)).resolves.toBe(false);
    alice.dropsTransactions = false;
    bob.dropsTransactions = false;
    await network.mineUntil(() => network.isSettled(request), 'the settlement');
    await network.mine(20);
    const sent = (await getSettlements(alice, bob)).filter(({ hash }) => !lost.some(other => other.hash === hash));
    const receipts = await Promise.all(sent.map(({ hash }) => network.l1.publicClient.getTransactionReceipt({ hash })));
    expect(receipts.map(({ status }) => status).sort()).toEqual(['reverted', 'success']);
    expect(receipts[0].blockNumber).toEqual(receipts[1].blockNumber);

    const { fee, payment, credit } = await network.getShares(request);
    const latency = splitTip(latencyTip);
    await expect(network.getBalances()).resolves.toEqual({
      earned: { alice: payment, 'prover of bob': latency.net, protocol: fee + latency.fee },
      credits: { app: credit - latencyTip },
      reserved: 0n,
    });
    await expect(network.getClaimable(prover)).resolves.toEqual(0n);
    expect((await bob.getActions()).filter(action => action === 'collect')).toHaveLength(1);
  });

  it('collects on request what it is owed once it does not execute any more', async () => {
    const prover = network.addParty('prover');
    const never = { minAmountWei: 10n ** 30n, maxAgeS: 1000 * DAY_S };
    const alice = await network.addOperator('alice', { settlement: { proverIds: [prover], ...never } });
    const request = await network.addRequest('execution');
    await network.act();
    await network.mineUntil(() => network.isExecuted(request), 'the execution');
    alice.setExecuting(false);
    await alice.restart();
    const later = await network.addRequest('execution');
    await network.prove(prover);
    await network.mine(3);
    await expect(network.isSettled(request)).resolves.toBe(false);

    await expect(alice.collector.collectPending()).resolves.toEqual({ status: 'accepted' });
    await network.act();
    await network.mineUntil(() => alice.collector.getPendingCollection().run?.state !== 'running', 'the collection');
    expect(alice.collector.getPendingCollection().run).toMatchObject({ state: 'finished', blockers: [] });
    await expect(network.isSettled(request)).resolves.toBe(true);
    await expect(network.isExecuted(later)).resolves.toBe(false);
    const { payment } = await network.getShares(request);
    expect((await network.getBalances()).earned).toMatchObject({ alice: payment });
  });

  describe('with withdrawals from Oxide', () => {
    const hosts = ['fleet.one.test', 'fleet.two.test'];
    let deployments: TestOxideDeployment[];
    let apps: AztecAddress[];

    beforeEach(async () => {
      await deployOxideAdapter(network.l1);
      deployments = await timesAsync(2, () => TestOxideDeployment.deploy(network.l1));
      apps = ['oxide one', 'oxide two'].map(name => network.addApp(name));
      for (const [i, host] of hosts.entries()) {
        network.servers[host] = await FakeAppServer.start();
        network.servers[host].respond = deployments[i].createResponder(network.servers[host]);
      }
    });

    /** Adds a request that finalizes a withdrawal from one of the deployments, with the fleet at some host. */
    const addWithdrawal = async (deployment: number, host = hosts[deployment]) => {
      const { messageHash, payload } = deployments[deployment].makeWithdrawal(`https://${host}/`);
      const request = network.makeRequest(
        'execution',
        { maxTotalGasLimit: 2_000_000 },
        { ...payload, app: apps[deployment], messages: [messageHash] },
      );
      const [added] = await network.addBlock([request], [messageHash]);
      await deployments[deployment].authorize(network.chain, added.txHash, messageHash);
      return added;
    };

    /** Returns how many withdrawals each portal has paid. */
    const countWithdrawals = () =>
      Promise.all(
        deployments.map(async ({ domain }) => {
          const events = await network.l1.publicClient.getContractEvents({
            address: domain.l1Portal.toString(),
            abi: OxidePortalMockAbi,
            eventName: 'Withdrawn',
            fromBlock: 0n,
          });
          return events.length;
        }),
      );

    const hasSent = (operator: TestOperator) => async () => (await operator.getSent()).length > 0;

    it('sends nothing for a withdrawal that names the fleet of another portal, and gives back what it reserved', async () => {
      const alice = await network.addOperator('alice');
      const wrong = await addWithdrawal(0, hosts[1]);
      const right = await addWithdrawal(1);
      await network.prove(network.addParty('prover'));
      await network.actUntil(hasSent(alice), 'the execution');
      await network.mineUntil(() => network.isSettled(right), 'the settlement');
      await expect(network.isExecuted(wrong)).resolves.toBe(false);
      await expect(alice.getActions()).resolves.toEqual(['execute', 'settle']);
      await expect(countWithdrawals()).resolves.toEqual([0, 1]);
      // It asks the fleet for its keys for each portal, and only sends it the withdrawal of its own.
      const { requests } = network.servers[hosts[1]];
      const [ofKeys, ofWithdrawals] = partition(requests, ({ bytes }) => bytes.includes('getAttestation'));
      expect(ofKeys.length).toBeGreaterThan(1);
      expect(ofWithdrawals).toHaveLength(1);

      const { fee, payment, credit } = await network.getShares(right);
      const earned = { alice: payment, protocol: fee };
      const reserved = computeReservation(unpackRelayTerms(wrong.core));
      await expect(network.getBalances()).resolves.toEqual({ earned, credits: { 'oxide two': credit }, reserved });

      await network.passTime(DAY_S);
      await expect(network.settle(wrong)).resolves.toBe(true);
      const credits = { 'oxide one': reserved, 'oxide two': credit };
      await expect(network.getBalances()).resolves.toEqual({ earned, credits, reserved: 0n });
    });

    it.each<[string, RequestListener]>([
      ['does not answer', () => {}],
      ['closes its connections', (_, res) => void res.destroy()],
      ['answers with errors', (_, res) => void res.writeHead(500).end()],
    ])('executes the withdrawals of a deployment while the fleet of another %s', async (_, respond) => {
      const alice = await network.addOperator('alice');
      const { [hosts[0]]: broken } = network.servers;
      const { respond: respondWell } = broken;
      broken.respond = respond;
      const late = await addWithdrawal(0);
      const [first, second] = [await addWithdrawal(1), await addWithdrawal(1)];
      await network.prove(network.addParty('prover'));
      await network.actUntil(() => broken.requests.length > 0, 'the broken fleet to be asked');
      await network.actUntil(async () => (await alice.getSent()).length === 2, 'the executions of the other');
      await network.mine();
      await expect(countWithdrawals()).resolves.toEqual([0, 2]);

      broken.respond = respondWell;
      broken.disconnect();
      await network.passTime(HOUR_S);
      // The relayer may only see that the connection is closed after that time, and then it waits for some more.
      await network.mineUntil(() => network.isExecuted(late), 'the late one', 200);
      for (const request of [late, first, second]) {
        await network.mineUntil(() => network.isSettled(request), 'the settlements');
      }
      await expect(countWithdrawals()).resolves.toEqual([1, 2]);
      const ofLate = await network.getShares(late);
      const ofOthers = await network.getTotalShares([first, second]);
      const { fee, payment } = await network.getTotalShares([late, first, second]);
      await expect(network.getBalances()).resolves.toEqual({
        earned: { alice: payment, protocol: fee },
        credits: { 'oxide one': ofLate.credit, 'oxide two': ofOthers.credit },
        reserved: 0n,
      });
    });

    it('does not use a signature again once L1 has another archive, and asks for a new one', async () => {
      const alice = await network.addOperator('alice');
      alice.dropsTransactions = true;
      const request = await addWithdrawal(0);
      await network.prove(network.addParty('prover'));
      await network.actUntil(hasSent(alice), 'the first transaction');
      await network.mine();
      const old = await alice.getSent();
      expect(new Set(old.map(({ data }) => data)).size).toEqual(1);
      const { [hosts[0]]: server } = network.servers;
      const count = server.requests.length;

      await network.replaceArchive();
      await network.mineOnly();
      alice.dropsTransactions = false;
      await network.mineUntil(() => server.requests.length > count, 'another request to the enclave');
      await network.actUntil(async () => (await alice.getSent()).length > old.length, 'another transaction');
      const [next] = (await alice.getSent()).slice(old.length);
      expect(next).toMatchObject({ from: old[0].from, nonce: old[0].nonce });
      expect(next.data).not.toEqual(old[0].data);
      // It knows the enclave already.
      expect(server.requests).toHaveLength(count + 1);

      await network.mineUntil(() => network.isSettled(request), 'the settlement');
      await expect(countWithdrawals()).resolves.toEqual([1, 0]);
      const { fee, payment, credit } = await network.getShares(request);
      await expect(network.getBalances()).resolves.toEqual({
        earned: { alice: payment, protocol: fee },
        credits: { 'oxide one': credit },
        reserved: 0n,
      });
    });

    describe('and a prover in the node', () => {
      let jobs: TestProverJobs;
      let alice: TestOperator;
      let request: TestRequest;

      const countRequests = () => network.servers[hosts[0]].requests.length;

      beforeEach(async () => {
        jobs = new TestProverJobs(network.chain);
        alice = await network.addOperator('alice', { provingJobs: jobs });
        request = await addWithdrawal(0);
        await network.checkpoint();
        // The worker sees that the request waits for a proof, and then there is a job for it.
        await network.act();
        jobs.prove(network.chain.length);
        await network.actUntil(() => countRequests() === 2, 'the keys and the signature');
      });

      const expectPaid = async () => {
        await network.mineUntil(() => network.isExecuted(request), 'the execution');
        expect((await countWithdrawals())[0]).toBe(1);
      };

      it('signs before the proof, and only sends a transaction once it is on L1', async () => {
        await network.mine(3);
        await expect(alice.getSent()).resolves.toEqual([]);
        await network.prove(network.addParty('prover'), network.chain.getArchiveRoot(network.chain.length));
        await network.actUntil(hasSent(alice), 'the execution');
        expect(countRequests()).toBe(2);
        await expectPaid();
      });

      it('signs again if L1 replaces the archive before the proof', async () => {
        await network.prove(network.addParty('prover'));
        await network.actUntil(hasSent(alice), 'the execution');
        expect(countRequests()).toBe(3);
        await expectPaid();
      });

      it('signs again if a longer proof lands first', async () => {
        await addWithdrawal(1);
        await network.checkpoint();
        await network.prove(network.addParty('another prover'), network.chain.getArchiveRoot(network.chain.length));
        await network.actUntil(() => countRequests() === 3, 'another signature');
        await expectPaid();
      });

      it('does not use it after a restart, which asks again with the attempts that are left', async () => {
        await alice.restart();
        await network.prove(network.addParty('prover'), network.chain.getArchiveRoot(network.chain.length));
        await network.actUntil(hasSent(alice), 'the execution');
        expect(countRequests()).toBe(4);
        await expectPaid();
      });

      it('never sends anything if there is no proof', async () => {
        jobs.end('job-1', 'failed');
        await network.replaceArchive();
        await network.mine(5);
        await expect(alice.getSent()).resolves.toEqual([]);
        await expect(network.isExecuted(request)).resolves.toBe(false);
      });
    });

    it('lets another operator execute what failed because the archive changed in the same block', async () => {
      const alice = await network.addOperator('alice');
      const request = await addWithdrawal(0);
      await network.prove(network.addParty('prover'));
      await network.actUntil(hasSent(alice), 'the first transaction');
      await network.replaceArchive();
      await network.mine();
      await expect(network.isExecuted(request)).resolves.toBe(false);
      await network.mine(6);
      await expect(alice.getActions()).resolves.toEqual(['execute']);

      const bob = await network.addOperator('bob');
      await network.actUntil(hasSent(bob), 'the transaction of the other');
      await network.mineUntil(() => network.isSettled(request), 'the settlement');
      await expect(alice.getActions()).resolves.toEqual(['execute']);
      await expect(bob.getActions()).resolves.toEqual(['execute', 'settle']);
      const { fee, payment, credit } = await network.getShares(request);
      await expect(network.getBalances()).resolves.toEqual({
        earned: { bob: payment, protocol: fee },
        credits: { 'oxide one': credit },
        reserved: 0n,
      });
    });
  });
});
