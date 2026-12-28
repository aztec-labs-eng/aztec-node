import { describeWithAnvil } from '@aztec-labs/ethereum/test';
import { RelayFlag } from '@aztec-labs/relay-lib';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { jest } from '@jest/globals';

import { AllowedApps } from './allowed-apps.js';
import { TestProverJobs } from './test/prover_jobs.js';
import { TestNetworkL1, type TestRelayNetwork, splitTip } from './test/relay_network.js';

const AZTEC = 10n ** 18n;
const SLOT_S = 12;

describeWithAnvil('operators with a list of apps', () => {
  jest.setTimeout(120_000);

  let host: TestNetworkL1;
  let network: TestRelayNetwork;
  let listed: AztecAddress;
  let other: AztecAddress;
  let onlyListed: AllowedApps;

  beforeAll(async () => {
    host = await TestNetworkL1.start();
  });

  afterAll(async () => {
    await host?.stop();
  });

  beforeEach(async () => {
    network = await host.createNetwork();
    listed = network.addApp('listed');
    other = network.addApp('other');
    onlyListed = AllowedApps.fromSetting('RELAYER_ALLOWED_APPS', [listed]);
  });

  afterEach(async () => {
    await host.reset();
  });

  it('execute only its requests from the mempool and from blocks, and the others once the list has them', async () => {
    const alice = await network.addOperator('alice', {
      timing: 'mempool',
      exposure: { maxExposureWei: 10n ** 18n },
      allowedApps: onlyListed,
    });
    const ignored = await network.addPendingRequest('execution', { relayTip: 5000n * AZTEC }, { app: other });
    await network.act();
    expect([network.simulatedTxs, alice.getExposure()!.open]).toEqual([[], 0n]);
    const request = await network.addPendingRequest('execution', {}, { app: listed });
    await network.act();
    expect(network.simulatedTxs.every(txHash => txHash.equals(request.txHash))).toBe(true);

    await network.includeTx(ignored.txHash);
    await network.includeTx(request.txHash);
    await network.mine(3);
    expect(await network.isExecuted(request)).toBe(true);
    expect(await network.isExecuted(ignored)).toBe(false);
    await expect(alice.getActions()).resolves.toEqual(['execute']);

    alice.setAllowedApps(AllowedApps.ALL);
    await alice.restart();
    await network.mine(3);
    expect(await network.isExecuted(ignored)).toBe(true);
  });

  describe('and a prover', () => {
    let jobs: TestProverJobs;

    beforeEach(async () => {
      jobs = new TestProverJobs(network.chain);
      await network.l1.cheatCodes.setBalance(network.l1.contracts.rollup, 10n ** 18n);
    });

    const addExit = async (app: AztecAddress) => {
      const terms = { relayTip: 5000n * AZTEC };
      const request = await network.addRequest('execution', terms, { app, flags: RelayFlag.REQUIRE_PROVEN });
      await network.checkpoint();
      await network.act();
      return request;
    };
    const planExits = async (operator: Awaited<ReturnType<TestRelayNetwork['addOperator']>>) => {
      const { number, hash, timestamp } = await network.l1.publicClient.getBlock();
      const target = { number: number + 1n, timestamp: timestamp + BigInt(SLOT_S), parent: { number, hash } };
      const proof = network.chain.makeProofTransaction(network.l1.contracts);
      return operator.exitPlanner.planExits(
        proof,
        { id: 'bundle', provider: 'test', target },
        new AbortController().signal,
      );
    };

    it('only put its exits in bundles', async () => {
      const alice = await network.addOperator('alice', { provingJobs: jobs, allowedApps: onlyListed });
      await addExit(other);
      await expect(planExits(alice)).resolves.toEqual([]);
      await addExit(listed);
      await expect(planExits(alice)).resolves.toHaveLength(1);
    });

    // The rest of the relayer never gets that far with a request of another app.
    it('sign nothing for others, whoever asks', async () => {
      const alice = await network.addOperator('alice', { provingJobs: jobs, senderAllowedApps: onlyListed });
      const exit = await addExit(other);
      await expect(planExits(alice)).resolves.toEqual([]);
      const request = await network.addRequest('execution', {}, { app: other });
      await network.act();
      expect(alice.getAttempts()).toEqual([]);
      await network.prove(network.addParty('prover'));
      await network.act();
      expect([alice.getAttempts(), await alice.getSent()]).toEqual([[], []]);
      expect([await network.isExecuted(exit), await network.isExecuted(request)]).toEqual([false, false]);
    });
  });

  it('settle and get paid for a request whose app leaves the list while its transaction is in flight', async () => {
    const alice = await network.addOperator('alice');
    const request = await network.addRequest('execution', {}, { app: other });
    await network.act();
    await alice.stop();
    alice.setAllowedApps(onlyListed);
    await network.mineOnly();
    await alice.start();
    await network.mine(6);
    const { fee, payment, credit } = await network.getShares(request);
    await network.prove(network.addParty('prover'));
    await network.mineUntil(() => network.isSettled(request), 'the settlement');
    await network.mine(6);
    expect(alice.getAttempts()).toEqual([]);
    await expect(alice.getActions()).resolves.toEqual(['execute', 'settle']);
    await expect(network.getBalances()).resolves.toEqual({
      earned: { alice: payment, protocol: fee },
      credits: { other: credit },
      reserved: 0n,
    });
  });

  it('use the nonce of a transaction that was not mined only for the apps that are still in the list', async () => {
    const alice = await network.addOperator('alice', { accountCount: 1 });
    alice.dropsTransactions = true;
    const removed = await network.addRequest('execution', {}, { app: other });
    await network.act();
    alice.setAllowedApps(onlyListed);
    await alice.restart();
    alice.dropsTransactions = false;
    await network.mine(6);
    await expect(alice.getSent()).resolves.toHaveLength(1);

    const request = await network.addRequest('execution', {}, { app: listed });
    await network.mineUntil(() => network.isExecuted(request), 'the execution');
    const [first, second, ...more] = await alice.getSent();
    expect([second.from, second.nonce, more]).toEqual([first.from, first.nonce, []]);
    expect(await network.isExecuted(removed)).toBe(false);
  });

  it.each([
    ['does not execute requests', { isExecuting: false }],
    ['executes only those of other apps', {}],
  ])('prove for the tips of an app on a node that %s, and also collect those of others', async (_, options) => {
    const tip = 10_000n * AZTEC;
    const prover = network.addParty('prover');
    const jobs = new TestProverJobs(network.chain);
    const { baseFeePerGas } = await network.l1.publicClient.getBlock();
    jobs.cost = { gasLimit: 3_000_000n, maxFeePerGas: baseFeePerGas!, recordsProof: false };
    const tipApps = AllowedApps.fromSetting('PROVER_LATENCY_TIPS_ALLOWED_APPS', [listed]);
    const config = { proverId: prover, minProfitWei: 1n, provingTimeS: 600, allowedApps: tipApps };
    await network.addOperator('alice', {
      ...options,
      allowedApps: AllowedApps.fromSetting('RELAYER_ALLOWED_APPS', [network.app]),
      settlement: { proverIds: [prover], recordProofs: true },
      provingJobs: jobs,
      partialProofs: { prover: jobs, config },
    });
    const addTip = async (app: AztecAddress) => {
      const request = await network.addRequest('proof-only', { latencyTip: tip }, { app });
      await network.checkpoint();
      await network.act();
      return request;
    };

    const uncounted = await addTip(other);
    expect(jobs.requests).toEqual([]);
    const counted = await addTip(listed);
    expect(jobs.requests.map(({ toCheckpoint }) => toCheckpoint)).toEqual([2]);
    jobs.update(jobs.requests[0].jobId, 'publishing-proof');
    await expect(jobs.requests[0].approveCost(jobs.cost)).resolves.toBe(true);

    await network.prove(prover);
    jobs.end(jobs.requests[0].jobId);
    for (const request of [uncounted, counted]) {
      await network.mineUntil(() => network.isSettled(request), 'the settlement');
    }
    const { fee, net } = splitTip(tip);
    await expect(network.getBalances()).resolves.toEqual({
      earned: { prover: 2n * net, protocol: 2n * fee },
      credits: {},
      reserved: 0n,
    });
  });
});
