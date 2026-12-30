import { times } from '@aztec-labs/foundation/collection';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { toArray } from '@aztec-labs/foundation/iterable';
import type { AztecAsyncKVStore } from '@aztec-labs/kv-store';
import { openTmpStore } from '@aztec-labs/kv-store/lmdb-v2';
import { numberToHex } from 'viem';

import {
  type AccountedBlock,
  type AccountedBlockId,
  type AccountedTransaction,
  AccountingLedger,
  type AccountingUpdate,
  type SentTransaction,
} from './accounting-ledger.js';

const DAY_S = 24 * 60 * 60;
const BLOCKS_PER_DAY = 100;
const START_S = 1_800_000_000;

describe('AccountingLedger', () => {
  const account = EthAddress.fromNumber(1);
  const otherAccount = EthAddress.fromNumber(2);

  let store: AztecAsyncKVStore;
  let ledger: AccountingLedger;

  const open = async () => {
    const opened = new AccountingLedger(store, 'domain');
    await opened.load();
    return opened;
  };

  /** Returns the block at some days since the start. */
  const at = (days: number): AccountedBlockId => {
    const number = Math.round(days * BLOCKS_PER_DAY) + 1;
    return {
      number,
      hash: numberToHex(number, { size: 32 }),
      timestamp: BigInt(START_S + Math.round(days * DAY_S)),
    };
  };

  const makeBlock = (days: number, content: Partial<AccountedBlock> = {}): AccountedBlock => ({
    ...at(days),
    earned: {},
    collected: { aztec: 0n, wei: 0n },
    transactions: [],
    unpaid: [],
    ...content,
  });

  const makeSent = (nonce: number, fields: Partial<SentTransaction> = {}): SentTransaction => ({
    sender: account,
    nonce,
    hash: numberToHex(nonce + 1000, { size: 32 }),
    type: 'execution',
    route: 'ordinary',
    ...fields,
  });

  const makeTransaction = (nonce: number, fields: Partial<AccountedTransaction> = {}): AccountedTransaction => ({
    ...makeSent(nonce),
    status: 'success',
    cost: 10n,
    ...fields,
  });

  const advance = (days: number, update: Partial<AccountingUpdate> = {}) =>
    ledger.advance({
      cursor: at(days),
      completeSince: ledger.getState()?.completeSince ?? at(days).timestamp,
      blocks: [],
      nonces: [],
      reviewedUnpaid: [],
      ...update,
    });

  const getExecutionFees = (window: '7d' | '30d') =>
    ledger.getTotals(window).getFees('execution', 'ordinary', 'success');

  const summarize = (from: AccountingLedger) =>
    (['7d', '30d'] as const).map(window => {
      const { earned, collected, unpaid } = from.getTotals(window);
      const execution = from.getTotals(window).getFees('execution', 'ordinary', 'success');
      return { earned, collected, unpaid, execution };
    });

  /** Checks that what is kept up to date is the same as what is calculated from what is saved. */
  const expectSameAfterRestart = async () => {
    const reopened = await open();
    expect(reopened.getState()).toEqual(ledger.getState());
    expect(summarize(reopened)).toEqual(summarize(ledger));
  };

  beforeEach(async () => {
    store = await openTmpStore('accounting-ledger');
    ledger = await open();
  });

  afterEach(() => store.close());

  it('adds up what each block has, by kind', async () => {
    await advance(0);
    await advance(1, {
      blocks: [
        makeBlock(0.5, {
          earned: { ['gas_reimbursement']: { aztec: 100n, wei: 10n }, ['execution_tip']: { aztec: 50n, wei: 5n } },
          transactions: [
            makeTransaction(0),
            makeTransaction(1, { cost: 3n, status: 'reverted' }),
            makeTransaction(2, { cost: 7n, type: 'settle', route: 'private' }),
          ],
        }),
        makeBlock(0.6, {
          earned: { ['execution_tip']: { aztec: 20n, wei: 1n }, ['latency_tip']: { aztec: 30n, wei: 3n } },
          collected: { aztec: 150n, wei: 16n },
          transactions: [makeTransaction(3, { cost: 5n })],
        }),
      ],
    });

    const totals = ledger.getTotals('7d');
    expect(totals.earned).toEqual({
      ['gas_reimbursement']: { aztec: 100n, wei: 10n },
      ['execution_tip']: { aztec: 70n, wei: 6n },
      ['latency_tip']: { aztec: 30n, wei: 3n },
    });
    expect(totals.collected).toEqual({ aztec: 150n, wei: 16n });
    expect(totals.getFees('execution', 'ordinary', 'success')).toBe(15n);
    expect(totals.getFees('execution', 'ordinary', 'reverted')).toBe(3n);
    expect(totals.getFees('settle', 'private', 'success')).toBe(7n);
    expect(totals.getFees('collect', 'ordinary', 'success')).toBe(0n);
    await expectSameAfterRestart();
  });

  it('leaves out the transactions that are not for the relayer nor proofs', async () => {
    await advance(0);
    await advance(1, { blocks: [makeBlock(1, { transactions: [makeTransaction(0, { type: undefined })] })] });
    expect(getExecutionFees('7d')).toBe(0n);
  });

  it('takes away what leaves each window, also if the later blocks have nothing', async () => {
    await advance(0);
    await advance(1, {
      blocks: [
        makeBlock(0.5, { transactions: [makeTransaction(0, { cost: 1n })] }),
        makeBlock(1, { transactions: [makeTransaction(1, { cost: 20n })] }),
      ],
    });
    expect([getExecutionFees('7d'), getExecutionFees('30d')]).toEqual([21n, 21n]);

    await advance(7.75);
    expect([getExecutionFees('7d'), getExecutionFees('30d')]).toEqual([20n, 21n]);
    await expectSameAfterRestart();

    // The window does not have the time at which it starts.
    await advance(8);
    expect([getExecutionFees('7d'), getExecutionFees('30d')]).toEqual([0n, 21n]);
    await expectSameAfterRestart();

    await advance(30.75);
    expect([getExecutionFees('7d'), getExecutionFees('30d')]).toEqual([0n, 20n]);
    await expectSameAfterRestart();

    await advance(31);
    expect([getExecutionFees('7d'), getExecutionFees('30d')]).toEqual([0n, 0n]);
    expect(await toArray(ledger.getBlocksInReverse())).toEqual([]);
  });

  it('counts each new block only in the windows that it is in after a long time without running', async () => {
    await advance(0);
    await advance(1, { blocks: [makeBlock(1, { transactions: [makeTransaction(0, { cost: 1n })] })] });
    await advance(40, {
      blocks: [
        makeBlock(5, { transactions: [makeTransaction(1, { cost: 20n })] }),
        makeBlock(20, { transactions: [makeTransaction(2, { cost: 300n })] }),
        makeBlock(39, { transactions: [makeTransaction(3, { cost: 4000n })] }),
      ],
    });
    expect([getExecutionFees('7d'), getExecutionFees('30d')]).toEqual([4000n, 4300n]);
    await expectSameAfterRestart();

    await advance(50);
    expect([getExecutionFees('7d'), getExecutionFees('30d')]).toEqual([0n, 4000n]);
    await expectSameAfterRestart();
  });

  it('says that a window is complete once it knows everything since it starts', async () => {
    expect(ledger.isComplete('7d')).toBe(false);
    await advance(0);
    expect(ledger.isComplete('7d')).toBe(false);
    await advance(6.99);
    expect(ledger.isComplete('7d')).toBe(false);
    await advance(7);
    expect([ledger.isComplete('7d'), ledger.isComplete('30d')]).toEqual([true, false]);

    // Something was missed.
    await advance(8, { completeSince: at(7.5).timestamp });
    expect(ledger.isComplete('7d')).toBe(false);
    await advance(14.5);
    expect([ledger.isComplete('7d'), ledger.isComplete('30d')]).toEqual([true, false]);
    await advance(37.5);
    expect([ledger.isComplete('7d'), ledger.isComplete('30d')]).toEqual([true, true]);
    expect((await open()).isComplete('30d')).toBe(true);
  });

  it('does not count a block twice', async () => {
    await advance(0);
    const blocks = [makeBlock(1, { transactions: [makeTransaction(0)] })];
    await advance(1, { blocks });
    await expect(advance(1, { blocks })).rejects.toThrow();
    expect(getExecutionFees('7d')).toBe(10n);
    await expectSameAfterRestart();
  });

  it('remembers what the transactions with each nonce are for', async () => {
    const [first, replacement] = [makeSent(1), makeSent(1, { hash: '0xaa', route: 'private' })];
    const cancellation = makeSent(1, { hash: '0xbb', type: undefined });
    const others = [makeSent(10), makeSent(1, { sender: otherAccount })];
    for (const transaction of [first, replacement, cancellation, ...others]) {
      await ledger.saveSent(transaction);
    }
    const sent = await (await open()).getSent(first);
    expect(sent).toHaveLength(3);
    expect(sent).toEqual(expect.arrayContaining([first, replacement, cancellation]));
  });

  it('knows the last nonce that each account signed with, until it forgets its transactions', async () => {
    expect(await ledger.getLastSentNonces()).toEqual([]);
    const lastSent = [
      { sender: account, nonce: 10 },
      { sender: otherAccount, nonce: 1 },
    ];
    for (const transaction of [
      makeSent(1),
      makeSent(10),
      makeSent(2),
      ...times(2, i => makeSent(i, { sender: otherAccount })),
    ]) {
      await ledger.saveSent(transaction);
    }
    const found = await (await open()).getLastSentNonces();
    expect(found).toHaveLength(2);
    expect(found).toEqual(expect.arrayContaining(lastSent));

    await advance(0);
    await advance(1, { blocks: [makeBlock(1, { transactions: [makeTransaction(10)] })] });
    await advance(31);
    expect(await ledger.getLastSentNonces()).toEqual([lastSent[1]]);
  });

  it('forgets the transactions with a nonce when its block leaves the longest window', async () => {
    const [mined, replaced, later] = [makeSent(1), makeSent(1, { hash: '0xaa' }), makeSent(2)];
    for (const transaction of [mined, replaced, later]) {
      await ledger.saveSent(transaction);
    }
    await advance(0);
    await advance(1, { blocks: [makeBlock(1, { transactions: [makeTransaction(1)] })] });
    await advance(30);
    expect(await ledger.getSent(mined)).toHaveLength(2);
    await advance(31);
    expect(await ledger.getSent(mined)).toEqual([]);
    expect(await ledger.getSent(later)).toEqual([later]);
  });

  it('counts an unpaid execution once', async () => {
    const execution = { sender: account, nonce: 3 };
    const [paid, unpaid] = [
      { sender: otherAccount, nonce: 3 },
      { ...execution, cost: 8n },
    ];
    await advance(0);
    await ledger.addUnpaid([execution, paid]);
    expect(await ledger.getUnpaidCandidates()).toEqual(expect.arrayContaining([execution, paid]));

    await advance(1, { blocks: [makeBlock(1, { unpaid: [unpaid] })], reviewedUnpaid: [execution, paid] });
    // Neither the one that a block has nor the one that turned out to be something else is looked at again.
    await ledger.addUnpaid([execution, paid]);
    expect(await ledger.getUnpaidCandidates()).toEqual([]);
    expect(ledger.getTotals('7d').unpaid).toEqual({ count: 1, cost: 8n });
    await expectSameAfterRestart();

    await advance(8);
    expect(ledger.getTotals('7d').unpaid).toEqual({ count: 0, cost: 0n });
    expect(ledger.getTotals('30d').unpaid).toEqual({ count: 1, cost: 8n });
  });

  it('goes back to an earlier block and reads the later ones again', async () => {
    const execution = { sender: account, nonce: 0 };
    await advance(0, { nonces: [{ sender: account, nonce: 0 }] });
    await advance(1, {
      blocks: [makeBlock(1, { transactions: [makeTransaction(0, { cost: 1n })] })],
      nonces: [{ sender: account, nonce: 1 }],
    });
    await ledger.addUnpaid([execution]);
    await advance(2, {
      blocks: [makeBlock(2, { transactions: [makeTransaction(1)], unpaid: [{ ...execution, cost: 1n }] })],
      nonces: [{ sender: account, nonce: 2 }],
      reviewedUnpaid: [execution],
    });
    expect(await ledger.getNonces()).toEqual([{ sender: account, nonce: 2 }]);

    await ledger.rewind(at(1));
    expect(ledger.getState()?.cursor).toEqual(at(1));
    expect(await ledger.getNonces()).toEqual([{ sender: account, nonce: 1 }]);
    expect(getExecutionFees('7d')).toBe(1n);
    expect(ledger.getTotals('7d').unpaid.count).toBe(0);
    expect(await ledger.getUnpaidCandidates()).toEqual([execution]);
    await expectSameAfterRestart();

    await advance(2, { blocks: [makeBlock(2, { transactions: [makeTransaction(1, { cost: 5n })] })] });
    expect(getExecutionFees('7d')).toBe(6n);
  });

  it('does not say that a window is complete if it goes back to a time with blocks that it does not have', async () => {
    await advance(0);
    await advance(31, { blocks: [makeBlock(30.5)] });
    expect(ledger.isComplete('30d')).toBe(true);
    await ledger.rewind(at(30.5));
    expect(ledger.isComplete('30d')).toBe(false);
    await advance(31);
    expect(ledger.isComplete('30d')).toBe(true);
  });

  it('starts again without forgetting what the transactions are for', async () => {
    const sent = makeSent(1);
    await ledger.saveSent(sent);
    await advance(0, { nonces: [{ sender: account, nonce: 1 }] });
    await advance(1, { blocks: [makeBlock(1, { transactions: [makeTransaction(1)] })] });
    await ledger.reset();
    expect(ledger.getState()).toBeUndefined();
    expect(await ledger.getNonces()).toEqual([]);
    expect(getExecutionFees('30d')).toBe(0n);
    expect(await ledger.getSent(sent)).toEqual([sent]);
    await expectSameAfterRestart();
  });
});
