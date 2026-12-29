import type { IL1AttemptStore, L1Attempt } from '@aztec-labs/ethereum/l1-attempts';
import type { IL1TxObserver, L1SignedTransaction } from '@aztec-labs/ethereum/l1-tx-utils';
import { compactArray } from '@aztec-labs/foundation/collection';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { Logger } from '@aztec-labs/foundation/log';
import type { Hex } from 'viem';

import { type AccountNonce, type AccountingLedger, FEE_TYPES, type SentTransaction } from './accounting-ledger.js';
import { describeError } from './errors.js';
import { getVaultAction } from './work-keys.js';

/** Most transactions to keep until there is a ledger. An account sends one or two in each L1 block at most. */
const MAX_WAITING = 10_000;

/** A transaction whose labels are known, or that has those of the one that it replaces. */
type Signed = SentTransaction | (AccountNonce & { hash: Hex; replaces: Hex });

/**
 * Tells the accounting what the L1 transactions of the node are for, before they are sent. The roles of the node start
 * before the ledger is open, and can go on after it closes, so it keeps what they sign in the meantime.
 *
 * It never fails, nor delays the transactions for long. The accounting finds those that it does not have by their nonces.
 */
export class SentTransactions implements IL1TxObserver {
  private readonly accounts: Set<string>;
  private ledger: Pick<AccountingLedger, 'saveSent' | 'getSent'> | undefined;
  private waiting: Signed[] = [];
  /** Ends once everything until now is saved. Never rejects. */
  private saving: Promise<void> = Promise.resolve();

  /** @param accounts - The ones of the relayer and of the prover. It ignores the transactions of others. */
  constructor(
    accounts: EthAddress[],
    private readonly log: Logger,
  ) {
    this.accounts = new Set(accounts.map(String));
  }

  /** Saves in a ledger what it has, and what is signed from then on. */
  public attach(ledger: Pick<AccountingLedger, 'saveSent' | 'getSent'>): Promise<void> {
    this.ledger = ledger;
    return this.flush();
  }

  /** Tries again to save what it could not. */
  public flush(): Promise<void> {
    return this.save([]);
  }

  /** Stops using the ledger, once it is done with it. */
  public async detach(): Promise<void> {
    this.ledger = undefined;
    await this.saving;
  }

  /** Remembers a transaction of any role other than the relayer. */
  public async onSigned(tx: L1SignedTransaction): Promise<void> {
    const { sender, nonce, hash } = tx;
    const key = { sender, nonce, hash };
    if ('replaces' in tx) {
      await this.save([{ ...key, replaces: tx.replaces }]);
    } else {
      const type = FEE_TYPES.find(type => type === tx.purpose);
      await this.save([{ ...key, type, route: tx.isPrivate ? 'bundle' : 'ordinary' }]);
    }
  }

  /** Makes the journal of the relayer tell it of what the relayer signs, which is there before it is sent. */
  public observe(store: IL1AttemptStore): IL1AttemptStore {
    return {
      saveAttempts: async attempts => {
        await store.saveAttempts(attempts);
        await this.save(attempts.map(toSentTransaction));
      },
      loadAttempts: async () => {
        const attempts = await store.loadAttempts();
        await this.save(attempts.map(toSentTransaction));
        return attempts;
      },
      deleteAttempts: hashes => store.deleteAttempts(hashes),
      close: () => store.close(),
    };
  }

  private save(transactions: Signed[]): Promise<void> {
    this.waiting.push(...transactions.filter(({ sender }) => this.accounts.has(sender.toString())));
    this.waiting.splice(0, this.waiting.length - MAX_WAITING);
    this.saving = this.saving.then(() => this.saveWaiting());
    return this.saving;
  }

  private async saveWaiting(): Promise<void> {
    const { ledger } = this;
    if (!ledger) {
      return;
    }
    const waiting = this.waiting.splice(0);
    for (const [i, signed] of waiting.entries()) {
      try {
        const transaction = 'replaces' in signed ? await resolveReplacement(signed, ledger) : signed;
        if (transaction) {
          await ledger.saveSent(transaction);
        }
      } catch (err) {
        this.waiting.unshift(...waiting.slice(i));
        this.log.warn(`Could not save what an L1 transaction is for, will try again: ${describeError(err)}`, {
          hash: signed.hash,
        });
        return;
      }
    }
  }
}

/** Returns a replacement with what the other transaction is for, or undefined if nobody knows that. */
async function resolveReplacement(
  { replaces, ...replacement }: Extract<Signed, { replaces: Hex }>,
  ledger: Pick<AccountingLedger, 'getSent'>,
): Promise<SentTransaction | undefined> {
  const replaced = (await ledger.getSent(replacement)).find(({ hash }) => hash === replaces);
  // Only the first transaction with a nonce can be private, and L1TxUtils sends the others to everyone.
  return replaced && { ...replacement, type: replaced.type, route: 'ordinary' };
}

function toSentTransaction({ sender, nonce, hash, route, bundleIds, work }: L1Attempt): SentTransaction {
  const [type = 'execution'] = compactArray(work.map(({ key }) => getVaultAction(key)));
  const privateRoute = bundleIds?.length ? 'bundle' : 'private';
  return { sender, nonce, hash, type, route: route.type === 'private' ? privateRoute : 'ordinary' };
}
