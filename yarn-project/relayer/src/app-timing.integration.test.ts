import { describeWithAnvil } from '@aztec-labs/ethereum/test';
import { RelayFlag } from '@aztec-labs/relay-lib';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { jest } from '@jest/globals';

import type { TestOperator } from './test/operator.js';
import { TestNetworkL1, type TestRelayNetwork, type TestRequest } from './test/relay_network.js';
import type { RelayTiming } from './worker-config.js';

const LIMIT = 10n ** 18n;

describeWithAnvil('operators with a timing for each app', () => {
  jest.setTimeout(120_000);

  let host: TestNetworkL1;
  let network: TestRelayNetwork;
  let [early, inBlock, other]: AztecAddress[] = [];

  beforeAll(async () => {
    host = await TestNetworkL1.start();
  });

  afterAll(async () => {
    await host?.stop();
  });

  beforeEach(async () => {
    network = await host.createNetwork();
    [early, inBlock, other] = ['early', 'in block', 'other'].map(name => network.addApp(name));
  });

  afterEach(async () => {
    await host.reset();
  });

  const byApp = (...timings: [AztecAddress, RelayTiming][]) => ({
    timing: 'l1-checkpoint' as const,
    timingByApp: new Map(timings.map(([app, timing]) => [app.toString(), timing])),
  });

  const getExecuted = (requests: TestRequest[]) => Promise.all(requests.map(request => network.isExecuted(request)));

  const countExecutions = async (operator: TestOperator) =>
    (await operator.getActions()).filter(action => action === 'execute').length;

  it('execute the requests of each one when its timing says, and those of the rest with the general one', async () => {
    const rules = byApp([early, 'mempool'], [inBlock, 'l2-block']);
    const alice = await network.addOperator('alice', { maxInFlightWei: LIMIT, rules });
    const requests: TestRequest[] = [];
    for (const app of [early, inBlock, other]) {
      requests.push(await network.addPendingRequest('execution', {}, { app }));
    }
    await network.mine(3);
    await expect(getExecuted(requests)).resolves.toEqual([true, false, false]);
    // The node does not even run the transactions of the others.
    expect(network.simulatedTxs.every(txHash => txHash.equals(requests[0].txHash))).toBe(true);

    for (const { txHash } of requests) {
      await network.includeTx(txHash);
    }
    await network.mine(3);
    await expect(getExecuted(requests)).resolves.toEqual([true, true, false]);
    await network.checkpoint();
    await network.mine(3);
    await expect(getExecuted(requests)).resolves.toEqual([true, true, true]);
    await expect(countExecutions(alice)).resolves.toEqual(3);
  });

  it('switches a running operator between checkpoint, mempool and block execution', async () => {
    const alice = await network.addOperator('alice', { maxInFlightWei: LIMIT, timing: 'l1-checkpoint' });
    const execution = alice.getExecution();
    const original = execution.getConfig();
    const first = await network.addPendingRequest('execution', {}, { app: early });
    const second = await network.addPendingRequest('execution', {}, { app: inBlock });
    await network.mine(2);
    expect(network.simulatedTxs).toHaveLength(0);

    execution.updateConfig({ relayerExecutionTimingByApp: [{ app: early, timing: 'mempool' }] });
    await network.mine(3);
    await expect(getExecuted([first, second])).resolves.toEqual([true, false]);
    expect(network.simulatedTxs.some(hash => hash.equals(first.txHash))).toBe(true);
    await network.includeTx(second.txHash);
    await network.mine(2);
    await expect(network.isExecuted(second)).resolves.toBe(false);

    // Relax a checkpoint gate on a request already in the queue.
    execution.updateConfig({ relayerExecutionTiming: 'l2-block' });
    expect(execution.getConfig().relayerExecutionTimingByApp).toEqual([{ app: early, timing: 'mempool' }]);
    await network.mine(3);
    await expect(network.isExecuted(second)).resolves.toBe(true);

    execution.updateConfig(original);
    const third = await network.addPendingRequest('execution', {}, { app: early });
    await network.mine(2);
    expect(network.simulatedTxs.some(hash => hash.equals(third.txHash))).toBe(false);
    await network.includeTx(third.txHash);
    await network.mine(2);
    await expect(network.isExecuted(third)).resolves.toBe(false);
    await network.checkpoint();
    await network.mine(3);
    await expect(network.isExecuted(third)).resolves.toBe(true);
    await expect(countExecutions(alice)).resolves.toBe(3);
  });

  it('withholds a pending execution when the operator tightens timing during signing', async () => {
    const alice = await network.addOperator('alice', { maxInFlightWei: LIMIT, timing: 'mempool' });
    const execution = alice.getExecution();
    const request = await network.addPendingRequest('execution', {}, { app: early });
    alice.beforeSigning = () => {
      alice.beforeSigning = undefined;
      execution.updateConfig({ relayerExecutionTiming: 'l1-checkpoint' });
      return Promise.resolve();
    };
    await network.mine(3);
    expect(execution.getConfig().relayerExecutionTiming).toBe('l1-checkpoint');
    await network.includeTx(request.txHash);
    await network.mine(2);
    await expect(network.isExecuted(request)).resolves.toBe(false);
    await network.checkpoint();
    await network.mineUntil(() => network.isExecuted(request), 'the execution after its checkpoint');
  });

  it('can make one wait for its checkpoint while the rest are executed from the mempool', async () => {
    await network.addOperator('alice', {
      maxInFlightWei: LIMIT,
      rules: { timing: 'mempool', timingByApp: new Map([[other.toString(), 'l1-checkpoint']]) },
    });
    const requests = [
      await network.addPendingRequest('execution', {}, { app: early }),
      await network.addPendingRequest('execution', {}, { app: other }),
    ];
    await network.mine(3);
    await network.includeTx(requests[1].txHash);
    await network.mine(3);
    await expect(getExecuted(requests)).resolves.toEqual([true, false]);
    await network.checkpoint();
    await network.mine(3);
    await expect(getExecuted(requests)).resolves.toEqual([true, true]);
  });

  it.each<[string, RelayTiming]>([
    ['from the mempool', 'mempool'],
    ['before its checkpoint', 'l2-block'],
  ])('sign nothing %s for an app that waits for its checkpoint, whatever the worker picks', async (_, timing) => {
    const alice = await network.addOperator('alice', {
      maxInFlightWei: LIMIT,
      rules: { timing },
      senderRules: byApp([early, 'mempool']),
    });
    const before = alice.getSimulations().length;
    const request = await network.addPendingRequest('execution', {}, { app: other });
    await network.act();
    if (timing === 'l2-block') {
      await network.includeTx(request.txHash);
    }
    await network.mine(3);
    expect(alice.getSimulations().length).toBeGreaterThan(before);
    // The journal forgets what is final.
    await expect(alice.getSent()).resolves.toEqual([]);
    expect(alice.getAttempts()).toEqual([]);
  });

  it('wait for the proof that a request needs, however early its app is', async () => {
    const alice = await network.addOperator('alice', { maxInFlightWei: LIMIT, rules: byApp([early, 'mempool']) });
    const request = await network.addPendingRequest('execution', {}, { app: early, flags: RelayFlag.REQUIRE_PROVEN });
    await network.mine(2);
    await network.includeTx(request.txHash);
    await network.checkpoint();
    await network.mine(2);
    await expect(alice.getSent()).resolves.toEqual([]);
    await network.prove(network.addParty('prover'));
    await network.mineUntil(() => network.isExecuted(request), 'the execution');
  });

  it('share the limit of what is in flight between all of them', async () => {
    // A falling base fee can make the second execution affordable before the first commitment clears.
    await network.l1.cheatCodes.setNextBlockBaseFeePerGas(1n);
    await network.mineOnly();
    const alice = await network.addOperator('alice', { maxInFlightWei: LIMIT, rules: byApp([early, 'mempool']) });
    const first = await network.addPendingRequest('execution', {}, { app: early });
    await network.act();
    const { committed } = alice.getInFlight();
    await network.mine(2);
    // Now it only counts what the first one cost.
    const { committed: cost } = alice.getInFlight();
    expect(cost).toBeGreaterThan(0n);

    alice.setMaxInFlight(committed + cost / 2n);
    await alice.restart();
    const second = await network.addRequest('execution', {}, { app: other });
    await network.checkpoint();
    await network.mine(3);
    await expect(getExecuted([first, second])).resolves.toEqual([true, false]);
    await expect(countExecutions(alice)).resolves.toEqual(1);

    await network.includeTx(first.txHash);
    await network.checkpoint();
    await network.prove(network.addParty('prover'));
    await network.mineUntil(() => network.isExecuted(second), 'the execution');
  });

  it('follow and settle what they signed for an app that has a later timing after a restart', async () => {
    const alice = await network.addOperator('alice', { maxInFlightWei: LIMIT, rules: byApp([early, 'mempool']) });
    const signed = await network.addPendingRequest('execution', {}, { app: early });
    await network.act();
    await expect(countExecutions(alice)).resolves.toEqual(1);

    alice.setRules(byApp([early, 'l1-checkpoint']));
    await alice.restart();
    const next = await network.addPendingRequest('execution', {}, { app: early });
    await network.mine(3);
    await expect(getExecuted([signed, next])).resolves.toEqual([true, false]);
    await network.includeTx(signed.txHash);
    await network.includeTx(next.txHash);
    await network.checkpoint();
    await network.prove(network.addParty('prover'));
    await network.mineUntil(() => network.isSettled(signed), 'the settlement');
    await network.mineUntil(() => network.isExecuted(next), 'the execution');
    await expect(countExecutions(alice)).resolves.toEqual(2);
  });
});
