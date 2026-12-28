import { describeWithAnvil } from '@aztec-labs/ethereum/test';
import { maxBigint } from '@aztec-labs/foundation/bigint';
import { times } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { RelayFlag } from '@aztec-labs/relay-lib';
import { RevertCode } from '@aztec-labs/stdlib/avm';
import { TxEffect } from '@aztec-labs/stdlib/tx';
import { jest } from '@jest/globals';
import { parseGwei } from 'viem';

import type { SentTransaction, TestOperator, TestOperatorOptions } from './test/operator.js';
import { TestNetworkL1, type TestRelayNetwork, type TestRequest } from './test/relay_network.js';

const DAY_S = 24 * 3600;
const LIMIT = 10n ** 18n;

describeWithAnvil('executions of requests that are in the mempool', () => {
  jest.setTimeout(120_000);

  let host: TestNetworkL1;
  let network: TestRelayNetwork;
  let alice: TestOperator;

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

  const start = async (maxInFlightWei = LIMIT, options: Partial<TestOperatorOptions> = {}) =>
    (alice = await network.addOperator('alice', { timing: 'mempool', maxInFlightWei, ...options }));

  const getExecutionsSent = async (operator = alice) =>
    (await operator.getSent()).filter(({ action }) => action === 'execute');

  /** Returns what a mined transaction cost. */
  const getCost = async ({ hash }: Pick<SentTransaction, 'hash'>) => {
    const { gasUsed, effectiveGasPrice } = await network.l1.publicClient.getTransactionReceipt({ hash });
    return gasUsed * effectiveGasPrice;
  };

  const NOTHING_IN_FLIGHT = { committed: 0n, available: LIMIT };

  /** Proves the request, after which nothing is in flight, and lets the relayer settle it. */
  const settle = async (request: TestRequest) => {
    await network.prove(network.addParty('prover'));
    await network.act();
    expect(alice.getInFlight().committed).toEqual(0n);
    await network.mineUntil(() => network.isSettled(request), 'the settlement');
  };

  /** Makes the time to include any request go by, with an L2 block that says so. */
  const letExpire = async () => {
    await network.passTime(2 * DAY_S);
    await network.addBlock([network.makeRequest('proof-only')]);
    await network.prove(network.addParty('prover'));
    network.finalize();
    await network.mine(3);
  };

  it.each([
    ['without restarts', []],
    ['with a restart before L1 mines it', ['sent']],
    ['with a restart before an L2 block has it', ['mined']],
    ['with a restart before it is proven', ['included']],
    ['with restarts at each step', ['sent', 'mined', 'included']],
  ])('gets paid for one, %s', async (_, restarts) => {
    await start();
    const request = await network.addPendingRequest('execution');
    const restartAfter = async (step: string) => {
      if (restarts.includes(step)) {
        await alice.restart();
      }
    };
    await network.act();
    await expect(getExecutionsSent()).resolves.toHaveLength(1);
    const { committed, available } = alice.getInFlight();
    expect(committed).toBeGreaterThan(0n);
    expect(available).toEqual(LIMIT - committed);

    await restartAfter('sent');
    await network.mine(6);
    await expect(network.isExecuted(request)).resolves.toBe(true);
    await restartAfter('mined');
    await network.act();
    await network.includeTx(request.txHash);
    await network.act();
    await restartAfter('included');
    await network.mine(2);
    const cost = await getCost((await getExecutionsSent())[0]);
    expect(cost).toBeLessThan(committed);
    expect(alice.getInFlight()).toEqual({ committed: cost, available: LIMIT - cost });

    await settle(request);
    expect(alice.getInFlight()).toEqual(NOTHING_IN_FLIGHT);
    await expect(getExecutionsSent()).resolves.toHaveLength(1);
    const { fee, payment, credit } = await network.getShares(request);
    await expect(network.getBalances()).resolves.toMatchObject({
      earned: { alice: payment, protocol: fee },
      credits: { app: credit },
      reserved: 0n,
    });
  });

  it.each(['l2-block', 'l1-checkpoint'] as const)(
    'does not execute one earlier than the timing %s because of a limit',
    async timing => {
      alice = await network.addOperator('alice', { timing, maxInFlightWei: LIMIT });
      const request = await network.addPendingRequest('execution');
      await network.mine(2);
      expect(network.simulatedTxs).toEqual([]);
      await expect(alice.getSent()).resolves.toEqual([]);

      await network.includeTx(request.txHash);
      if (timing === 'l1-checkpoint') {
        await network.mine(2);
        await expect(alice.getSent()).resolves.toEqual([]);
        await network.checkpoint();
      }
      await network.act();
      await expect(getExecutionsSent()).resolves.toHaveLength(1);
      expect(alice.getInFlight().committed).toBeGreaterThan(0n);
      await network.mineUntil(() => network.isExecuted(request), 'the execution');
      await settle(request);
      expect(alice.getInFlight()).toEqual(NOTHING_IN_FLIGHT);
    },
  );

  it('counts what one that is never paid cost, until no block can have its request', async () => {
    await start();
    const request = await network.addPendingRequest('execution');
    await network.act();
    await network.mine(6);
    await expect(network.isExecuted(request)).resolves.toBe(true);
    network.pendingTxs.clear();
    await network.mine(2);
    const cost = await getCost((await getExecutionsSent())[0]);
    expect(alice.getInFlight()).toEqual({ committed: cost, available: LIMIT - cost });
    await alice.restart();
    expect(alice.getInFlight()).toEqual({ committed: cost, available: LIMIT - cost });

    await letExpire();
    expect(alice.getInFlight()).toEqual(NOTHING_IN_FLIGHT);
  });

  describe.each([
    ['without restarts', () => Promise.resolve()],
    ['with a restart after each step', () => alice.restart()],
  ])('while the proof is not final, %s', (_, afterStep) => {
    /** Neither settles nor collects, so that only executions use the accounts. */
    const settlement = { maxAgeS: 365 * DAY_S, minAmountWei: 10n ** 30n };
    /** The root of the Outbox that a proof writes is there from the parent of its block, so a reorg removes both. */
    const PROOF_BLOCKS = 2;

    const step = async (change: () => unknown) => {
      await change();
      await network.act();
      await afterStep();
      return alice.getInFlight();
    };
    const prove = () => network.prove(network.addParty('prover'));

    it.each(['executes its request', 'reverts'])(
      'counts what an execution that %s cost until L1 has the proof, and again if a reorg removes the proof',
      async outcome => {
        await start(LIMIT, { settlement });
        const request = await network.addPendingRequest('execution');
        await network.act();
        if (outcome === 'reverts') {
          await network.l1.cheatCodes.rpcCall('anvil_setCode', [request.payload!.target.toString(), '0x5f5ffd']);
        }
        await network.mine(1);
        await network.includeTx(request.txHash);
        const [sent] = await getExecutionsSent();
        const cost = await getCost(sent);
        await expect(network.isExecuted(request)).resolves.toBe(outcome === 'executes its request');
        const counted = { committed: cost, available: LIMIT - cost };
        await expect(step(() => network.mine(PROOF_BLOCKS))).resolves.toEqual(counted);

        await expect(step(prove)).resolves.toEqual(NOTHING_IN_FLIGHT);

        const orphan = () => network.l1.cheatCodes.reorgWithReplacement(PROOF_BLOCKS);
        await expect(step(orphan)).resolves.toEqual(counted);
        await expect(step(prove)).resolves.toEqual(NOTHING_IN_FLIGHT);
      },
    );

    it('counts in full an execution that an L1 reorg removes together with the proof', async () => {
      await start(LIMIT, { settlement });
      const request = await network.addPendingRequest('execution');
      await network.act();
      const { committed } = alice.getInFlight();
      await network.mine(1);
      await network.includeTx(request.txHash);
      await expect(step(prove)).resolves.toEqual(NOTHING_IN_FLIGHT);

      alice.dropsTransactions = true;
      await step(() => network.l1.cheatCodes.reorgWithReplacement(PROOF_BLOCKS));
      await expect(network.isExecuted(request)).resolves.toBe(false);
      expect(alice.getInFlight().committed).toBeGreaterThanOrEqual(committed);
      // The proof goes first this time.
      await step(prove);
      expect(alice.getInFlight().committed).toBeGreaterThanOrEqual(committed);
      alice.dropsTransactions = false;
      await network.mineUntil(() => network.isExecuted(request), 'the execution');
      await expect(step(() => {})).resolves.toEqual(NOTHING_IN_FLIGHT);
    });

    it('counts in full an execution that can still be mined after the proof', async () => {
      await start(LIMIT, { settlement });
      alice.dropsTransactions = true;
      const request = await network.addPendingRequest('execution');
      await network.act();
      const { committed } = alice.getInFlight();
      await network.includeTx(request.txHash);
      await step(prove);
      expect(alice.getInFlight().committed).toBeGreaterThanOrEqual(committed);
      alice.dropsTransactions = false;
      await network.mineUntil(() => network.isExecuted(request), 'the execution');
      await expect(step(() => {})).resolves.toEqual(NOTHING_IN_FLIGHT);
    });
  });

  it('waits to execute another request until the first one is proven, if there is no room for both', async () => {
    await start();
    const request = await network.addPendingRequest('execution');
    await network.act();
    const { committed } = alice.getInFlight();
    await network.mine(1);
    const cost = await getCost((await getExecutionsSent())[0]);

    // Without what the first one cost, there is room for another.
    alice.setMaxInFlight(committed + cost / 2n);
    await alice.restart();
    const other = await network.addPendingRequest('execution');
    await network.mine(3);
    await expect(getExecutionsSent()).resolves.toHaveLength(1);
    await network.includeTx(request.txHash);
    await network.prove(network.addParty('prover'));
    await network.act();
    await network.mineUntil(() => network.isExecuted(other), 'the execution');
  });

  it('counts what it signed without a limit once the operator sets one', async () => {
    alice = await network.addOperator('alice', { timing: 'l2-block' });
    alice.dropsTransactions = true;
    await network.addRequest('execution');
    await network.act();
    const { committed, available } = alice.getInFlight();
    expect(committed).toBeGreaterThan(0n);
    expect(available).toBeUndefined();
    alice.setMaxInFlight(LIMIT);
    await alice.restart();
    expect(alice.getInFlight()).toEqual({ committed, available: LIMIT - committed });
  });

  it('uses the account whose transaction takes most of the limit for another request, after a restart', async () => {
    await start();
    await network.addPendingRequest('execution');
    await network.act();
    const { committed } = alice.getInFlight();
    const [{ hash }] = await getExecutionsSent();
    await network.l1.cheatCodes.rpcCall('anvil_dropTransaction', [hash]);
    network.pendingTxs.clear();
    await network.mine(1);

    alice.setMaxInFlight((committed * 3n) / 2n);
    await alice.restart();
    const other = await network.addPendingRequest('execution');
    await network.mineUntil(() => network.isExecuted(other), 'the execution', 5);
    const [first, second] = await getExecutionsSent();
    expect([second.from, second.nonce]).toEqual([first.from, first.nonce]);
  });

  it('gets the limit back if neither the transactions nor their requests land', async () => {
    await start();
    alice.dropsTransactions = true;
    await Promise.all([network.addPendingRequest('execution'), network.addPendingRequest('execution')]);
    await network.act();
    await expect(getExecutionsSent()).resolves.toHaveLength(2);
    const { committed } = alice.getInFlight();
    network.pendingTxs.clear();
    // Both can still be mined, so they count for as long as their nonces are free.
    await letExpire();
    expect(alice.getInFlight()).toEqual({ committed, available: LIMIT - committed });

    alice.dropsTransactions = false;
    const others = await Promise.all([network.addPendingRequest('execution'), network.addPendingRequest('execution')]);
    for (const other of others) {
      await network.mineUntil(() => network.isExecuted(other), 'the execution');
    }
    for (const { txHash } of others) {
      await network.includeTx(txHash);
    }
    await network.act();
    await network.mine(6);
    const costs = await Promise.all((await getExecutionsSent()).slice(-2).map(getCost));
    const spent = costs[0] + costs[1];
    expect(alice.getInFlight()).toEqual({ committed: spent, available: LIMIT - spent });
    await settle(others[0]);
    expect(alice.getInFlight()).toEqual(NOTHING_IN_FLIGHT);
  });

  it('waits for the final block of a transaction that the operator sent with the nonce of an execution', async () => {
    await start();
    const { publicClient, cheatCodes } = network.l1;
    alice.dropsTransactions = true;
    await network.addPendingRequest('execution');
    await network.act();
    network.pendingTxs.clear();
    const { committed } = alice.getInFlight();
    const [{ from: address, nonce }] = await getExecutionsSent();
    await cheatCodes.startImpersonating(EthAddress.fromString(address));
    await publicClient.request({
      method: 'eth_sendTransaction' as never,
      params: [{ from: address, to: address }] as never,
    });
    await network.mine(1);
    await expect(publicClient.getTransactionCount({ address })).resolves.toEqual(nonce + 1);
    expect(alice.getInFlight().committed).toEqual(committed);
    await network.mineUntil(() => alice.getInFlight().committed === 0n, 'the transaction to be final');
    const [{ number: final }, { number: last }] = await Promise.all([
      publicClient.getBlock({ blockTag: 'finalized' }),
      publicClient.getBlock(),
    ]);
    expect(final).toBeLessThan(last);
    await expect(publicClient.getTransactionCount({ address, blockNumber: final })).resolves.toEqual(nonce + 1);
  });

  it('counts a transaction once at its highest price when it is replaced', async () => {
    await start();
    alice.dropsTransactions = true;
    const request = await network.addPendingRequest('execution');
    await network.act();
    const before = alice.getInFlight();
    await network.l1.cheatCodes.setNextBlockBaseFeePerGas(parseGwei('20'));
    await network.mineUntil(async () => (await getExecutionsSent()).length > 1, 'the replacement');
    const sent = await getExecutionsSent();
    expect(new Set(sent.map(({ from, nonce }: SentTransaction) => `${from}:${nonce}`)).size).toEqual(1);
    const { committed } = alice.getInFlight();
    expect(committed).toBeGreaterThan(before.committed);
    const costs = alice.getAttempts().map(({ gasLimit, maxFeePerGas }) => gasLimit * maxFeePerGas);
    expect(committed).toEqual(maxBigint(...costs));

    alice.dropsTransactions = false;
    await network.mineUntil(() => network.isExecuted(request), 'the execution');
    await network.includeTx(request.txHash);
    await network.act();
    await settle(request);
    expect(alice.getInFlight()).toEqual(NOTHING_IN_FLIGHT);
  });

  it('executes a request once although an L2 reorg takes its block away', async () => {
    await start();
    const request = await network.addPendingRequest('execution');
    await network.act();
    await network.mine(3);
    await network.includeTx(request.txHash);
    await network.act();
    network.prune(0);
    await network.mine(3);
    expect(alice.getInFlight().committed).toBeGreaterThan(0n);
    await network.includeTx(request.txHash);
    await network.act();
    await settle(request);
    expect(alice.getInFlight()).toEqual(NOTHING_IN_FLIGHT);
    await expect(getExecutionsSent()).resolves.toHaveLength(1);
    await expect(network.getExecutions(request)).resolves.toHaveLength(1);
  });

  it('still counts an execution that an L1 reorg undoes, until it is paid', async () => {
    await start();
    const { cheatCodes } = network.l1;
    const request = await network.addPendingRequest('execution');
    await network.act();
    await network.mine(1);
    await expect(network.isExecuted(request)).resolves.toBe(true);
    const { committed } = alice.getInFlight();
    await cheatCodes.reorgWithReplacement(1);
    await expect(network.isExecuted(request)).resolves.toBe(false);
    await network.mineUntil(() => network.isExecuted(request), 'the execution');
    expect(alice.getInFlight().committed).toBeGreaterThanOrEqual(committed);
    await network.includeTx(request.txHash);
    await network.act();
    await settle(request);
    expect(alice.getInFlight()).toEqual(NOTHING_IN_FLIGHT);
    await expect(network.getExecutions(request)).resolves.toHaveLength(1);
  });

  it('risks no more than the limit with several accounts and requests at once', async () => {
    await start();
    await network.addPendingRequest('execution');
    await network.act();
    const { committed: cost } = alice.getInFlight();
    network.pendingTxs.clear();
    await alice.destroy();

    const limit = (cost * 3n) / 2n;
    alice = await network.addOperator('alice again', { timing: 'mempool', maxInFlightWei: limit });
    const requests = await Promise.all(times(4, () => network.addPendingRequest('execution')));
    await network.act();
    await expect(getExecutionsSent()).resolves.toHaveLength(1);
    for (let i = 0; i < 8; i++) {
      await network.mine();
      expect(alice.getInFlight().committed).toBeLessThanOrEqual(limit);
    }
    for (const { txHash } of requests) {
      await network.includeTx(txHash);
    }
    await network.prove(network.addParty('prover'));
    for (const request of requests) {
      await network.mineUntil(() => network.isSettled(request), 'the settlement');
    }
    expect(alice.getInFlight()).toEqual({ committed: 0n, available: limit });
  });

  it('pays one of two relayers that try at once, and both have their limit back once it is proven', async () => {
    await start();
    const bob = await network.addOperator('bob', { timing: 'mempool', maxInFlightWei: LIMIT });
    const request = await network.addPendingRequest('execution');
    await network.act();
    await expect(getExecutionsSent(alice)).resolves.toHaveLength(1);
    await expect(getExecutionsSent(bob)).resolves.toHaveLength(1);
    await network.mine(6);
    const [{ payee }, ...others] = await network.getExecutions(request);
    expect(others).toEqual([]);
    for (const operator of [alice, bob]) {
      const cost = await getCost((await getExecutionsSent(operator))[0]);
      expect(operator.getInFlight()).toEqual({ committed: cost, available: LIMIT - cost });
    }

    await network.includeTx(request.txHash);
    await network.act();
    await network.prove(network.addParty('prover'));
    await network.act();
    expect([alice, bob].map(operator => operator.getInFlight())).toEqual([NOTHING_IN_FLIGHT, NOTHING_IN_FLIGHT]);
    await network.mineUntil(() => network.isSettled(request), 'the settlement');
    const loser = payee.equals(alice.payee) ? bob : alice;
    await expect(getExecutionsSent(loser)).resolves.toHaveLength(1);
  });

  describe('does not send', () => {
    it('anything, nor simulate it, if the operator does not say to', async () => {
      alice = await network.addOperator('alice');
      const request = await network.addPendingRequest('execution');
      await network.mine(2);
      expect(network.simulatedTxs).toEqual([]);
      await expect(alice.getSent()).resolves.toEqual([]);
      await network.includeTx(request.txHash);
      await network.act();
      await expect(getExecutionsSent()).resolves.toHaveLength(1);
    });

    it('a request that needs a proof before that proof', async () => {
      await start();
      const [proven, own] = [
        await network.addPendingRequest('execution', {}, { flags: RelayFlag.REQUIRE_PROVEN }),
        (await network.addPendingTx([network.makeRequest('execution', {}, { messages: [new Fr(5)] })], [new Fr(5)]))[0],
      ];
      await network.mine(2);
      expect(network.simulatedTxs).toEqual([]);
      await network.includeTx(proven.txHash);
      await network.includeTx(own.txHash);
      await network.mine(2);
      await expect(getExecutionsSent()).resolves.toEqual([]);
      expect(alice.getInFlight()).toEqual(NOTHING_IN_FLIGHT);
      await network.prove(network.addParty('prover'));
      await network.mineUntil(() => network.isExecuted(proven), 'the execution');
      await network.mineUntil(() => network.isExecuted(own), 'the execution');
      expect(alice.getInFlight()).toEqual(NOTHING_IN_FLIGHT);
    });

    it('a request of a transaction that fails in the next block', async () => {
      await start();
      const request = await network.addPendingRequest('execution');
      const pending = network.pendingTxs.get(request.txHash.toString())!;
      const revertCode = RevertCode.REVERTED;
      pending.effects = TxEffect.from({ ...pending.effects, revertCode, l2ToL1Msgs: [], publicLogs: [] });
      await network.mine(2);
      expect(network.simulatedTxs).toHaveLength(1);
      await expect(alice.getSent()).resolves.toEqual([]);
      expect(alice.getInFlight().committed).toEqual(0n);
    });

    it('a request whose transaction leaves the mempool right before the signature', async () => {
      await start();
      const { getTxStatus } = network.pendingTxSource;
      network.pendingTxSource.getTxStatus = () => Promise.resolve('deleted');
      await network.addPendingRequest('execution');
      await network.act();
      expect(network.simulatedTxs).toHaveLength(1);
      await expect(alice.getSent()).resolves.toEqual([]);
      expect(alice.getAttempts()).toEqual([]);
      expect(alice.getInFlight().committed).toEqual(0n);
      network.pendingTxSource.getTxStatus = getTxStatus;
      await network.mine(1);
      await expect(getExecutionsSent()).resolves.toHaveLength(1);
    });

    it('what it signed if the transaction leaves the mempool in the meantime, but still counts it', async () => {
      await start();
      const { getTxStatus } = network.pendingTxSource;
      let isGone = false;
      network.pendingTxSource.getTxStatus = txHash => {
        const status = isGone ? Promise.resolve('deleted' as const) : getTxStatus(txHash);
        isGone = true;
        return status;
      };
      await network.addPendingRequest('execution');
      await network.act();
      await expect(alice.getSent()).resolves.toEqual([]);
      expect(alice.getAttempts()).toHaveLength(1);
      expect(alice.getInFlight().committed).toBeGreaterThan(0n);
    });
  });
});
