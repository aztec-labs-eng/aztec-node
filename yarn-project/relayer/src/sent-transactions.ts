import type { IL1AttemptStore, L1Attempt } from '@aztec-labs/ethereum/l1-attempts';
import type { IL1TxObserver, L1SignedTransaction, L1TxChannel } from '@aztec-labs/ethereum/l1-tx-utils';
import { compactArray } from '@aztec-labs/foundation/collection';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { Logger } from '@aztec-labs/foundation/log';
import { withTimeout } from '@aztec-labs/foundation/timer';
import type { Hex } from 'viem';

import {
  type AccountNonce,
  type AccountingLedger,
  FEE_TYPES,
  type FeeRoute,
  type SentTransaction,
} from './accounting-ledger.js';
import { describeError } from './errors.js';
import { getVaultAction } from './work-keys.js';

/** Most transactions to keep until there is a ledger. An account sends one or two in each L1 block at most. */
const MAX_WAITING = 10_000;
/** How long to wait for the last transactions before the node stops without them. */
const STOP_TIMEOUT_MS = 5_000;

/** The route in the accounting of what goes through each channel. */
const ROUTES: Record<L1TxChannel, FeeRoute> = { public: 'ordinary', private: 'private', bundle: 'bundle' };

/** A transaction whose labels are known, or that has those of the one that it replaces. */
type Signed = SentTransaction | (AccountNonce & { hash: Hex; replaces: Hex });

/**
 * Tells the accounting what the L1 transactions of the node are for. The roles of the node start before the ledger is
 * open, and go on after the relayer stops, so it keeps what they sign until there is a ledger, and closes it at the end.
 *
 * It never fails, nor makes a transaction wait until it is saved. The accounting finds those that are missing by their
 * nonces.
 */
export class SentTransactions implements IL1TxObserver {
  private readonly accounts: Set<string>;
  private ledger: AccountingLedger | undefined;
  private waiting: Signed[] = [];
  /** Says, once it tries to save everything until now, whether it could. Never rejects. */
  private saving: Promise<boolean> = Promise.resolve(true);

  /** @param accounts - The ones of the relayer and of the prover. It ignores what other roles send from others. */
  constructor(
    accounts: EthAddress[],
    private readonly log: Logger,
  ) {
    this.accounts = new Set(accounts.map(String));
  }

  /** Saves in a ledger what it has, and what is signed from then on. Closes the ledger when it stops. */
  public attach(ledger: AccountingLedger): void {
    this.ledger = ledger;
    this.save([]);
  }

  /** Returns the ledger where it saves the transactions, until it stops. */
  public getLedger(): AccountingLedger | undefined {
    return this.ledger;
  }

  /**
   * Waits until everything that was signed until now is saved.
   * @throws If it cannot be saved. It then tries again later.
   */
  public async flush(): Promise<void> {
    this.save([]);
    if (!(await this.saving)) {
      throw new Error('Could not save what the L1 transactions of the node are for');
    }
  }

  /** Saves what it still has and closes the ledger. Has to be called once no role of the node signs any more. */
  public async stop(): Promise<void> {
    const { ledger, log } = this;
    if (!ledger) {
      return;
    }
    this.save([]);
    const saving = this.saving;
    this.ledger = undefined;
    try {
      await withTimeout(saving, STOP_TIMEOUT_MS, 'It takes too long to save the last L1 transactions', { unref: true });
      await ledger.close();
    } catch (err) {
      log.warn(`Could not close the accounting of the relayer: ${describeError(err)}`);
    }
  }

  /** Remembers a transaction of any role other than the relayer. */
  public onSigned(tx: L1SignedTransaction): void {
    const { sender, nonce, hash } = tx;
    if (!this.accounts.has(sender.toString())) {
      return;
    }
    const key = { sender, nonce, hash };
    if ('replaces' in tx) {
      this.save([{ ...key, replaces: tx.replaces }]);
    } else {
      const type = FEE_TYPES.find(type => type === tx.purpose);
      this.save([{ ...key, type, route: ROUTES[tx.channel] }]);
    }
  }

  /**
   * Makes the journal of the relayer tell it of what the relayer signs. It gets what the journal has from before too, so
   * nothing is missing if the node ended before it could save something.
   * @param vault - The one that the relayer works with. The journal can have transactions for others, which get no type.
   */
  public observe(store: IL1AttemptStore, vault: EthAddress): IL1AttemptStore {
    return {
      saveAttempts: async attempts => {
        await store.saveAttempts(attempts);
        this.save(attempts.map(attempt => toSentTransaction(attempt, vault)));
      },
      loadAttempts: async () => {
        const attempts = await store.loadAttempts();
        this.save(attempts.map(attempt => toSentTransaction(attempt, vault)));
        return attempts;
      },
      deleteAttempts: hashes => store.deleteAttempts(hashes),
      close: () => store.close(),
    };
  }

  /** Saves transactions in the background, after those that wait already. */
  private save(transactions: Signed[]): void {
    this.waiting.push(...transactions);
    this.waiting.splice(0, this.waiting.length - MAX_WAITING);
    const { ledger } = this;
    if (ledger) {
      this.saving = this.saving.then(() => this.saveWaiting(ledger));
    }
  }

  private async saveWaiting(ledger: AccountingLedger): Promise<boolean> {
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
        return false;
      }
    }
    return true;
  }
}

/** Returns a replacement with what the other transaction is for, or undefined if nobody knows that. */
async function resolveReplacement(
  { replaces, ...replacement }: Extract<Signed, { replaces: Hex }>,
  ledger: AccountingLedger,
): Promise<SentTransaction | undefined> {
  const replaced = (await ledger.getSent(replacement)).find(({ hash }) => hash === replaces);
  // Only L1TxUtils makes these, and it sends them to everyone. A private one always says what it is for.
  return replaced && { ...replacement, type: replaced.type, route: 'ordinary' };
}

function toSentTransaction(
  { sender, nonce, hash, route, bundleIds, work, deployment }: L1Attempt,
  vault: EthAddress,
): SentTransaction {
  const [action = 'execution'] = compactArray(work.map(({ key }) => getVaultAction(key)));
  const type = deployment.vault.equals(vault) ? action : undefined;
  const privateRoute = bundleIds?.length ? 'bundle' : 'private';
  return { sender, nonce, hash, type, route: route.type === 'private' ? privateRoute : 'ordinary' };
}
