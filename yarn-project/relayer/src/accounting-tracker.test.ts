import type { L1TxChannel } from '@aztec-labs/ethereum/l1-tx-utils';
import { times } from '@aztec-labs/foundation/collection';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { createLogger } from '@aztec-labs/foundation/log';
import { ManualDateProvider } from '@aztec-labs/foundation/timer';
import type { AztecAsyncKVStore } from '@aztec-labs/kv-store';
import { type RelayDeployment, computeRelayDomain } from '@aztec-labs/relay-lib';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { jest } from '@jest/globals';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { numberToHex } from 'viem';

import {
  AccountingLedger,
  type AccountingWindow,
  FEE_ROUTES,
  FEE_TYPES,
  type FeeStatus,
  type FeeType,
} from './accounting-ledger.js';
import { AccountingTracker, type AccountingTrackerDeps, openAccountingDatabase } from './accounting-tracker.js';
import { SentTransactions } from './sent-transactions.js';
import { FakeAccountingL1, type FakeBlockContent } from './test/fake_accounting_l1.js';

const AZTEC = 10n ** 18n;
const MINUTE_S = 60;
const DAY_S = 24 * 60 * MINUTE_S;

describe('AccountingTracker', () => {
  const deployment: RelayDeployment = {
    l1ChainId: 1,
    rollupVersion: 6,
    ledger: AztecAddress.fromNumberUnsafe(2),
    vault: EthAddress.fromNumber(3),
  };
  const log = createLogger('relayer:test:accounting');
  const account = EthAddress.fromNumber(4);
  const otherAccount = EthAddress.fromNumber(5);
  const payee = EthAddress.fromNumber(6);
  const formerPayee = EthAddress.fromNumber(7);
  const prover = EthAddress.fromNumber(8);
  const stranger = EthAddress.fromNumber(9);

  let dataDirectory: string;
  let l1: FakeAccountingL1;
  let dateProvider: ManualDateProvider;
  let isDiskFull: boolean;
  let sent: SentTransactions;
  let options: Partial<AccountingTrackerDeps>;
  /** The deployment that the node works with from its next start. */
  let current: RelayDeployment;
  let tracker: AccountingTracker;

  beforeEach(async () => {
    dataDirectory = await mkdtemp(join(tmpdir(), 'accounting-tracker-'));
    l1 = new FakeAccountingL1(deployment.vault, 1_800_000_000);
    dateProvider = new ManualDateProvider();
    options = {};
    current = deployment;
    isDiskFull = false;
    await start();
  });

  afterEach(async () => {
    await tracker.stop();
    await sent.stop();
    await rm(dataDirectory, { recursive: true, force: true, maxRetries: 3 });
  });

  const start = async () => {
    const accounts = options.accounts ?? [account, otherAccount];
    sent = new SentTransactions(accounts, log);
    tracker = new AccountingTracker({
      client: l1.client,
      vault: current.vault,
      rollup: EthAddress.fromNumber(10),
      accounts,
      payee,
      proverIds: [prover],
      ownProverId: prover,
      hasOtherProvers: false,
      tracker: { requests: { getPayees: () => Promise.resolve([formerPayee]), getProvers: () => Promise.resolve([]) } },
      sent,
      openDatabase: (): Promise<AztecAsyncKVStore> =>
        isDiskFull
          ? Promise.reject(new Error('The disk is full'))
          : openAccountingDatabase({ dataDirectory, dataStoreMapSizeKb: 10_000 }),
      dateProvider,
      log,
      pollIntervalMs: 3_600_000,
      ...options,
    });
    await tracker.start(current);
    await tracker.sync();
  };

  const stop = async () => {
    await tracker.stop();
    await sent.stop();
  };

  const restart = async () => {
    await stop();
    await start();
  };

  /** Adds a final block, and lets the tracker see it. */
  const mine = async (content?: FakeBlockContent, seconds = 12) => {
    const block = l1.mine(seconds, content);
    await tracker.sync();
    return block;
  };

  /** Signs a transaction, and returns it to be mined. */
  const send = (
    nonce: number,
    cost: bigint,
    { purpose = 'mandatory_proof', sender = account, isReverted = false, channel = 'public' as L1TxChannel } = {},
  ) => {
    const hash = numberToHex(BigInt(sender.toString()) * 1000n + BigInt(nonce), { size: 32 });
    sent.onSigned({ sender, nonce, hash, channel, purpose });
    return { sender, nonce, hash, isReverted, cost };
  };

  const getWindow = (wanted: AccountingWindow = '7d') =>
    tracker.getSnapshot()!.windows.find(({ window }) => window === wanted)!;

  const getFees = (type: FeeType, wanted?: AccountingWindow) =>
    getWindow(wanted).totals.getFees(type, 'ordinary', 'success');

  it('adds up what the vault says that the operator earned and collected, at the price of each block', async () => {
    await mine({
      logs: [
        l1.makeSettled(payee, 100n * AZTEC, 20n * AZTEC),
        l1.makeSettled(stranger, 100n * AZTEC, 20n * AZTEC),
        l1.makeTipAccrued(prover, 7n * AZTEC),
        l1.makeTipAccrued(stranger, 7n * AZTEC),
      ],
      ethPerFeeAsset: 10n ** 9n,
    });
    await mine({
      logs: [
        l1.makeSettled(formerPayee, 10n * AZTEC, 0n),
        l1.makeCollected(payee, 50n * AZTEC),
        l1.makeCollected(prover, 7n * AZTEC),
        l1.makeCollected(stranger, 7n * AZTEC),
      ],
      ethPerFeeAsset: 2n * 10n ** 9n,
    });

    const { earned, collected } = getWindow().totals;
    expect(earned).toEqual({
      // 100 AZTEC at 0.001 ETH, and 10 AZTEC at 0.002 ETH.
      ['gas_reimbursement']: { aztec: 110n * AZTEC, wei: (12n * AZTEC) / 100n },
      ['execution_tip']: { aztec: 20n * AZTEC, wei: (2n * AZTEC) / 100n },
      ['latency_tip']: { aztec: 7n * AZTEC, wei: (7n * AZTEC) / 1000n },
    });
    expect(collected).toEqual({ aztec: 57n * AZTEC, wei: (114n * AZTEC) / 1000n });
  });

  it('adds up what the transactions of its accounts cost, by what they were for', async () => {
    await mine({
      transactions: [
        send(0, 10n),
        send(1, 20n, { purpose: 'discretionary_proof', isReverted: true, channel: 'bundle' }),
        send(0, 40n, { sender: otherAccount }),
      ],
    });
    await mine({ transactions: [send(2, 80n)] });

    const { totals } = getWindow();
    expect(totals.getFees('mandatory_proof', 'ordinary', 'success')).toBe(130n);
    expect(totals.getFees('discretionary_proof', 'bundle', 'reverted')).toBe(20n);
  });

  it('counts the transaction that was mined among those with the same nonce', async () => {
    const [first, hash] = [send(0, 10n), numberToHex(77, { size: 32 })];
    sent.onSigned({ sender: account, nonce: 0, hash, channel: 'public', replaces: first.hash });
    await mine({ transactions: [{ ...first, hash, cost: 25n }] });
    expect(getFees('mandatory_proof')).toBe(25n);
  });

  it.each([
    { mined: 'the first one', index: 0, type: 'discretionary_proof', route: 'bundle' } as const,
    { mined: 'the longer one', index: 1, type: 'discretionary_proof', route: 'private' } as const,
    { mined: 'the mandatory one', index: 2, type: 'mandatory_proof', route: 'ordinary' } as const,
  ])('labels $mined of several proofs with the same nonce as it was signed', async ({ index, type, route }) => {
    const nonce = 0;
    const [held, longer, mandatory] = times(3, i => numberToHex(i + 1, { size: 32 }));
    sent.onSigned({ sender: account, nonce, hash: held, channel: 'bundle', purpose: 'discretionary_proof' });
    sent.onSigned({ sender: account, nonce, hash: longer, channel: 'private', purpose: 'discretionary_proof' });
    sent.onSigned({ sender: account, nonce, hash: mandatory, channel: 'public', purpose: 'mandatory_proof' });
    const hash = [held, longer, mandatory][index];
    await mine({ transactions: [{ sender: account, nonce, hash, isReverted: false, cost: 25n }] });

    const { totals } = getWindow();
    const fees = FEE_TYPES.flatMap(type => FEE_ROUTES.map(route => ({ type, route })))
      .map(labels => ({ ...labels, cost: totals.getFees(labels.type, labels.route, 'success') }))
      .filter(({ cost }) => cost > 0n);
    expect(fees).toEqual([{ type, route, cost: 25n }]);
  });

  it('is complete once a window has only blocks that it has read', async () => {
    expect(getWindow()).toMatchObject({ isComplete: false });
    await mine({}, 7 * DAY_S - 1);
    expect(getWindow()).toMatchObject({ isComplete: false });
    await mine({}, 1);
    expect(getWindow('7d')).toMatchObject({ isComplete: true });
    expect(getWindow('30d')).toMatchObject({ isComplete: false });
    await mine({}, 23 * DAY_S);
    expect(getWindow('30d')).toMatchObject({ isComplete: true });
  });

  it('takes away what leaves a window, although nothing happens', async () => {
    await mine({ transactions: [send(0, 10n)] });
    await mine({}, 7 * DAY_S);
    expect(getFees('mandatory_proof', '7d')).toBe(0n);
    expect(getFees('mandatory_proof', '30d')).toBe(10n);
  });

  it('stays complete if another role sends something from an account of the prover', async () => {
    await mine({}, 7 * DAY_S);
    await mine({ transactions: [send(0, 10n, { purpose: 'something else' })] });
    expect(getWindow()).toMatchObject({ isComplete: true });
    expect(getFees('mandatory_proof')).toBe(0n);
  });

  it('is not complete for a window after a transaction that the node did not sign', async () => {
    await mine({}, 7 * DAY_S);
    const hash = numberToHex(77, { size: 32 });
    await mine({ transactions: [{ sender: account, nonce: 0, hash, cost: 10n }, send(1, 20n)] });
    expect(getWindow()).toMatchObject({ isComplete: false });
    expect(getFees('mandatory_proof')).toBe(20n);
    await mine({}, 7 * DAY_S - 1);
    expect(getWindow()).toMatchObject({ isComplete: false });
    await mine({}, 1);
    expect(getWindow()).toMatchObject({ isComplete: true });
  });

  it('is never complete if the operator has a prover in another node', async () => {
    options = { hasOtherProvers: true };
    await restart();
    await mine({}, 30 * DAY_S);
    await mine({}, DAY_S);
    expect(getWindow()).toMatchObject({ isComplete: false });
  });

  it('catches up after a restart, and counts nothing twice', async () => {
    await mine({ logs: [l1.makeSettled(payee, 100n, 0n)], transactions: [send(0, 10n)] });
    const pending = send(1, 20n);
    await stop();
    l1.mine(12, { logs: [l1.makeSettled(payee, 50n, 0n)], transactions: [pending] });
    await start();
    await tracker.sync();
    expect(getFees('mandatory_proof')).toBe(30n);
    expect(getWindow().totals.earned.gas_reimbursement.aztec).toBe(150n);
  });

  it('keeps what is signed while it is not running', async () => {
    await tracker.stop();
    const transaction = send(0, 10n);
    await tracker.start(deployment);
    await tracker.sync();
    await mine({ transactions: [transaction] });
    expect(getFees('mandatory_proof')).toBe(10n);
  });

  it('keeps what the other roles of the node sign after the relayer stops', async () => {
    await tracker.stop();
    const transaction = send(0, 10n);
    await sent.stop();
    await start();
    await mine({ transactions: [transaction] });
    expect(getFees('mandatory_proof')).toBe(10n);
  });

  it('is not complete after the tips of a former prover, whose proofs can be of another node', async () => {
    const formerProver = EthAddress.fromNumber(0xbb);
    const getProvers = () => Promise.resolve([prover, formerProver]);
    options = { tracker: { requests: { getPayees: () => Promise.resolve([]), getProvers } } };
    await restart();
    await mine({ logs: [l1.makeTipAccrued(prover, 1n)] }, 7 * DAY_S);
    expect(getWindow()).toMatchObject({ isComplete: true });
    await mine({ logs: [l1.makeTipAccrued(formerProver, 1n)] });
    expect(getWindow()).toMatchObject({ isComplete: false });
  });

  it('waits until it can save what the transactions are for', async () => {
    await mine({}, 7 * DAY_S);
    const flush = jest.spyOn(sent, 'flush').mockRejectedValue(new Error('The disk is full'));
    await mine();
    expect(getWindow()).toMatchObject({ isComplete: false });
    flush.mockRestore();
    await tracker.sync();
    expect(getWindow()).toMatchObject({ isComplete: true });
  });

  describe('when the L1 RPC says something strange', () => {
    beforeEach(() => mine({}, 7 * DAY_S));

    it('counts once an event that comes twice', async () => {
      l1.copiesOfEvents = 2;
      await mine({ logs: [l1.makeSettled(payee, 100n, 0n), l1.makeSettled(payee, 100n, 0n)] });
      expect(getWindow().totals.earned.gas_reimbursement.aztec).toBe(200n);
    });

    it('asks for the events of fewer blocks if it has to', async () => {
      l1.maxBlocksPerQuery = 3;
      for (let i = 0; i < 10; i++) {
        l1.mine(12, { logs: [l1.makeSettled(payee, 1n, 0n)] });
      }
      await tracker.sync();
      expect(getWindow()).toMatchObject({ isComplete: true });
      expect(getWindow().totals.earned.gas_reimbursement.aztec).toBe(10n);
    });

    it('does not count the events nor the receipts of another chain', async () => {
      const transaction = send(0, 10n);
      const { hash } = l1.mine(12, { transactions: [transaction], logs: [l1.makeSettled(payee, 100n, 0n)] });
      l1.orphans.add(transaction.hash);
      await tracker.sync();
      expect(getWindow()).toMatchObject({ isComplete: false });
      l1.orphans.clear();
      l1.orphans.add(hash);
      await tracker.sync();
      expect(getWindow()).toMatchObject({ isComplete: false });
      l1.orphans.clear();
      await tracker.sync();
      expect(getWindow()).toMatchObject({ isComplete: true });
      expect(getFees('mandatory_proof')).toBe(10n);
      expect(getWindow().totals.earned.gas_reimbursement.aztec).toBe(100n);
    });

    it('is not complete while the RPC has fewer final blocks than before', async () => {
      l1.finalityLag = 1;
      await tracker.sync();
      expect(getWindow()).toMatchObject({ isComplete: false });
      l1.finalityLag = 0;
      await tracker.sync();
      expect(getWindow()).toMatchObject({ isComplete: true });
    });
  });

  describe('when the L1 RPC does not have something', () => {
    beforeEach(() => mine({}, 7 * DAY_S));

    it('waits for a receipt, and then goes on without a gap', async () => {
      const { last } = l1;
      const transaction = send(0, 10n);
      l1.forgottenReceipts.add(transaction.hash);
      await mine({ transactions: [transaction] });
      expect(tracker.getSnapshot()?.asOf).toBe(BigInt(last.timestamp));
      expect(getWindow()).toMatchObject({ isComplete: false });

      l1.forgottenReceipts.clear();
      await tracker.sync();
      expect(getWindow()).toMatchObject({ isComplete: true });
      expect(getFees('mandatory_proof')).toBe(10n);
    });

    it('gives up on receipts and prices after a while, all at once, and is not complete', async () => {
      const [lost, found] = [send(0, 10n), send(1, 20n)];
      l1.forgottenReceipts.add(lost.hash);
      l1.firstBlockWithState = l1.last.number + 2;
      await mine({ transactions: [lost, found], logs: [l1.makeSettled(payee, 100n * AZTEC, 0n)] });
      const { timestamp } = await mine();
      dateProvider.advanceTime(11 * MINUTE_S);
      await tracker.sync();
      expect(tracker.getSnapshot()?.asOf).toBe(BigInt(timestamp));
      expect(getWindow()).toMatchObject({ isComplete: false });
      expect(getFees('mandatory_proof')).toBe(20n);
      expect(getWindow().totals.earned.gas_reimbursement).toEqual({ aztec: 100n * AZTEC, wei: 0n });
    });

    it('waits for as long as it takes if it does not answer', async () => {
      const transaction = send(0, 10n);
      l1.isDown = true;
      await mine({ transactions: [transaction] });
      expect(getWindow()).toMatchObject({ isComplete: false });
      dateProvider.advanceTime(DAY_S);
      await tracker.sync();
      l1.isDown = false;
      await tracker.sync();
      expect(getWindow()).toMatchObject({ isComplete: true });
      expect(getFees('mandatory_proof')).toBe(10n);
    });

    it('does not take a price of zero', async () => {
      await mine({ logs: [l1.makeSettled(payee, 100n * AZTEC, 0n)], ethPerFeeAsset: 0n });
      expect(getWindow().totals.earned.gas_reimbursement.aztec).toBe(0n);
      dateProvider.advanceTime(11 * MINUTE_S);
      await tracker.sync();
      expect(getWindow()).toMatchObject({ isComplete: false });
    });
  });

  describe('when L1 replaces a final block', () => {
    it('reads the later blocks again', async () => {
      await mine({ transactions: [send(0, 10n)] });
      const replaced = send(1, 20n);
      const { number } = await mine({ transactions: [replaced] });
      l1.removeFrom(number);
      l1.mine(12);
      await mine({ transactions: [{ ...replaced, cost: 50n }] });
      expect(getFees('mandatory_proof')).toBe(60n);
    });

    it('starts again if it has none of the blocks', async () => {
      await mine({ transactions: [send(0, 10n)] }, 7 * DAY_S);
      l1.removeFrom(1);
      await mine({}, 7 * DAY_S + 12);
      expect(getFees('mandatory_proof')).toBe(0n);
      expect(getWindow()).toMatchObject({ isComplete: false });
    });
  });

  describe('when the accounts change', () => {
    beforeEach(() => mine({}, 7 * DAY_S));

    it('follows a former account until its last transaction is mined', async () => {
      const pending = send(0, 10n);
      options = { accounts: [otherAccount] };
      await restart();
      await mine({ transactions: [pending] });
      expect(getFees('mandatory_proof')).toBe(10n);

      await mine({ transactions: [{ sender: account, nonce: 1, hash: numberToHex(77, { size: 32 }), cost: 5n }] });
      expect(getFees('mandatory_proof')).toBe(10n);
      expect(getWindow()).toMatchObject({ isComplete: true });
    });

    it('is not complete if it does not know what a former account paid, and follows it anyway', async () => {
      const [lost, pending] = [send(0, 10n), send(1, 20n)];
      options = { accounts: [otherAccount] };
      await restart();
      l1.forgottenReceipts.add(lost.hash);
      await mine({ transactions: [lost] });
      dateProvider.advanceTime(11 * MINUTE_S);
      await tracker.sync();
      expect(getWindow()).toMatchObject({ isComplete: false });
      await mine({ transactions: [pending] });
      expect(getFees('mandatory_proof')).toBe(20n);
    });

    it('is not complete as soon as the operator has a prover in another node', async () => {
      expect(getWindow()).toMatchObject({ isComplete: true });
      options = { hasOtherProvers: true };
      await restart();
      expect(getWindow()).toMatchObject({ isComplete: false });
    });

    describe('after an account signs something and leaves the node before the accounting sees it', () => {
      const newAccount = EthAddress.fromNumber(0xaa);
      const [hash, replacement] = times(2, i => numberToHex(i + 77, { size: 32 }));
      /** The transaction that the account signed, as L1 mines it. */
      const pending = { sender: newAccount, nonce: 0, hash, cost: 20n };

      beforeEach(async () => {
        options = { accounts: [account, newAccount] };
        await restart();
        sent.onSigned({ sender: newAccount, nonce: 0, hash, channel: 'public', purpose: 'mandatory_proof' });
        sent.onSigned({ sender: newAccount, nonce: 0, hash: replacement, channel: 'public', replaces: hash });
        options = { accounts: [account] };
        await restart();
      });

      const getTotalFees = (status: FeeStatus) => getWindow().totals.getFees('mandatory_proof', 'ordinary', status);

      it.each([
        { name: 'the transaction', mined: pending, status: 'success' } as const,
        { name: 'one that reverted', mined: { ...pending, isReverted: true }, status: 'reverted' } as const,
        { name: 'its replacement', mined: { ...pending, hash: replacement }, status: 'success' } as const,
      ])('counts $name once', async ({ mined, status }) => {
        await mine();
        expect(getTotalFees(status)).toBe(0n);
        await restart();
        await mine({ transactions: [mined] });
        expect(getTotalFees(status)).toBe(20n);
        await mine();
        await restart();
        await mine();
        expect(getTotalFees(status)).toBe(20n);
        expect(getWindow()).toMatchObject({ isComplete: true });
      });

      it('counts all of them if they are mined at different times', async () => {
        const later = { ...pending, nonce: 1, hash: numberToHex(80, { size: 32 }), cost: 5n };
        options = { accounts: [account, newAccount] };
        await restart();
        sent.onSigned({ ...later, channel: 'public', purpose: 'mandatory_proof' });
        options = { accounts: [account] };
        await restart();
        await mine({ transactions: [pending] });
        await restart();
        await mine();
        await mine({ transactions: [later] });
        expect(getTotalFees('success')).toBe(25n);
        expect(getWindow()).toMatchObject({ isComplete: true });
      });

      it('leaves out what others send from it later, also if it comes back', async () => {
        await mine({ transactions: [pending] });
        await mine({ transactions: [{ ...pending, nonce: 1, hash: numberToHex(79, { size: 32 }) }] });
        options = { accounts: [account, newAccount] };
        await restart();
        await mine({ transactions: [send(2, 7n, { sender: newAccount })] });
        expect(getTotalFees('success')).toBe(27n);
        expect(getWindow()).toMatchObject({ isComplete: true });
      });

      it('is not complete, and goes on, if another transaction uses its nonce', async () => {
        await mine({ transactions: [{ ...pending, hash: numberToHex(79, { size: 32 }) }] });
        dateProvider.advanceTime(11 * MINUTE_S);
        const { timestamp } = await mine();
        expect(tracker.getSnapshot()?.asOf).toBe(BigInt(timestamp));
        expect(getWindow()).toMatchObject({ isComplete: false });
        await mine({}, 7 * DAY_S);
        expect(getWindow()).toMatchObject({ isComplete: true });
        expect(getTotalFees('success')).toBe(0n);
      });

      it('is not complete, and goes on, if L1 cannot say where the account was', async () => {
        l1.firstBlockWithState = l1.last.number + 1;
        await mine({ transactions: [pending] });
        dateProvider.advanceTime(11 * MINUTE_S);
        const { timestamp } = await mine();
        expect(tracker.getSnapshot()?.asOf).toBe(BigInt(timestamp));
        expect(getWindow()).toMatchObject({ isComplete: false });
        await mine({}, 7 * DAY_S);
        expect(getWindow()).toMatchObject({ isComplete: true });
      });

      it('counts it if an earlier version went on without the account', async () => {
        await stop();
        const database = await openAccountingDatabase({ dataDirectory, dataStoreMapSizeKb: 10_000 });
        const ledger = new AccountingLedger(database, computeRelayDomain(deployment).toString());
        await ledger.load();
        const { number, hash, timestamp } = l1.mine(12);
        await ledger.advance({
          cursor: { number, hash, timestamp: BigInt(timestamp) },
          completeSince: ledger.getState()!.completeSince,
          blocks: [],
          nonces: [{ sender: account, nonce: 0 }],
          reviewedUnpaid: [],
        });
        await ledger.close();
        await start();
        await mine({ transactions: [pending] });
        expect(getTotalFees('success')).toBe(20n);
        expect(getWindow()).toMatchObject({ isComplete: true });
      });

      it('counts it if the accounting has to start again first', async () => {
        l1.removeFrom(1);
        await mine({}, 7 * DAY_S + 12);
        await mine({ transactions: [pending] });
        expect(getTotalFees('success')).toBe(20n);
      });
    });

    it('follows a new account from where it is', async () => {
      const newAccount = EthAddress.fromNumber(0xaa);
      await mine({ transactions: [{ sender: newAccount, nonce: 0, hash: numberToHex(77, { size: 32 }), cost: 5n }] });
      options = { accounts: [account, newAccount] };
      await restart();
      await mine({ transactions: [send(1, 20n, { sender: newAccount })] });
      expect(getFees('mandatory_proof')).toBe(20n);
      expect(getWindow()).toMatchObject({ isComplete: true });
    });
  });

  describe('after the node worked with another vault', () => {
    const other: RelayDeployment = { ...deployment, vault: EthAddress.fromNumber(33) };
    const execution = { purpose: 'execution' };

    const workWith = async (next: RelayDeployment) => {
      await stop();
      current = next;
      await start();
    };

    beforeEach(() => mine({}, 30 * DAY_S));

    it('leaves out what it sent for the other one, but not the proofs that it had to send anyway', async () => {
      await mine({ transactions: [send(0, 10n, execution)] });
      await workWith(other);
      await mine({
        transactions: [
          send(1, 20n, execution),
          send(2, 40n, { purpose: 'settle' }),
          send(3, 80n, { purpose: 'discretionary_proof' }),
          send(4, 160n),
        ],
      });
      await workWith(deployment);
      await mine({ transactions: [send(5, 320n, execution)] });

      expect(FEE_TYPES.map(type => [type, getFees(type)]).filter(([, cost]) => cost !== 0n)).toEqual([
        ['execution', 330n],
        ['mandatory_proof', 160n],
      ]);
      expect(getWindow('30d')).toMatchObject({ isComplete: true });
    });

    it('leaves out one that has the nonce of another that it signed for this one', async () => {
      const [unused, used] = [send(0, 10n, execution), numberToHex(77, { size: 32 })];
      await workWith(other);
      sent.onSigned({ sender: account, nonce: 0, hash: used, channel: 'public', purpose: 'execution' });
      await mine({ transactions: [{ ...unused, hash: used }] });
      await workWith(deployment);
      await mine();
      expect(getFees('execution')).toBe(0n);
      expect(getWindow('30d')).toMatchObject({ isComplete: true });
    });

    it('knows what it sent for this one before, if that is mined while it works with the other one', async () => {
      const pending = send(0, 10n, execution);
      await workWith(other);
      await mine({ transactions: [pending] });
      expect(getFees('execution')).toBe(0n);
      await mine({}, 7 * DAY_S - 12);
      expect(getWindow()).toMatchObject({ isComplete: true });
      await workWith(deployment);
      await mine();
      expect(getFees('execution', '30d')).toBe(10n);
    });

    it('does not need what the other one forgot, since no window has it', async () => {
      await workWith(other);
      await mine({ transactions: [send(0, 20n, execution)] });
      await mine({}, 20 * DAY_S);
      await mine({ transactions: [send(1, 20n, execution)] });
      await mine({}, 20 * DAY_S);
      await workWith(deployment);
      await mine();
      expect(getFees('execution', '30d')).toBe(0n);
      expect(getWindow('30d')).toMatchObject({ isComplete: true });
    });

    it('is not complete if something else used an account meanwhile', async () => {
      await workWith(other);
      await mine({ transactions: [{ sender: account, nonce: 0, hash: numberToHex(77, { size: 32 }), cost: 5n }] });
      await workWith(deployment);
      await mine();
      expect(getWindow()).toMatchObject({ isComplete: false });
    });
  });

  describe('with executions that nothing pays for', () => {
    const execution = { purpose: 'execution' };

    it('counts each one once, when that is known, and leaves out those that reverted', async () => {
      const [unpaid, reverted] = [send(0, 10n, execution), send(1, 20n, { ...execution, isReverted: true })];
      tracker.addUnpaid([unpaid, reverted]);
      await mine();
      expect(getWindow().totals.unpaid).toEqual({ count: 0, cost: 0n });

      await mine({ transactions: [unpaid, reverted] });
      expect(getWindow().totals.unpaid).toEqual({ count: 1, cost: 10n });
      tracker.addUnpaid([unpaid, reverted]);
      await restart();
      tracker.addUnpaid([unpaid]);
      await mine();
      expect(getWindow().totals.unpaid).toEqual({ count: 1, cost: 10n });
      expect(getFees('execution')).toBe(10n);
    });

    it('counts one that it was told of before it could save it', async () => {
      const unpaid = send(0, 10n, execution);
      await stop();
      l1.mine(12, { transactions: [unpaid] });
      isDiskFull = true;
      await start();
      tracker.addUnpaid([unpaid]);
      isDiskFull = false;
      await tracker.sync();
      expect(getWindow().totals.unpaid).toEqual({ count: 1, cost: 10n });
    });

    it('dates it when it is known, and not when it was mined', async () => {
      const unpaid = send(0, 10n, execution);
      await mine({ transactions: [unpaid] });
      await mine({}, 5 * DAY_S);
      tracker.addUnpaid([unpaid]);
      await mine();
      await mine({}, 3 * DAY_S);
      expect(getFees('execution')).toBe(0n);
      expect(getWindow().totals.unpaid).toEqual({ count: 1, cost: 10n });
    });
  });
});
