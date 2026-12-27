import { describeWithAnvil } from '@aztec-labs/ethereum/test';
import { maxBigint } from '@aztec-labs/foundation/bigint';
import { times } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { RelayFlag, unpackRelayTerms } from '@aztec-labs/relay-lib';
import { RevertCode } from '@aztec-labs/stdlib/avm';
import { TxEffect } from '@aztec-labs/stdlib/tx';
import { jest } from '@jest/globals';
import { parseGwei } from 'viem';

import type { RelayCall } from './call-assembler.js';
import type { SentTransaction, TestOperator } from './test/operator.js';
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

  const start = async (maxExposureWei = LIMIT) =>
    (alice = await network.addOperator('alice', { timing: 'mempool', exposure: { maxExposureWei } }));

  const getExecutionsSent = async (operator = alice) =>
    (await operator.getSent()).filter(({ action }) => action === 'execute');

  /** Returns what a mined transaction cost. */
  const getCost = async ({ hash }: Pick<SentTransaction, 'hash'>) => {
    const { gasUsed, effectiveGasPrice } = await network.l1.publicClient.getTransactionReceipt({ hash });
    return gasUsed * effectiveGasPrice;
  };

  const isFinal = ({ open }: { open: bigint }) => open === 0n;

  /** Proves the request, whose block becomes final on L1, and lets the relayer settle it. */
  const settle = async (request: TestRequest) => {
    await network.prove(network.addParty('prover'));
    await network.mineUntil(() => network.isSettled(request), 'the settlement');
    network.finalize();
    await network.mineUntil(() => isFinal(alice.getExposure()!), 'the payment to be final');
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
    const { open, free } = alice.getExposure()!;
    expect(open).toBeGreaterThan(0n);
    expect(free).toEqual(LIMIT - open);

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
    expect(cost).toBeLessThan(open);
    expect(alice.getExposure()).toEqual({ open: cost, lost: 0n, free: LIMIT - cost });

    await settle(request);
    expect(alice.getExposure()).toEqual({ open: 0n, lost: 0n, free: LIMIT });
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
      alice = await network.addOperator('alice', { timing, exposure: { maxExposureWei: LIMIT } });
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
      expect(alice.getExposure()!.open).toBeGreaterThan(0n);
      await network.mineUntil(() => network.isExecuted(request), 'the execution');
      await settle(request);
      expect(alice.getExposure()).toEqual({ open: 0n, lost: 0n, free: LIMIT });
    },
  );

  it('loses for good what one that is never paid costs, until the operator forgives it', async () => {
    await start();
    const request = await network.addPendingRequest('execution');
    await network.act();
    await network.mine(6);
    await expect(network.isExecuted(request)).resolves.toBe(true);
    network.pendingTxs.clear();
    await network.mine(2);
    const cost = await getCost((await getExecutionsSent())[0]);
    expect(alice.getExposure()).toEqual({ open: cost, lost: 0n, free: LIMIT - cost });

    await letExpire();
    const lost = { open: 0n, lost: cost, free: LIMIT - cost };
    expect(alice.getExposure()).toEqual(lost);
    await alice.restart();
    expect(alice.getExposure()).toEqual(lost);

    alice.setExposure({ maxExposureWei: LIMIT, refillId: 'first' });
    await alice.restart();
    expect(alice.getExposure()).toEqual({ open: 0n, lost: 0n, free: LIMIT });
  });

  it('gets the limit back if neither the transactions nor their requests land', async () => {
    await start();
    alice.dropsTransactions = true;
    await Promise.all([network.addPendingRequest('execution'), network.addPendingRequest('execution')]);
    await network.act();
    await expect(getExecutionsSent()).resolves.toHaveLength(2);
    const { open } = alice.getExposure()!;
    network.pendingTxs.clear();
    // Both can still be mined, so they count for as long as their nonces are free.
    await letExpire();
    expect(alice.getExposure()).toEqual({ open, lost: 0n, free: LIMIT - open });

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
    expect(alice.getExposure()).toEqual({ open: spent, lost: 0n, free: LIMIT - spent });
    await settle(others[0]);
    expect(alice.getExposure()).toEqual({ open: 0n, lost: 0n, free: LIMIT });
  });

  it('waits for the final block of a transaction that the operator sent with a nonce that was reserved', async () => {
    await start();
    const { publicClient, cheatCodes } = network.l1;
    const [paid, unsigned] = [
      await network.addPendingRequest('execution'),
      await network.addPendingRequest('execution'),
    ];
    await network.act();
    const [{ from: address }] = await getExecutionsSent();
    await network.mine(3);
    for (const { txHash } of [paid, unsigned]) {
      await network.includeTx(txHash);
    }
    await settle(paid);
    expect(alice.getExposure()!.open).toEqual(0n);

    const nonce = await publicClient.getTransactionCount({ address });
    // The relayer reserved this, and stopped before it signed anything.
    const { core } = network.makeRequest('execution');
    const call = { request: { id: Fr.random() }, terms: unpackRelayTerms(core) } as Partial<RelayCall> as RelayCall;
    const sender = EthAddress.fromString(address);
    await alice.exposureTracker.reserve(call, { sender, nonce, maxSpend: 5n });
    await network.act();
    expect(alice.getExposure()!.open).toEqual(5n);
    await cheatCodes.startImpersonating(sender);
    await publicClient.request({
      method: 'eth_sendTransaction' as never,
      params: [{ from: address, to: address }] as never,
    });
    await network.mine(1);
    await expect(publicClient.getTransactionCount({ address })).resolves.toEqual(nonce + 1);
    expect(alice.getExposure()!.open).toEqual(5n);
    await network.mine(6);
    expect(alice.getExposure()).toEqual({ open: 0n, lost: 0n, free: LIMIT });
  });

  it('counts a transaction once at its highest price when it is replaced', async () => {
    await start();
    alice.dropsTransactions = true;
    const request = await network.addPendingRequest('execution');
    await network.act();
    const before = alice.getExposure()!;
    await network.l1.cheatCodes.setNextBlockBaseFeePerGas(parseGwei('20'));
    await network.mineUntil(async () => (await getExecutionsSent()).length > 1, 'the replacement');
    const sent = await getExecutionsSent();
    expect(new Set(sent.map(({ from, nonce }: SentTransaction) => `${from}:${nonce}`)).size).toEqual(1);
    const { open, lost } = alice.getExposure()!;
    expect(lost).toEqual(0n);
    expect(open).toBeGreaterThan(before.open);
    const costs = alice.getAttempts().map(({ gasLimit, maxFeePerGas }) => gasLimit * maxFeePerGas);
    expect(open).toEqual(maxBigint(...costs));

    alice.dropsTransactions = false;
    await network.mineUntil(() => network.isExecuted(request), 'the execution');
    await network.includeTx(request.txHash);
    await network.act();
    await settle(request);
    expect(alice.getExposure()).toEqual({ open: 0n, lost: 0n, free: LIMIT });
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
    expect(alice.getExposure()!.open).toBeGreaterThan(0n);
    await network.includeTx(request.txHash);
    await network.act();
    await settle(request);
    expect(alice.getExposure()).toEqual({ open: 0n, lost: 0n, free: LIMIT });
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
    const { open } = alice.getExposure()!;
    await cheatCodes.reorgWithReplacement(1);
    await expect(network.isExecuted(request)).resolves.toBe(false);
    await network.mineUntil(() => network.isExecuted(request), 'the execution');
    expect(alice.getExposure()!.open).toBeGreaterThanOrEqual(open);
    expect(alice.getExposure()!.lost).toEqual(0n);
    await network.includeTx(request.txHash);
    await network.act();
    await settle(request);
    expect(alice.getExposure()).toEqual({ open: 0n, lost: 0n, free: LIMIT });
    await expect(network.getExecutions(request)).resolves.toHaveLength(1);
  });

  it('risks no more than the limit with several accounts and requests at once', async () => {
    await start();
    await network.addPendingRequest('execution');
    await network.act();
    const { open: cost } = alice.getExposure()!;
    network.pendingTxs.clear();
    await alice.destroy();

    const limit = (cost * 3n) / 2n;
    alice = await network.addOperator('alice again', { timing: 'mempool', exposure: { maxExposureWei: limit } });
    const requests = await Promise.all(times(4, () => network.addPendingRequest('execution')));
    await network.act();
    await expect(getExecutionsSent()).resolves.toHaveLength(1);
    for (let i = 0; i < 8; i++) {
      await network.mine();
      const { open, lost } = alice.getExposure()!;
      expect(open + lost).toBeLessThanOrEqual(limit);
    }
    for (const { txHash } of requests) {
      await network.includeTx(txHash);
    }
    await network.prove(network.addParty('prover'));
    for (const request of requests) {
      await network.mineUntil(() => network.isSettled(request), 'the settlement');
    }
    network.finalize();
    await network.mineUntil(() => isFinal(alice.getExposure()!), 'the payments to be final');
    expect(alice.getExposure()).toEqual({ open: 0n, lost: 0n, free: limit });
  });

  it('pays one of two relayers that try at once, and both know what they lost', async () => {
    await start();
    const bob = await network.addOperator('bob', { timing: 'mempool', exposure: { maxExposureWei: LIMIT } });
    const request = await network.addPendingRequest('execution');
    await network.act();
    await expect(getExecutionsSent(alice)).resolves.toHaveLength(1);
    await expect(getExecutionsSent(bob)).resolves.toHaveLength(1);
    await network.mine(6);
    const [{ payee }, ...others] = await network.getExecutions(request);
    expect(others).toEqual([]);
    const [winner, loser] = payee.equals(alice.payee) ? [alice, bob] : [bob, alice];
    const [{ hash }] = await getExecutionsSent(loser);
    const { status } = await network.l1.publicClient.getTransactionReceipt({ hash });

    await network.includeTx(request.txHash);
    await network.act();
    await network.prove(network.addParty('prover'));
    await network.mineUntil(() => network.isSettled(request), 'the settlement');
    network.finalize();
    await network.mineUntil(() => isFinal(alice.getExposure()!) && isFinal(bob.getExposure()!), 'both to know');
    expect(winner.getExposure()).toEqual({ open: 0n, lost: 0n, free: LIMIT });
    expect(loser.getExposure()!.lost).toEqual(status === 'reverted' ? await getCost({ hash }) : 0n);
    await expect(getExecutionsSent(loser)).resolves.toHaveLength(1);
  });

  describe('does not send', () => {
    it('anything, nor simulate it, if the operator does not accept a loss', async () => {
      alice = await network.addOperator('alice');
      const request = await network.addPendingRequest('execution');
      await network.mine(2);
      expect(network.simulatedTxs).toEqual([]);
      expect(alice.getExposure()).toBeUndefined();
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
      expect(alice.getExposure()).toEqual({ open: 0n, lost: 0n, free: LIMIT });
      await network.prove(network.addParty('prover'));
      await network.mineUntil(() => network.isExecuted(proven), 'the execution');
      await network.mineUntil(() => network.isExecuted(own), 'the execution');
      // They could still revert after an L1 reorg.
      expect(alice.getExposure()!.open).toBeGreaterThan(0n);
      network.finalize();
      await network.mineUntil(() => isFinal(alice.getExposure()!), 'the executions to be final');
      expect(alice.getExposure()).toEqual({ open: 0n, lost: 0n, free: LIMIT });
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
      expect(alice.getExposure()!.open).toEqual(0n);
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
      expect(alice.getExposure()!.open).toEqual(0n);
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
      expect(alice.getExposure()!.open).toBeGreaterThan(0n);
    });
  });
});
