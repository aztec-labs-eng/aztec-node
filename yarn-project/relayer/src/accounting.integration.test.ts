import { createExtendedL1Client } from '@aztec-labs/ethereum/client';
import { createL1TxUtils } from '@aztec-labs/ethereum/l1-tx-utils';
import { PublisherFunder } from '@aztec-labs/ethereum/publisher-funder';
import { describeWithAnvil } from '@aztec-labs/ethereum/test';
import { asyncMap } from '@aztec-labs/foundation/async-map';
import { sumBigint } from '@aztec-labs/foundation/bigint';
import { times } from '@aztec-labs/foundation/collection';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { retryFastUntil } from '@aztec-labs/foundation/retry';
import { RelayFlag, unpackRelayTerms } from '@aztec-labs/relay-lib';
import { jest } from '@jest/globals';
import { parseEther } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

import { type AccountingTotals, FEE_ROUTES, FEE_STATUSES, FEE_TYPES } from './accounting-ledger.js';
import type { TestOperator } from './test/operator.js';
import { TestProverJobs } from './test/prover_jobs.js';
import { setVaultFunds } from './test/relay_l1.js';
import { TestNetworkL1, type TestRelayNetwork, splitTip } from './test/relay_network.js';

const AZTEC = 10n ** 18n;
const DAY_S = 24 * 3600;

describeWithAnvil('the accounting of an operator', () => {
  jest.setTimeout(120_000);

  let host: TestNetworkL1;
  let network: TestRelayNetwork;
  /** What the accounts of each operator had when it started, in wei, by its payee. */
  let initialFunds: Map<string, bigint>;

  beforeAll(async () => {
    host = await TestNetworkL1.start();
  });

  afterAll(async () => {
    await host?.stop();
  });

  beforeEach(async () => {
    network = await host.createNetwork();
    initialFunds = new Map();
  });

  afterEach(async () => {
    await host.reset();
  });

  const addOperator = async (...args: Parameters<TestRelayNetwork['addOperator']>) => {
    const operator = await network.addOperator(...args);
    initialFunds.set(operator.payee.toString(), await getFunds(operator));
    // The accounting starts in the background, at the last L1 block, and counts nothing from before.
    await operator.getAccounting();
    return operator;
  };

  const getFunds = async ({ accounts }: TestOperator) =>
    sumBigint(
      await Promise.all(accounts.map(account => network.l1.publicClient.getBalance({ address: account.toString() }))),
    );

  /** Returns what the accounts of an operator spent since it started, according to their balances. */
  const getSpent = async (operator: TestOperator) =>
    initialFunds.get(operator.payee.toString())! - (await getFunds(operator));

  /** Returns the sums of the last days, once all the L1 blocks until now are final. */
  const getTotals = async (operator: TestOperator): Promise<AccountingTotals> => {
    await network.mine(3);
    return (await operator.getAccounting()).windows.find(({ window }) => window === '7d')!.totals;
  };

  const getAllFees = (totals: AccountingTotals) =>
    sumBigint(
      FEE_TYPES.flatMap(type =>
        FEE_ROUTES.flatMap(route => FEE_STATUSES.map(status => totals.getFees(type, route, status))),
      ),
    );

  const getEarned = ({ earned }: AccountingTotals) => sumBigint(Object.values(earned).map(({ aztec }) => aztec));

  const getTotalBalance = async (...names: string[]) => {
    const { earned } = await network.getBalances();
    return sumBigint(names.map(name => earned[name] ?? 0n));
  };

  it('waits for vault funds instead of signing an unpaid execution after settlement reverts', async () => {
    const alice = await addOperator('alice', { atomicExecution: true });
    const request = await network.addRequest(
      'execution',
      { relayTip: 5000n * AZTEC },
      { flags: RelayFlag.REQUIRE_PROVEN },
    );
    await network.checkpoint();
    await setVaultFunds(network.l1, 0n);
    await network.prove(network.addParty('prover'));
    await network.mine(3);
    await expect(alice.getActions()).resolves.toEqual([]);
    await network.fundVault(100_000n * AZTEC);
    await network.mineUntil(() => network.isSettled(request), 'the atomic execution');
    await expect(alice.getActions()).resolves.toEqual(['executeAndSettle']);
  });

  it('settles an atomic execution once and keeps its earnings across a restart', async () => {
    const alice = await addOperator('alice', { atomicExecution: true });
    const request = await network.addRequest(
      'execution',
      { relayTip: 5000n * AZTEC },
      { flags: RelayFlag.REQUIRE_PROVEN },
    );
    await network.checkpoint();
    await network.act();
    await expect(alice.getActions()).resolves.toEqual([]);
    await network.prove(network.addParty('prover'));
    await network.mine(6);
    await expect(alice.getActions()).resolves.toEqual(['executeAndSettle']);
    await expect(network.isSettled(request)).resolves.toBe(true);
    await alice.restart();
    const totals = await getTotals(alice);
    await expect(network.getExecutions(request)).resolves.toHaveLength(1);
    expect(alice.getAttempts()).toEqual([]);
    expect(getEarned(totals)).toBe((await network.getShares(request)).payment);
    expect(totals.getFees('settle', 'ordinary', 'success')).toBe(0n);
    expect(getAllFees(totals)).toBe(await getSpent(alice));
  });

  it('matches the balances of an operator that executes, proves, settles and collects, also after a restart', async () => {
    const latencyTip = 500n * AZTEC;
    const prover: EthAddress = network.addParty('prover');
    const alice = await addOperator('alice', { settlement: { proverIds: [prover] } });
    const request = await network.addRequest('execution', { latencyTip });
    await network.act();
    await network.mine(6);
    const [{ gasPayment }] = await network.getExecutions(request);
    await network.proveWithForwarder(prover);
    await network.mineUntil(() => network.isSettled(request), 'the settlement');
    await alice.restart();
    await network.mineUntil(async () => (await network.getClaimable(prover)) === 0n, 'the collection of the tip');

    const totals = await getTotals(alice);
    const { relayTip } = unpackRelayTerms(request.core);
    expect(totals.earned.gas_reimbursement.aztec).toBe(gasPayment);
    expect(totals.earned.execution_tip.aztec).toBe(splitTip(relayTip).net);
    expect(totals.earned.latency_tip.aztec).toBe(splitTip(latencyTip).net);
    expect(getEarned(totals)).toBe(await getTotalBalance('alice', 'prover'));
    // The settlement pays the rest right away.
    expect(totals.collected.aztec).toBe(splitTip(latencyTip).net);
    expect(totals.earned.latency_tip.wei).toBeGreaterThan(0n);

    expect(getAllFees(totals)).toBe(await getSpent(alice));
    for (const type of ['execution', 'settle', 'collect'] as const) {
      expect(totals.getFees(type, 'ordinary', 'success')).toBeGreaterThan(0n);
    }
  });

  it('counts what it earns when someone else settles, before it collects anything', async () => {
    const alice = await addOperator('alice', { settlement: { maxAgeS: 30 * DAY_S, minAmountWei: 10n ** 30n } });
    const request = await network.addRequest('execution');
    await network.act();
    await network.mine(6);
    await network.prove(network.addParty('prover'));
    await expect(network.settle(request)).resolves.toBe(true);

    const totals = await getTotals(alice);
    expect(getEarned(totals)).toBe((await network.getShares(request)).payment);
    expect(totals.collected.aztec).toBe(0n);
    expect(totals.getFees('settle', 'ordinary', 'success')).toBe(0n);
    expect(getAllFees(totals)).toBe(await getSpent(alice));
  });

  it('counts what each operator pays when several try to execute the same request', async () => {
    const operators = [await addOperator('alice'), await addOperator('bob')];
    const request = await network.addRequest('execution');
    await network.act();
    await network.mine(6);
    await network.prove(network.addParty('prover'));
    await network.mineUntil(() => network.isSettled(request), 'the settlement');

    const { payment } = await network.getShares(request);
    const totals = [await getTotals(operators[0]), await getTotals(operators[1])];
    expect(totals.map(getEarned).toSorted()).toEqual([0n, payment]);
    for (const [i, operator] of operators.entries()) {
      expect(getAllFees(totals[i])).toBe(await getSpent(operator));
    }
  });

  it('counts each exit of a bundle once, although an earlier bundle with the same ones was in no block', async () => {
    const { contracts, cheatCodes, publicClient } = network.l1;
    const alice = await addOperator('alice', { provingJobs: new TestProverJobs(network.chain) });
    const requests = await network.addBlock(
      times(2, () => network.makeRequest('execution', {}, { flags: RelayFlag.REQUIRE_PROVEN })),
    );
    await network.checkpoint();
    await network.act();
    // The sender of the simulated proof.
    await cheatCodes.setBalance(contracts.rollup, 10n ** 18n);
    await expect(alice.planExits()).resolves.toHaveLength(2);
    await network.mine();

    const exits = await alice.planExits();
    await network.proveInNextBlock(network.addParty('prover'));
    const hashes = await asyncMap(exits, ({ serializedTransaction }) =>
      publicClient.sendRawTransaction({ serializedTransaction }),
    );
    await network.mineOnly();
    const receipts = await asyncMap(hashes, hash => publicClient.getTransactionReceipt({ hash }));
    expect(receipts.map(({ status }) => status)).toEqual(['success', 'success']);
    for (const request of requests) {
      await network.mineUntil(() => network.isSettled(request), 'the settlement');
    }

    const totals = await getTotals(alice);
    const cost = sumBigint(receipts.map(({ gasUsed, effectiveGasPrice }) => gasUsed * effectiveGasPrice));
    expect(totals.getFees('execution', 'bundle', 'success')).toBe(cost);
    expect(totals.getFees('settle', 'ordinary', 'success')).toBeGreaterThan(0n);
    expect(getAllFees(totals)).toBe(await getSpent(alice));
  });

  it('does not count what it gets from a funding account, also if it only collects', async () => {
    const { rpcUrl, publicClient, cheatCodes } = network.l1;
    const account = privateKeyToAccount(generatePrivateKey());
    await cheatCodes.setBalance(EthAddress.fromString(account.address), parseEther('100'));
    const topUp = parseEther('1');
    const funder = new PublisherFunder(
      createL1TxUtils(createExtendedL1Client([rpcUrl], account, foundry), undefined, { checkIntervalMs: 50 }),
      // More than any account has.
      { threshold: 2n ** 200n, amount: topUp },
    );
    await funder.start();
    try {
      const waitForTopUps = (count: number) =>
        retryFastUntil(
          async () => {
            await network.mineOnly();
            return (await publicClient.getTransactionCount({ address: account.address })) === count;
          },
          `${count} top-ups`,
          60,
        );
      const alice = await addOperator('alice', { funder });
      await waitForTopUps(1);
      // Both windows are complete from now on, unless something is missing after this.
      await network.passTime(31 * DAY_S);
      const request = await network.addRequest('execution');
      await network.act();
      await network.mine(6);
      await expect(network.isExecuted(request)).resolves.toBe(true);
      alice.onlyCollect();
      await alice.restart();
      await waitForTopUps(2);

      const totals = await getTotals(alice);
      expect(getAllFees(totals)).toBe((await getSpent(alice)) + 2n * BigInt(alice.accounts.length) * topUp);
      expect(getEarned(totals)).toBe(await getTotalBalance('alice'));
      const { windows } = await alice.getAccounting();
      expect(windows.map(({ window, isComplete }) => ({ window, isComplete }))).toEqual([
        { window: '7d', isComplete: true },
        { window: '30d', isComplete: true },
      ]);
    } finally {
      await funder.stop();
    }
  });

  it('counts an execution that nothing pays for once no L2 block can have its request', async () => {
    const alice = await addOperator('alice', { timing: 'mempool', maxInFlightWei: AZTEC });
    const request = await network.addPendingRequest('execution');
    await network.act();
    await network.mine(6);
    await expect(network.isExecuted(request)).resolves.toBe(true);
    network.pendingTxs.clear();
    expect((await getTotals(alice)).unpaid).toEqual({ count: 0, cost: 0n });

    await network.passTime(2 * DAY_S);
    await network.addBlock([network.makeRequest('proof-only')]);
    await network.prove(network.addParty('prover'));
    network.finalize();
    await network.mine(3);
    const totals = await getTotals(alice);
    const spent = await getSpent(alice);
    expect(totals.unpaid).toEqual({ count: 1, cost: spent });
    expect(totals.getFees('execution', 'ordinary', 'success')).toBe(spent);
    expect(getEarned(totals)).toBe(0n);
  });
});
