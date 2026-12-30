import type { IL1AttemptStore, L1Attempt } from '@aztec-labs/ethereum/l1-attempts';
import type { L1TxChannel } from '@aztec-labs/ethereum/l1-tx-utils';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { createLogger } from '@aztec-labs/foundation/log';
import { type Hex, numberToHex } from 'viem';

import type { AccountNonce, AccountingLedger, SentTransaction } from './accounting-ledger.js';
import { SentTransactions } from './sent-transactions.js';
import { getExecutionWorkKey } from './work-keys.js';

describe('SentTransactions', () => {
  const account = EthAddress.fromNumber(1);
  const formerAccount = EthAddress.fromNumber(2);
  const stranger = EthAddress.fromNumber(3);
  const vault = EthAddress.fromNumber(4);
  const makeHash = (n: number) => numberToHex(n, { size: 32 });

  let saved: SentTransaction[];
  /** What the ledger does before it saves something. */
  let onSave: () => Promise<void>;
  let sent: SentTransactions;

  beforeEach(() => {
    saved = [];
    onSave = () => Promise.resolve();
    sent = new SentTransactions([account], createLogger('relayer:test:sent-transactions'));
  });

  const attach = () => {
    const ledger: Partial<AccountingLedger> = {
      saveSent: async transaction => {
        await onSave();
        saved.push(transaction);
      },
      getSent: ({ sender, nonce }: AccountNonce) =>
        Promise.resolve(saved.filter(other => other.sender.equals(sender) && other.nonce === nonce)),
      close: () => Promise.resolve(),
    };
    sent.attach(ledger as AccountingLedger);
  };

  const sign = (
    nonce: number,
    hash: Hex,
    details: { purpose?: string; channel?: L1TxChannel; replaces?: Hex } = {},
  ) => {
    const { purpose, channel = 'public', replaces } = details;
    sent.onSigned({ sender: account, nonce, hash, channel, ...(replaces ? { replaces } : { purpose }) });
  };

  const makeAttempt = (hash: Hex, { sender = account, ...rest }: Partial<L1Attempt> = {}) => {
    const work = [{ key: getExecutionWorkKey(Fr.ONE), retired: false }];
    const deployment = { vault, rollupVersion: 6, ledger: '0x01' };
    const route = { type: 'ordinary' };
    return { sender, nonce: 7, hash, work, route, deployment, ...rest } as Partial<L1Attempt> as L1Attempt;
  };

  /** Returns a journal that has some attempts, seen by the accounting. */
  const observeJournal = (attempts: L1Attempt[] = []) =>
    sent.observe(
      {
        saveAttempts: () => Promise.resolve(),
        loadAttempts: () => Promise.resolve(attempts),
        deleteAttempts: () => Promise.resolve(),
        close: () => Promise.resolve(),
      } satisfies IL1AttemptStore,
      vault,
    );

  it('saves what each transaction of the prover is for, also of those from before there is a ledger', async () => {
    sign(0, makeHash(1), { purpose: 'mandatory_proof' });
    attach();
    sign(1, makeHash(2), { purpose: 'discretionary_proof', channel: 'bundle' });
    sign(2, makeHash(3), { purpose: 'discretionary_proof', channel: 'private' });
    sign(3, makeHash(4), { purpose: 'something else' });
    await sent.flush();
    expect(saved).toEqual([
      { sender: account, nonce: 0, hash: makeHash(1), type: 'mandatory_proof', route: 'ordinary' },
      { sender: account, nonce: 1, hash: makeHash(2), type: 'discretionary_proof', route: 'bundle' },
      { sender: account, nonce: 2, hash: makeHash(3), type: 'discretionary_proof', route: 'private' },
      { sender: account, nonce: 3, hash: makeHash(4), type: undefined, route: 'ordinary' },
    ]);
  });

  it('gives a replacement what the first transaction is for, and says that everyone can see it', async () => {
    attach();
    sign(0, makeHash(1), { purpose: 'discretionary_proof', channel: 'bundle' });
    sign(0, makeHash(2), { replaces: makeHash(1) });
    sign(0, makeHash(3), { replaces: makeHash(2) });
    await sent.flush();
    expect(saved.slice(1)).toEqual([
      { sender: account, nonce: 0, hash: makeHash(2), type: 'discretionary_proof', route: 'ordinary' },
      { sender: account, nonce: 0, hash: makeHash(3), type: 'discretionary_proof', route: 'ordinary' },
    ]);
  });

  it('ignores the accounts that are not of the relayer or of the prover', async () => {
    attach();
    sent.onSigned({ sender: stranger, nonce: 0, hash: makeHash(1), channel: 'public', purpose: 'mandatory_proof' });
    await sent.flush();
    expect(saved).toEqual([]);
  });

  it('takes what the relayer signs from its journal, with how it is sent', async () => {
    attach();
    const journal = observeJournal();
    const target = { type: 'private' } as L1Attempt['route'];
    await journal.saveAttempts([
      makeAttempt(makeHash(1)),
      makeAttempt(makeHash(2), { route: target }),
      makeAttempt(makeHash(3), { route: target, bundleIds: ['0x1'] } as Partial<L1Attempt>),
    ]);
    await sent.flush();
    expect(saved.map(({ type, route }) => [type, route])).toEqual([
      ['execution', 'ordinary'],
      ['execution', 'private'],
      ['execution', 'bundle'],
    ]);
  });

  it('takes what the journal has from before, also of an account that the relayer no longer uses', async () => {
    attach();
    await observeJournal([makeAttempt(makeHash(1), { sender: formerAccount })]).loadAttempts();
    await sent.flush();
    expect(saved).toMatchObject([{ sender: formerAccount, nonce: 7, hash: makeHash(1) }]);
  });

  it('does not say what the journal has for another vault, since what that one pays is not counted', async () => {
    attach();
    const deployment = { vault: stranger, rollupVersion: 6, ledger: '0x01' };
    await observeJournal([makeAttempt(makeHash(1), { deployment })]).loadAttempts();
    await sent.flush();
    expect(saved).toEqual([{ sender: account, nonce: 7, hash: makeHash(1), type: undefined, route: 'ordinary' }]);
  });

  it('does not make the relayer wait for a ledger that does not answer', async () => {
    onSave = () => new Promise<void>(() => {});
    attach();
    await observeJournal().saveAttempts([makeAttempt(makeHash(1))]);
    await observeJournal().saveAttempts([makeAttempt(makeHash(2))]);
    expect(saved).toEqual([]);
  });

  it('says if it could not save something, and saves it later in the same order', async () => {
    onSave = () => Promise.reject(new Error('The disk is full'));
    attach();
    sign(0, makeHash(1));
    sign(1, makeHash(2));
    await expect(sent.flush()).rejects.toThrow();
    onSave = () => Promise.resolve();
    await sent.flush();
    expect(saved.map(({ hash }) => hash)).toEqual([makeHash(1), makeHash(2)]);
  });
});
