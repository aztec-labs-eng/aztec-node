import { describeWithAnvil } from '@aztec-labs/ethereum/test';
import { chunk, times } from '@aztec-labs/foundation/collection';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { jest } from '@jest/globals';
import { parseGwei } from 'viem';

import type { TestOperator } from './test/operator.js';
import { TestNetworkL1, type TestRelayNetwork, type TestRequest } from './test/relay_network.js';

const AZTEC = 10n ** 18n;
const DAY_S = 24 * 3600;

describeWithAnvil('the accounts of a relayer that always has requests to execute', () => {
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

  const countActions = async (operator: TestOperator, action: string) =>
    (await operator.getActions()).filter(other => other === action).length;

  describe.each([1, 2])('with %s account(s)', accountCount => {
    let operator: TestOperator;

    const start = async (settlement: { maxAgeS: number }) => {
      operator = await network.addOperator('operator', {
        accountCount,
        settlement: { minAmountWei: 10n ** 30n, proverIds: [prover], recordProofs: true, ...settlement },
      });
    };

    /** Adds more requests than what the accounts can execute in some blocks. */
    const addDemand = async (blocks: number) => {
      const requests = times((blocks + 1) * accountCount, () => network.makeRequest('execution'));
      for (const some of chunk(requests, 5)) {
        await network.addBlock(some);
      }
    };

    it('records a proof before new executions', async () => {
      await start({ maxAgeS: 7 * DAY_S });
      await network.addRequest('proof-only', { latencyTip: 1000n * AZTEC });
      await network.prove(prover);
      await addDemand(6);
      await network.act();
      // The first executions may already have the accounts.
      await network.mine(2);
      await expect(countActions(operator, 'recordProvenCheckpoint')).resolves.toEqual(1);
      const executed = await countActions(operator, 'execute');
      await network.mine(2);
      await expect(countActions(operator, 'recordProvenCheckpoint')).resolves.toEqual(1);
      await expect(countActions(operator, 'execute')).resolves.toBeGreaterThan(executed);

      await network.mine(1);
      await network.proveLaterEpoch();
      await network.passTime(8 * DAY_S);
      await network.mineUntil(async () => (await network.getClaimable(prover)) === 0n, 'the collection');
      const { earned } = await network.getBalances();
      expect(earned.prover).toBeGreaterThan(0n);
    });

    it('only lets some executions go before a settlement that is overdue', async () => {
      await start({ maxAgeS: DAY_S });
      const [old] = await network.addBlock([network.makeRequest('execution')]);
      await network.act();
      await network.mine(2);
      await network.prove(prover);
      // Leaves a few blocks before it is old enough.
      await network.passTime(DAY_S - 120);
      await addDemand(30);
      await network.mine(4);
      await expect(network.isSettled(old)).resolves.toBe(false);

      const before = await countActions(operator, 'execute');
      const getExecuted = async () => (await countActions(operator, 'execute')) - before;
      await network.mineUntil(() => network.isSettled(old), 'the settlement', 20);
      const beforeSettlement = await getExecuted();
      expect(beforeSettlement).toBeGreaterThan(5);
      await network.mine(3);
      await expect(getExecuted()).resolves.toBeGreaterThan(beforeSettlement);
    });
  });

  describe('with one account, held by an execution that waits for cheaper gas', () => {
    const LIMIT = AZTEC;
    let operator: TestOperator;
    let held: TestRequest;
    /** How many transactions the operator sent before the one of the held execution. */
    let before: number;

    /** Mines blocks in which the call of the held execution costs more than what it pays. */
    const mineExpensive = async (count: number) => {
      for (let i = 0; i < count; i++) {
        // It goes down by itself after each block, which is what the relayer expects.
        const { baseFeePerGas } = await network.l1.publicClient.getBlock();
        if (baseFeePerGas! < parseGwei('35')) {
          await network.l1.cheatCodes.setNextBlockBaseFeePerGas(parseGwei('80'));
        }
        await network.mine();
      }
    };

    const start = async (settlement: { maxAgeS: number; minAmountWei?: bigint }) => {
      operator = await network.addOperator('operator', {
        accountCount: 1,
        exposure: { maxExposureWei: LIMIT },
        settlement: { minAmountWei: 10n ** 30n, proverIds: [prover], recordProofs: true, ...settlement },
      });
    };

    const holdAccount = async () => {
      before = (await operator.getSent()).length;
      operator.dropsTransactions = true;
      held = await network.addRequest('execution');
      await network.act();
      expect((await operator.getActions()).slice(before)).toEqual(['execute']);
      expect(operator.getExposure()!.open).toBeGreaterThan(0n);
      operator.dropsTransactions = false;
    };

    /** Checks that the nonce of the held execution was used by something else, and that the execution goes after that. */
    const expectExecutedLater = async (action: string) => {
      const [first, ...others] = (await operator.getSent()).slice(before);
      const winner = others.find(({ nonce }) => nonce === first.nonce);
      expect(winner?.action).toEqual(action);
      await network.mineUntil(() => network.isExecuted(held), 'the execution', 120);
      await network.mine(3);
      const executions = (await operator.getSent()).slice(before).filter(({ action }) => action === 'execute');
      expect(executions.map(({ nonce }) => nonce)).toEqual([first.nonce, first.nonce + 1]);
      await expect(network.getExecutions(held)).resolves.toHaveLength(1);
    };

    it('records a proof with it, and executes the request later, once', async () => {
      await start({ maxAgeS: 7 * DAY_S });
      await network.addRequest('proof-only', { latencyTip: 100_000n * AZTEC });
      await holdAccount();
      const { open } = operator.getExposure()!;
      await network.prove(prover);
      await mineExpensive(3);
      await expect(countActions(operator, 'recordProvenCheckpoint')).resolves.toEqual(1);
      await expect(countActions(operator, 'execute')).resolves.toEqual(1);
      // The signature is valid until the nonce is used for good.
      expect(operator.getExposure()).toEqual({ open, lost: 0n, free: LIMIT - open });
      await network.mineUntil(() => operator.getExposure()!.open === 0n, 'the end of the reservation', 120);
      expect(operator.getExposure()).toEqual({ open: 0n, lost: 0n, free: LIMIT });
      await expectExecutedLater('recordProvenCheckpoint');
    });

    /** Leaves the payment of an execution ready to be settled. */
    const addProven = async () => {
      const request = await network.addRequest('execution', { relayTip: 10_000n * AZTEC });
      await network.act();
      await network.mine(2);
      await network.prove(prover);
      return request;
    };

    it('settles with it once that is overdue and its turn comes, and executes the request later, once', async () => {
      await start({ maxAgeS: DAY_S });
      const old = await addProven();
      // Leaves a few blocks before it is old enough.
      await network.passTime(DAY_S - 120);
      await holdAccount();
      await mineExpensive(20);
      await expect(network.isSettled(old)).resolves.toBe(false);
      await mineExpensive(20);
      await expect(network.isSettled(old)).resolves.toBe(true);
      await expectExecutedLater('settle');
    });

    it('does not settle with it what is not overdue', async () => {
      await start({ maxAgeS: 7 * DAY_S, minAmountWei: 0n });
      const old = await network.addRequest('execution', { relayTip: 10_000n * AZTEC });
      await network.act();
      await network.mine(2);
      await holdAccount();
      await network.prove(prover);
      await mineExpensive(30);
      await expect(network.isSettled(old)).resolves.toBe(false);
      await network.mineUntil(() => network.isExecuted(held), 'the execution');
      await network.mineUntil(() => network.isSettled(old), 'the settlement');
      expect((await operator.getActions()).slice(before)).toEqual(['execute', 'execute', 'settle']);
    });

    it('pays enough to replace its transaction in the mempool, even if gas is cheaper now', async () => {
      await start({ maxAgeS: 7 * DAY_S });
      await network.addRequest('proof-only', { latencyTip: 100_000n * AZTEC });
      await network.l1.cheatCodes.setNextBlockBaseFeePerGas(parseGwei('8'));
      await network.mineOnly();
      await holdAccount();
      // Its call reverts from now on.
      await network.l1.cheatCodes.rpcCall('anvil_setCode', [held.payload!.target.toString(), '0x5f5ffd']);
      await network.prove(prover);
      await network.l1.cheatCodes.setNextBlockBaseFeePerGas(parseGwei('1'));
      await network.mine(3);
      const [execution, record] = await operator.getSent();
      expect(record).toMatchObject({ action: 'recordProvenCheckpoint', nonce: execution.nonce });
      expect(record.maxFeePerGas * 10n).toBeGreaterThanOrEqual(execution.maxFeePerGas * 11n);
    });
  });

  it('does not take the nonce of an execution that missed its block to record a proof', async () => {
    const operator = await network.addOperator('operator', {
      accountCount: 1,
      settlement: { minAmountWei: 10n ** 30n, maxAgeS: 7 * DAY_S, proverIds: [prover], recordProofs: true },
    });
    operator.dropsTransactions = true;
    const missed = await network.addRequest('execution');
    await network.act();
    await network.addRequest('proof-only', { latencyTip: 1000n * AZTEC });
    await network.prove(prover);
    await network.addBlock(times(3, () => network.makeRequest('execution')));
    await network.mine(2);
    await expect(countActions(operator, 'recordProvenCheckpoint')).resolves.toEqual(0);

    operator.dropsTransactions = false;
    await network.mineUntil(() => network.isExecuted(missed), 'the execution');
    await network.mine(2);
    await expect(countActions(operator, 'recordProvenCheckpoint')).resolves.toEqual(1);
  });
});
