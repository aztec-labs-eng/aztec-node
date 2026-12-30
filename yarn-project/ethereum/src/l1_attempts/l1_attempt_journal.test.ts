import { times, timesAsync } from '@aztec-labs/foundation/collection';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { jsonParseWithSchema, jsonStringify } from '@aztec-labs/foundation/json-rpc';
import { createLogger } from '@aztec-labs/foundation/log';
import { promiseWithResolvers } from '@aztec-labs/foundation/promise';
import { jest } from '@jest/globals';
import { type Hex, numberToHex } from 'viem';
import { foundry } from 'viem/chains';

import { FakeL1, type FakeTransaction } from '../test/fake_l1.js';
import { type L1Attempt, L1AttemptSchema } from './attempt.js';
import { L1AttemptJournal, type L1AttemptRejection, type NewL1Attempt } from './l1_attempt_journal.js';
import type { IL1AttemptStore } from './store.js';

const CHAIN_ID: number = foundry.id;
const DEPLOYMENT = { rollupVersion: 7, ledger: '0x1234', vault: EthAddress.fromNumber(100) };

describe('L1AttemptJournal', () => {
  const x = EthAddress.fromNumber(1);
  const y = EthAddress.fromNumber(2);

  let l1: FakeL1;
  let store: MemoryStore;
  let journal: L1AttemptJournal;
  let hashCount: number;

  beforeEach(async () => {
    hashCount = 0;
    l1 = new FakeL1();
    store = new MemoryStore();
    l1.setTransactionCount(x, 5);
    l1.setTransactionCount(y, 8);
    l1.mine();
    await restart();
  });

  afterEach(async () => {
    await journal.stop();
  });

  const open = (senders = [x, y], l1ChainId = CHAIN_ID) =>
    L1AttemptJournal.open({ client: l1.client, store, l1ChainId, senders });

  /** Opens the journal again from what was stored, as after a crash, and reconciles it. */
  const restart = async (senders?: EthAddress[]) => {
    await journal?.stop();
    journal = await open(senders);
    return await reconcile();
  };

  const reconcile = () => journal.reconcile(l1.head);

  const mineAndReconcile = (...transactions: FakeTransaction[]) => {
    l1.mine(...transactions);
    return reconcile();
  };

  /** Builds a private attempt for the next block. */
  const makeAttempt = (overrides: Partial<NewL1Attempt> = {}, ...workKeys: string[]): NewL1Attempt => {
    const sender = overrides.sender ?? x;
    return {
      hash: numberToHex(0xabc000 + ++hashCount, { size: 32 }),
      deployment: DEPLOYMENT,
      route: { type: 'private', endpointIds: ['TEST'] },
      target: { blockNumber: l1.head.number + 1n, parentHash: l1.head.hash },
      role: 'execute',
      work: workKeys.map(key => ({ key })),
      payee: EthAddress.fromNumber(200),
      sender,
      nonce: l1.getTransactionCountAt(sender),
      gasLimit: 100n,
      maxFeePerGas: 10n,
      maxPriorityFeePerGas: 1n,
      ...overrides,
    };
  };

  const record = (overrides?: Partial<NewL1Attempt>, ...workKeys: string[]) =>
    journal.record(makeAttempt(overrides, ...workKeys));

  const getState = ({ hash }: L1Attempt) => journal.getAttempts().find(attempt => attempt.hash === hash)?.state;

  const expectRejection = (promise: Promise<unknown>, reason: L1AttemptRejection) =>
    expect(promise).rejects.toMatchObject({ name: 'L1AttemptRejectedError', reason });

  const expectFenced = (sender: EthAddress, reason: string) =>
    expect(journal.getSenderStatus(sender)).toEqual({ type: 'fenced', reason });

  const expectAvailable = (sender: EthAddress, nonce: number) =>
    expect(journal.getSenderStatus(sender)).toEqual({ type: 'available', nonce });

  describe('one account', () => {
    it('has no account available until the first reconciliation', async () => {
      await journal.stop();
      journal = await open();
      expectFenced(x, 'not-reconciled');
      await expectRejection(record(), 'sender-fenced');

      await reconcile();
      expectAvailable(x, 5);
      expectAvailable(y, 8);
    });

    it('keeps the account until the target passes, and then offers the same nonce for other work', async () => {
      const first = await record({ target: { blockNumber: l1.head.number + 2n } }, 'r1');
      expectFenced(x, 'live-attempt');
      await expectRejection(record({}, 'r2'), 'sender-fenced');

      await mineAndReconcile();
      expectFenced(x, 'live-attempt');

      const { changed } = await mineAndReconcile();
      expect(changed).toEqual([{ ...first, state: { type: 'missed', targetBlockHash: l1.head.hash } }]);
      expectAvailable(x, 5);
      await expect(record({}, 'r2')).resolves.toMatchObject({ nonce: 5, state: { type: 'live' } });
    });

    it.each(['first', 'second'] as const)('knows the outcome of both if the %s of two attempts wins', async winner => {
      const first = await record({}, 'r1');
      await mineAndReconcile();
      const second = await record({}, 'r2');
      const [won, lost] = winner === 'first' ? [first, second] : [second, first];

      await mineAndReconcile({ ...won, status: 'success', cost: 70n });

      expect(getState(won)).toEqual({
        type: 'mined',
        irreversible: false,
        blockNumber: l1.head.number,
        blockHash: l1.head.hash,
        status: 'success',
        cost: 70n,
      });
      expect(getState(lost)).toEqual({ type: 'displaced', irreversible: false, winner: won.hash });
      expectAvailable(x, 6);
    });

    it('records the cost of an attempt that reverts, which uses the nonce', async () => {
      const attempt = await record({}, 'r1');
      await mineAndReconcile({ ...attempt, status: 'reverted', cost: 40n });

      expect(getState(attempt)).toMatchObject({ type: 'mined', status: 'reverted', cost: 40n });
      expectAvailable(x, 6);
    });

    it('fences the account and its work while an unknown transaction has the nonce', async () => {
      const attempt = await record({}, 'r1');
      await mineAndReconcile({ sender: x, nonce: 5, hash: numberToHex(1, { size: 32 }) });

      expectFenced(x, 'unknown-winner');
      expect(journal.getWorkHold(DEPLOYMENT, 'r1')).toEqual({ sender: x, nonce: 5, retired: false });
      expect(journal.getUnresolvedSpend()).toBe(attempt.maxSpend);

      l1.finalize();
      await reconcile();
      expectFenced(x, 'unknown-winner');
      await restart();
      expectFenced(x, 'unknown-winner');
    });

    it('tells the operator once which account to replace if an unknown transaction has the nonce', async () => {
      const log = createLogger('ethereum:test:l1-attempt-journal');
      const errors: string[] = [];
      using _error = jest.spyOn(log, 'error').mockImplementation(message => void errors.push(message));
      await journal.stop();
      journal = await L1AttemptJournal.open({ client: l1.client, store, l1ChainId: CHAIN_ID, senders: [x, y], log });
      await reconcile();
      await record({}, 'r1');
      await mineAndReconcile({ sender: x, nonce: 5, hash: numberToHex(1, { size: 32 }) });
      await mineAndReconcile();
      expect(errors).toEqual([expect.stringMatching(new RegExp(`${x}.*another L1 account`))]);
    });

    it('recovers if the receipt of an attempt shows up after its nonce was used', async () => {
      const attempt = await record({}, 'r1');
      l1.hiddenReceipts.add(attempt.hash);
      await mineAndReconcile(attempt);
      expectFenced(x, 'unknown-winner');

      l1.hiddenReceipts.clear();
      await reconcile();
      expect(getState(attempt)).toMatchObject({ type: 'mined' });
      expectAvailable(x, 6);
    });

    it('fences the account while it has fewer transactions than before its attempts', async () => {
      const attempt = await record({}, 'r1');
      await mineAndReconcile(attempt);
      l1.reorgTo(l1.head.number - 1n);
      l1.setTransactionCount(x, 4);

      await mineAndReconcile();
      expectFenced(x, 'nonce-below-expected');

      await mineAndReconcile({ sender: x, nonce: 4, hash: numberToHex(1, { size: 32 }) });
      expectAvailable(x, 5);
    });

    it('fences the account if it has fewer transactions than those with an irreversible outcome', async () => {
      const attempt = await record({}, 'r1');
      await mineAndReconcile(attempt);
      l1.finalize();
      await reconcile();
      l1.setTransactionCount(x, 5);

      await mineAndReconcile();
      expectFenced(x, 'nonce-below-expected');
    });

    it('offers the same transaction again under a new generation', async () => {
      const attempt = makeAttempt({}, 'r1');
      await journal.record(attempt);
      await expectRejection(
        journal.record({ ...attempt, route: { type: 'ordinary', kind: 'speed-up' } }),
        'sender-fenced',
      );
      await mineAndReconcile();

      const again = await journal.record({ ...attempt, target: { blockNumber: l1.head.number + 1n }, work: [] });
      expect(again).toMatchObject({ generation: 2, state: { type: 'live' }, work: [{ key: 'r1' }] });
      expect(journal.getAttempts()).toHaveLength(1);
    });

    it('does not offer a transaction again if some of its work was retired', async () => {
      const attempt = makeAttempt({}, 'r1');
      await journal.record(attempt);
      await mineAndReconcile();
      await journal.retireWork(DEPLOYMENT, ['r1']);

      const again = { ...attempt, target: { blockNumber: l1.head.number + 1n }, work: [] };
      await expectRejection(journal.record(again), 'work-retired');
    });

    it('drops anything that is not part of an attempt', async () => {
      const attempt = makeAttempt({}, 'r1');
      const recorded = await journal.record({ ...attempt, serializedTransaction: '0x02ab' } as NewL1Attempt);
      expect(recorded).not.toHaveProperty('serializedTransaction');
      expect(journal.getAttempts()[0]).not.toHaveProperty('serializedTransaction');
    });

    it.each<[L1AttemptRejection, () => Partial<NewL1Attempt>]>([
      ['wrong-nonce', () => ({ nonce: 6 })],
      ['wrong-nonce', () => ({ nonce: 4 })],
      ['target-passed', () => ({ target: { blockNumber: l1.head.number } })],
      ['invalid-hash', () => ({ hash: '0x02f8720182' as Hex })],
      ['invalid-hash', () => ({ hash: `0x${'AB'.repeat(32)}` as Hex })],
      ['sender-fenced', () => ({ sender: EthAddress.fromNumber(3), nonce: 0 })],
    ])('rejects an attempt with %s', async (reason, getOverrides) => {
      await expectRejection(record(getOverrides()), reason);
      expect(journal.getAttempts()).toEqual([]);
    });
  });

  describe('crashes', () => {
    it('keeps the account until the target if it does not know whether the attempt was sent', async () => {
      const attempt = await record({}, 'r1');
      await restart();
      expect(journal.getAttempts()).toEqual([attempt]);
      expectFenced(x, 'live-attempt');

      await mineAndReconcile();
      expectAvailable(x, 5);
    });

    it('finds an attempt that was mined while it was down, even if its account is no longer in use', async () => {
      const attempt = await record({}, 'r1');
      l1.mine(attempt);
      const { changed } = await restart([y]);
      expect(changed).toMatchObject([{ hash: attempt.hash, state: { type: 'mined' } }]);
    });

    it('finds an attempt that lands long after its target', async () => {
      const attempt = await record({}, 'r1');
      await mineAndReconcile();
      await restart();
      l1.mine();
      await mineAndReconcile(attempt);
      expect(getState(attempt)).toMatchObject({ type: 'mined' });
    });

    it('does not accept an attempt that cannot be written', async () => {
      store.failing = true;
      await expect(record({}, 'r1')).rejects.toThrow('disk full');
      expect(journal.getAttempts()).toEqual([]);

      store.failing = false;
      await expect(record({}, 'r1')).resolves.toBeDefined();
    });

    it('changes nothing if a reconciliation cannot be written', async () => {
      const attempt = await record({}, 'r1');
      store.failing = true;
      await expect(mineAndReconcile(attempt)).rejects.toThrow('disk full');
      expect(getState(attempt)).toEqual({ type: 'live' });
      expectFenced(x, 'live-attempt');
    });

    it('has nothing to change after a restart at the same block', async () => {
      const [first, second] = [await record({}, 'r1'), await record({ sender: y }, 'r2')];
      await mineAndReconcile(first);
      expect(getState(second)).toMatchObject({ type: 'missed' });
      await expect(restart()).resolves.toEqual({ applied: true, changed: [], reorgedSenders: [] });
    });

    it('ignores attempts on other chains, and keeps them', async () => {
      await record({}, 'r1');
      await journal.stop();
      journal = await open([x, y], CHAIN_ID + 1);
      await reconcile();
      expectAvailable(x, 5);
      expect(journal.getAttempts()).toEqual([]);
      await expect(store.loadAttempts()).resolves.toHaveLength(1);
    });
  });

  describe('L1 reorgs and unreliable reads', () => {
    it('undoes an outcome whose block is dropped, with its fences and spend', async () => {
      const first = await record({}, 'r1');
      await mineAndReconcile();
      const second = await record({ maxFeePerGas: 20n, target: { blockNumber: l1.head.number + 2n } }, 'r2');
      await mineAndReconcile(first);
      expect(journal.getUnresolvedSpend()).toBe(0n);

      l1.reorgTo(l1.head.number - 1n);
      const { changed, reorgedSenders } = await mineAndReconcile();

      expect(changed.map(({ hash }) => hash)).toEqual([first.hash, second.hash]);
      expect(reorgedSenders).toEqual([x]);
      expect(getState(first)).toMatchObject({ type: 'missed' });
      expect(getState(second)).toEqual({ type: 'live' });
      expectFenced(x, 'live-attempt');
      expect(journal.getUnresolvedSpend()).toBe(second.maxSpend);

      await mineAndReconcile(second);
      expect(getState(first)).toEqual({ type: 'displaced', irreversible: false, winner: second.hash });
    });

    it('follows an outcome that moves to another block', async () => {
      const attempt = await record({}, 'r1');
      await mineAndReconcile({ ...attempt, status: 'success' });
      l1.reorgTo(l1.head.number - 1n);

      const { reorgedSenders } = await mineAndReconcile({ ...attempt, status: 'reverted' });
      expect(getState(attempt)).toMatchObject({ type: 'mined', blockHash: l1.head.hash, status: 'reverted' });
      expect(reorgedSenders).toEqual([x]);
    });

    it('reviews a miss if the target block is replaced', async () => {
      const attempt = await record({}, 'r1');
      await mineAndReconcile();
      const targetBlock = l1.head;
      expect(getState(attempt)).toEqual({ type: 'missed', targetBlockHash: targetBlock.hash });

      l1.reorgTo(targetBlock.number - 1n);
      await reconcile();
      expectFenced(x, 'behind');
      await expectRejection(record({}, 'r2'), 'sender-fenced');

      await mineAndReconcile(attempt);
      expect(getState(attempt)).toMatchObject({ type: 'mined' });
    });

    it('reviews a miss if the target block is replaced by another without the attempt', async () => {
      const attempt = await record({}, 'r1');
      await mineAndReconcile();
      l1.reorgTo(l1.head.number - 1n);
      const { changed } = await mineAndReconcile();
      expect(changed.map(({ hash }) => hash)).toEqual([attempt.hash]);
      expect(getState(attempt)).toEqual({ type: 'missed', targetBlockHash: l1.head.hash });
    });

    it('does not read the target block of a miss again once it is final, also after a restart', async () => {
      const getBlock = jest.spyOn(l1.client, 'getBlock');
      const attempts = await timesAsync(5, async () => {
        const attempt = await record({}, 'r1');
        await mineAndReconcile();
        return attempt;
      });
      const targets = attempts.map(({ target }) => target.blockNumber);
      const countReads = async (reconcile: () => Promise<unknown>) => {
        getBlock.mockClear();
        await reconcile();
        return getBlock.mock.calls.filter(([args]) => targets.includes(args!.blockNumber!)).length;
      };
      await expect(countReads(mineAndReconcile)).resolves.toBe(5);
      l1.finalize();
      await expect(countReads(mineAndReconcile)).resolves.toBe(5);
      await expect(countReads(mineAndReconcile)).resolves.toBe(0);
      await expect(countReads(restart)).resolves.toBe(0);

      expect(journal.getAttempts()).toHaveLength(5);
      expect(journal.getWorkHold(DEPLOYMENT, 'r1')).toMatchObject({ sender: x, nonce: 5 });
      await mineAndReconcile(attempts[1]);
      expect(getState(attempts[1])).toMatchObject({ type: 'mined' });
      expect(getState(attempts[4])).toMatchObject({ type: 'displaced', winner: attempts[1].hash });
    });

    describe('with many attempts at a nonce', () => {
      let attempts: L1Attempt[];
      let reads: Hex[];
      let mostAtOnce: number;

      beforeEach(async () => {
        attempts = await timesAsync(100, async () => {
          const attempt = await record({}, 'r1');
          await mineAndReconcile();
          return attempt;
        });
        // The order in which they are read from the store says nothing.
        jest.spyOn(store, 'loadAttempts').mockResolvedValue(journal.getAttempts().reverse());
        await restart();
        reads = [];
        mostAtOnce = 0;
        let running = 0;
        const { getTransactionReceipt } = l1.client;
        jest.spyOn(l1.client, 'getTransactionReceipt').mockImplementation(async args => {
          reads.push(args.hash);
          mostAtOnce = Math.max(mostAtOnce, ++running);
          try {
            return await getTransactionReceipt(args);
          } finally {
            running--;
          }
        });
      });

      it('finds the last one without asking for the receipts of the rest', async () => {
        await mineAndReconcile(attempts[99]);
        expect(getState(attempts[99])).toMatchObject({ type: 'mined' });
        expect(getState(attempts[0])).toMatchObject({ type: 'displaced', winner: attempts[99].hash });
        expect(reads.length).toBeLessThan(attempts.length / 2);
        expect(reads).not.toContain(attempts[0].hash);
      });

      it('finds the first one without asking for all the receipts at once', async () => {
        await mineAndReconcile(attempts[0]);
        expect(getState(attempts[0])).toMatchObject({ type: 'mined' });
        expect(getState(attempts[99])).toMatchObject({ type: 'displaced', winner: attempts[0].hash });
        expect(mostAtOnce).toBeLessThan(attempts.length / 2);
      });

      it('asks for all the receipts before it says that the winner is unknown', async () => {
        await mineAndReconcile({ sender: x, nonce: 5, hash: numberToHex(1, { size: 32 }) });
        expectFenced(x, 'unknown-winner');
        expect(new Set(reads)).toEqual(new Set(attempts.map(({ hash }) => hash)));
        expect(getState(attempts[99])).toEqual({ type: 'live' });
        expect(mostAtOnce).toBeLessThan(attempts.length / 2);
      });
    });

    it('reviews a miss whose target block was replaced before it was final', async () => {
      const attempt = await record({}, 'r1');
      await mineAndReconcile();
      l1.reorgTo(l1.head.number - 1n);
      l1.mine();
      const { hash } = l1.head;
      l1.finalize();
      await mineAndReconcile();
      expect(getState(attempt)).toMatchObject({ type: 'missed', targetBlockHash: hash });
    });

    it('offers again the lower of two nonces that a reorg left open', async () => {
      const first = await record({}, 'r1');
      await mineAndReconcile(first);
      const second = await record({ target: { blockNumber: l1.head.number + 2n } }, 'r2');
      l1.reorgTo(l1.head.number - 1n);
      await mineAndReconcile();
      expect(getState(first)).toMatchObject({ type: 'missed' });
      expectFenced(x, 'live-attempt');

      await mineAndReconcile();
      await mineAndReconcile();
      expectAvailable(x, 5);
      const third = await record({}, 'r3');
      await mineAndReconcile(third, second);
      expect([first, second, third].map(attempt => getState(attempt)?.type)).toEqual(['displaced', 'mined', 'mined']);
    });

    it('does not rely on a node that is on another fork', async () => {
      const attempt = await record({}, 'r1');
      l1.mine(attempt);
      const { head } = l1;
      const otherFork = new FakeL1(0xf0cc0000);
      otherFork.setTransactionCount(x, 5);
      times(Number(head.number), () => otherFork.mine());

      // As behind a load balancer whose nodes disagree.
      l1.transactionCountNode = otherFork;
      await expect(journal.reconcile(head)).rejects.toThrow('header for hash not found');
      expect(getState(attempt)).toEqual({ type: 'live' });
    });

    it('does not trust a finalized block from another fork', async () => {
      const attempt = await record({}, 'r1');
      l1.mine(attempt);
      l1.finalize(numberToHex(0xf0, { size: 32 }));
      await reconcile();
      expect(getState(attempt)).toMatchObject({ type: 'mined', irreversible: false });
    });

    it('does not take a target block that the RPC does not have for a miss', async () => {
      const attempt = await record({}, 'r1');
      times(2, () => l1.mine());
      l1.missingBlocks.add(attempt.target.blockNumber);
      await expect(reconcile()).rejects.toThrow();
      expect(getState(attempt)).toEqual({ type: 'live' });
      expectFenced(x, 'live-attempt');
    });

    it('does not take a lagging RPC for a miss or a reorg', async () => {
      const attempt = await record({ target: { blockNumber: l1.head.number + 2n } }, 'r1');
      const early = l1.head;
      await mineAndReconcile();
      expect(getState(attempt)).toEqual({ type: 'live' });
      await mineAndReconcile(attempt);

      await expect(journal.reconcile(early)).resolves.toEqual({ applied: false, changed: [], reorgedSenders: [] });
      expect(getState(attempt)).toMatchObject({ type: 'mined' });
      expectFenced(x, 'behind');

      await reconcile();
      expectAvailable(x, 6);
    });

    it('recognizes a lagging RPC after a restart', async () => {
      const early = l1.head;
      const attempt = await record({}, 'r1');
      await mineAndReconcile(attempt);
      await journal.stop();
      journal = await open();

      await expect(journal.reconcile(early)).resolves.toMatchObject({ applied: false });
      expectFenced(x, 'not-reconciled');
    });

    it('changes nothing if L1 has a reorg during the reads', async () => {
      const attempt = await record({}, 'r1');
      l1.mine(attempt);
      const { head } = l1;
      l1.onReceiptRead = () => {
        l1.reorgTo(head.number - 1n);
        l1.mine();
      };
      await expect(journal.reconcile(head)).rejects.toThrow();
      expect(getState(attempt)).toEqual({ type: 'live' });
    });

    it('works with an RPC that cannot read nonces by block hash', async () => {
      l1.supportsBlockHash = false;
      const attempt = await record({}, 'r1');
      await mineAndReconcile(attempt);
      expect(getState(attempt)).toMatchObject({ type: 'mined' });
      expectAvailable(x, 6);

      const { head } = l1;
      l1.reorgTo(head.number - 1n);
      l1.mine();
      await expect(journal.reconcile(head)).rejects.toThrow(/is now/);
    });

    it('checks a new attempt against the reconciliation in progress', async () => {
      const attempt = await record({}, 'r1');
      await mineAndReconcile();
      const { promise, resolve } = promiseWithResolvers<void>();
      l1.receiptGate = promise;
      l1.mine(attempt);
      const next = makeAttempt({ nonce: 5 }, 'r2');
      const reconciliation = reconcile();
      const recording = journal.record(next);
      resolve();

      await reconciliation;
      await expectRejection(recording, 'wrong-nonce');
    });
  });

  describe('bundles', () => {
    const target = () => ({ blockNumber: l1.head.number + 1n });
    const isRecorded = ({ hash }: L1Attempt, bundleId: string, targetBlockNumber = l1.head.number + 1n) =>
      journal.hasBundledAttempt({ hash, bundleId, targetBlockNumber });

    it('does not count a transaction that goes to the public RPC as one of a bundle', async () => {
      const route = { type: 'ordinary', kind: 'initial' } as const;
      const recorded = await journal.record(makeAttempt({ bundleId: 'first', target: target(), route }, 'r1'));
      expect(isRecorded(recorded, 'first')).toBe(false);
    });

    it('keeps every bundle of a transaction that is offered again, also after a restart', async () => {
      const attempt = makeAttempt({ bundleId: 'first', target: target() }, 'r1');
      const recorded = await journal.record(attempt);
      expect(isRecorded(recorded, 'first')).toBe(true);
      expect(isRecorded(recorded, 'second')).toBe(false);
      expect(isRecorded(recorded, 'first', l1.head.number + 2n)).toBe(false);

      await mineAndReconcile();
      expect(isRecorded(recorded, 'first', l1.head.number)).toBe(false);
      await journal.record({ ...attempt, bundleId: 'second', target: target() });
      await restart();
      expect(isRecorded(recorded, 'second')).toBe(true);
      expect(isRecorded(recorded, 'first')).toBe(false);

      await mineAndReconcile();
      await journal.record({ ...attempt, bundleId: undefined, target: target() });
      expect(journal.getAttempts()).toMatchObject([{ generation: 3, bundleIds: ['first', 'second'] }]);
    });
  });

  describe('targets of transactions that were not sent', () => {
    /** Records an attempt that has three blocks to land. */
    const recordWindow = (overrides: Partial<NewL1Attempt> = {}, ...workKeys: string[]) =>
      record({ target: { blockNumber: l1.head.number + 3n }, ...overrides }, ...workKeys);

    const getTarget = ({ hash }: L1Attempt) => journal.getAttempts().find(attempt => attempt.hash === hash)?.target;

    it('frees the account after the next block, also after a restart, and keeps the nonce and the work', async () => {
      const first = await recordWindow({}, 'r1');
      const spend = journal.getUnresolvedSpend();
      await expect(journal.shortenTarget(first.hash)).resolves.toBe(true);
      expect(getTarget(first)).toEqual({ blockNumber: l1.head.number + 1n, parentHash: l1.head.hash });
      expectFenced(x, 'live-attempt');

      l1.mine();
      await restart();
      expect(getState(first)).toMatchObject({ type: 'missed' });
      expectAvailable(x, 5);
      expect(journal.getUnresolvedSpend()).toBe(spend);
      expect(journal.getWorkHold(DEPLOYMENT, 'r1')).toMatchObject({ sender: x, nonce: 5 });
      await expectRejection(record({ sender: y }, 'r1'), 'work-held');
      await expect(record({}, 'r1')).resolves.toMatchObject({ nonce: 5 });
    });

    it('recognizes the transaction if it lands anyway, once another one has the same nonce', async () => {
      const first = await recordWindow({}, 'r1');
      await journal.shortenTarget(first.hash);
      await mineAndReconcile();
      const second = await record({}, 'r1');

      await mineAndReconcile({ ...first, status: 'success', cost: 70n });

      expect(getState(first)).toMatchObject({ type: 'mined', cost: 70n });
      expect(getState(second)).toMatchObject({ type: 'displaced', winner: first.hash });
      expectAvailable(x, 6);
    });

    it('goes from the last block that it was reconciled with, and never to a later target', async () => {
      const first = await recordWindow();
      await mineAndReconcile();
      await journal.shortenTarget(first.hash);
      expect(getTarget(first)).toEqual({ blockNumber: l1.head.number + 1n, parentHash: l1.head.hash });
      await expect(journal.shortenTarget(first.hash)).resolves.toBe(false);

      const next = await record({ sender: y });
      await expect(journal.shortenTarget(next.hash)).resolves.toBe(false);
      expect(getTarget(next)).toEqual(next.target);
    });

    it.each<[string, Partial<NewL1Attempt>]>([
      ['is public', { route: { type: 'ordinary', kind: 'initial' } }],
      ['is in a bundle', { bundleId: 'b1' }],
    ])('does not change an attempt that %s', async (_, overrides) => {
      const attempt = await recordWindow(overrides);
      await expect(journal.shortenTarget(attempt.hash)).resolves.toBe(false);
      expect(getTarget(attempt)).toEqual(attempt.target);
    });

    it('does not change an attempt that has an outcome, nor one that it does not know', async () => {
      const missed = await record({ sender: y });
      const mined = await recordWindow();
      await mineAndReconcile({ ...mined, status: 'success', cost: 1n });
      for (const { hash, target } of [mined, missed]) {
        await expect(journal.shortenTarget(hash)).resolves.toBe(false);
        expect(journal.getAttempts().find(attempt => attempt.hash === hash)?.target).toEqual(target);
      }
      await expect(journal.shortenTarget(numberToHex(1, { size: 32 }))).resolves.toBe(false);
    });

    it('keeps the target if the new one cannot be written', async () => {
      const attempt = await recordWindow();
      jest.spyOn(store, 'saveAttempts').mockRejectedValueOnce(new Error('disk full'));
      await expect(journal.shortenTarget(attempt.hash)).rejects.toThrow('disk full');
      expect(getTarget(attempt)).toEqual(attempt.target);
      await mineAndReconcile();
      expectFenced(x, 'live-attempt');
    });
  });

  describe('work', () => {
    it('does not move displaced work to another account or nonce before finality', async () => {
      const first = await record({}, 'r1');
      await mineAndReconcile();
      await expectRejection(record({ sender: y }, 'r1'), 'work-held');
      await record({}, 'r2');
      await mineAndReconcile(first);

      expect(journal.getWorkHold(DEPLOYMENT, 'r2')).toEqual({ sender: x, nonce: 5, retired: false });
      await expectRejection(record({ sender: y }, 'other', 'r2'), 'work-held');
      await expectRejection(record({ sender: x }, 'r2'), 'work-held');
      await record({ sender: y }, 'r3');

      l1.finalize();
      await mineAndReconcile();
      expect(journal.getWorkHold(DEPLOYMENT, 'r2')).toBeUndefined();
      await expect(record({ sender: y }, 'r2')).resolves.toMatchObject({ nonce: 8 });
    });

    it('keeps the work of an attempt that reverted until finality', async () => {
      const attempt = await record({}, 'r1');
      await mineAndReconcile({ ...attempt, status: 'reverted' });
      await expectRejection(record({}, 'r1'), 'work-held');

      l1.finalize();
      await reconcile();
      await expect(record({}, 'r1')).resolves.toMatchObject({ nonce: 6 });
    });

    it('lets the same account and nonce retry the work', async () => {
      await record({}, 'r1', 'r2');
      await mineAndReconcile();
      await expect(record({}, 'r2', 'r3')).resolves.toMatchObject({ nonce: 5 });
    });

    it('does not mix up the work of different deployments', async () => {
      await record({}, 'r1');
      const deployment = { ...DEPLOYMENT, vault: EthAddress.fromNumber(101) };
      await expect(record({ sender: y, deployment }, 'r1')).resolves.toBeDefined();
    });

    it('tracks attempts whose work was retired, without allowing new ones', async () => {
      const attempt = await record({}, 'r1', 'r2');
      await journal.retireWork(DEPLOYMENT, ['r1']);
      expectFenced(x, 'live-attempt');
      await restart();
      await mineAndReconcile();

      await expectRejection(record({}, 'r1'), 'work-retired');
      await record({}, 'r2');
      await mineAndReconcile(attempt);
      expect(getState(attempt)).toMatchObject({ type: 'mined' });
    });

    it('forgets only attempts with an irreversible outcome', async () => {
      const first = await record({}, 'r1');
      await mineAndReconcile();
      const second = await record({}, 'r2');
      await mineAndReconcile(second);
      await expect(journal.forget([first.hash, second.hash])).rejects.toThrow(/can still change/);

      l1.finalize();
      await reconcile();
      expect(getState(first)).toEqual({ type: 'displaced', irreversible: true, winner: second.hash });
      await journal.forget([first.hash, second.hash]);
      await expect(store.loadAttempts()).resolves.toEqual([]);
      await restart();
      expectAvailable(x, 6);
    });
  });

  it('counts the spend of competing attempts once, at the highest', async () => {
    await record({ gasLimit: 100n, maxFeePerGas: 30n });
    await record({ sender: y, gasLimit: 100n, maxFeePerGas: 1n, value: 7n });
    expect(journal.getUnresolvedSpend()).toBe(3000n + 107n);

    await mineAndReconcile();
    await record({ gasLimit: 100n, maxFeePerGas: 20n });
    expect(journal.getUnresolvedSpend()).toBe(3000n + 107n);
  });

  describe('ordinary transactions', () => {
    const ordinary = (kind: 'initial' | 'speed-up' | 'cancellation', blocks = 10n): Partial<NewL1Attempt> => ({
      route: { type: 'ordinary', kind },
      nonce: 5,
      target: { blockNumber: l1.head.number + blocks },
    });

    it('accepts replacements of a live transaction, but nothing else until its target passes', async () => {
      const first = await record(ordinary('initial', 2n), 'batch');
      const second = await record(ordinary('speed-up', 2n), 'batch');
      await expectRejection(record(ordinary('initial')), 'sender-fenced');
      await expectRejection(record(), 'sender-fenced');

      await mineAndReconcile();
      expectFenced(x, 'live-attempt');
      await mineAndReconcile();
      expectAvailable(x, 5);

      const third = await record({}, 'r1');
      await mineAndReconcile(first);
      expect(getState(first)).toMatchObject({ type: 'mined' });
      expect([second, third].map(getState)).toEqual(
        times(2, () => ({ type: 'displaced', irreversible: false, winner: first.hash })),
      );
    });

    it('does not accept a replacement while a private attempt is live', async () => {
      await record(ordinary('initial', 1n), 'batch');
      await mineAndReconcile();
      await record({}, 'r1');
      await expectRejection(record(ordinary('speed-up'), 'batch'), 'sender-fenced');
    });

    it.each(['private', 'ordinary'] as const)(
      'knows the outcome if the %s one of two attempts at a nonce wins',
      async winner => {
        const privateAttempt = await record({}, 'r1');
        await mineAndReconcile();
        const ordinaryAttempt = await record(ordinary('initial'), 'batch');
        const [won, lost] =
          winner === 'private' ? [privateAttempt, ordinaryAttempt] : [ordinaryAttempt, privateAttempt];

        await mineAndReconcile(won);
        expect(getState(won)).toMatchObject({ type: 'mined' });
        expect(getState(lost)).toMatchObject({ type: 'displaced', winner: won.hash });
        expectAvailable(x, 6);
      },
    );
  });
});

/** Keeps the attempts serialized, as a store on disk does. */
class MemoryStore implements IL1AttemptStore {
  public failing = false;
  private readonly attempts = new Map<Hex, string>();

  public saveAttempts(attempts: L1Attempt[]): Promise<void> {
    if (this.failing) {
      return Promise.reject(new Error('disk full'));
    }
    attempts.forEach(attempt => this.attempts.set(attempt.hash, jsonStringify(attempt)));
    return Promise.resolve();
  }

  public loadAttempts(): Promise<L1Attempt[]> {
    return Promise.resolve([...this.attempts.values()].map(value => jsonParseWithSchema(value, L1AttemptSchema)));
  }

  public deleteAttempts(hashes: Hex[]): Promise<void> {
    hashes.forEach(hash => this.attempts.delete(hash));
    return Promise.resolve();
  }

  public close(): Promise<void> {
    return Promise.resolve();
  }
}
