import { RollupAbi } from '@aztec-foundation/l1-artifacts/RollupAbi';

import { maxBigint } from '@aztec-labs/foundation/bigint';
import { unique } from '@aztec-labs/foundation/collection';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { jsonStringify } from '@aztec-labs/foundation/json-rpc';
import { type Logger, createLogger } from '@aztec-labs/foundation/log';
import { SerialQueue } from '@aztec-labs/foundation/queue';
import {
  type Hex,
  type TransactionSerializedEIP1559,
  getAbiItem,
  keccak256,
  parseTransaction,
  recoverTransactionAddress,
  toFunctionSelector,
} from 'viem';

import { toL1AttemptOutcome } from '../l1_attempts/attempt.js';
import { CanonicalL1View, type L1AttemptClient, type L1BlockRef } from '../l1_attempts/canonical_view.js';
import { type BundledTransaction, type BundledTransactionState, type L1Bundle, isSettledBundle } from './bundle.js';
import type { IL1BundleStore } from './store.js';

const PROOF_SELECTOR = toFunctionSelector(getAbiItem({ abi: RollupAbi, name: 'submitEpochRootProof' }));

/** A signed transaction to put in a bundle. */
export type SignedBundleTransaction = {
  serializedTransaction: Hex;
  /**
   * Returns whether whoever signed the transaction has recorded it for this bundle, in a journal that survives a restart
   * and keeps its nonce from being used for anything else until the target block passes.
   */
  isRecorded: (expected: { hash: Hex; bundleId: string; targetBlockNumber: bigint }) => boolean | Promise<boolean>;
};

/** A bundle to record. Its transactions are already signed and recorded by their accounts. */
export type NewL1Bundle = Pick<L1Bundle, 'id' | 'provider' | 'targetBlockNumber'> & {
  proof: SignedBundleTransaction;
  /** What the endpoint can leave out if it fails after the proof. Can be empty. */
  exits: SignedBundleTransaction[];
};

/** Why the journal did not accept a bundle, which then cannot be sent. */
export type L1BundleRejection =
  | 'invalid-transaction'
  | 'proof-misplaced'
  | 'shared-account'
  | 'not-reconciled'
  | 'target-passed'
  | 'duplicate-id'
  | 'account-in-bundle'
  | 'nonce-used'
  | 'not-recorded';

/** Thrown when the journal does not accept a bundle. Nothing of it was sent. */
export class L1BundleRejectedError extends Error {
  constructor(
    public readonly reason: L1BundleRejection,
    message: string,
  ) {
    super(`Cannot send L1 bundle: ${message}`);
    this.name = 'L1BundleRejectedError';
  }
}

/**
 * A bundle that is on disk with all its transactions, and the only thing that a transport accepts. It has the signed
 * bytes, which are never stored, so a bundle cannot be sent after a restart.
 */
export class RecordedL1Bundle {
  #signedTransactions: Hex[] | undefined;

  constructor(
    public readonly bundle: L1Bundle,
    signedTransactions: Hex[],
  ) {
    this.#signedTransactions = signedTransactions;
  }

  /** Whether something took the signed transactions, so an endpoint may have them. */
  public get wasOffered(): boolean {
    return this.#signedTransactions === undefined;
  }

  /** Returns the signed transactions in order, only once, since a bundle is offered to one endpoint one time. */
  public takeSignedTransactions(): Hex[] {
    const signedTransactions = this.#signedTransactions;
    if (!signedTransactions) {
      throw new Error(`L1 bundle ${this.bundle.id} was already offered`);
    }
    this.#signedTransactions = undefined;
    return signedTransactions;
  }
}

/**
 * Durable record of the bundles that may have been sent, and of what became of each of their transactions.
 *
 * The accounts of a bundle belong to different components, each with its own journal, and nothing can write to all of them
 * at once. So this one has the whole bundle in one write, made after the others and before anything is sent:
 * - If a bundle is here, the journals of all its accounts have its transactions, and it may have been sent.
 * - If a journal has a transaction for a bundle that is not here, that bundle was never sent.
 *
 * A bundle that misses its target is not harmless, since whoever got it can still mine any of its transactions, alone or in
 * another order. The journal follows each one until its nonce is used in a finalized block. As in `L1AttemptJournal`,
 * only the canonical chain says what happened. This journal does not reserve nonces: that is up to those of the accounts.
 *
 * Its owner calls {@link reconcile} at startup and on each new L1 block. Until then it does not accept bundles.
 */
export class L1BundleJournal {
  private readonly bundles = new Map<string, L1Bundle>();
  private lastBlock: L1BlockRef | undefined;
  /** Whether the last block given to reconcile was before one seen earlier. */
  private behind = false;
  /** Keeps reconciliations and writes from interleaving, since each decides based on what the previous one left. */
  private readonly queue = new SerialQueue();

  private constructor(
    private readonly client: L1AttemptClient,
    private readonly store: IL1BundleStore,
    private readonly l1ChainId: number,
    private readonly log: Logger,
  ) {
    this.queue.start();
  }

  /** Loads the journal. Throws if the store cannot be read in full. */
  public static async open(deps: {
    client: L1AttemptClient;
    store: IL1BundleStore;
    l1ChainId: number;
    log?: Logger;
  }): Promise<L1BundleJournal> {
    const { client, store, l1ChainId, log = createLogger('ethereum:l1-bundle-journal') } = deps;
    const journal = new L1BundleJournal(client, store, l1ChainId, log);
    const stored = await store.loadBundles();
    for (const bundle of stored.filter(bundle => bundle.l1ChainId === l1ChainId)) {
      journal.bundles.set(bundle.id, bundle);
    }
    log.info(`Loaded L1 bundle journal`, { l1ChainId, bundles: journal.bundles.size });
    return journal;
  }

  /** Waits for the operations in progress and rejects new ones. Does not close the store. */
  public async stop(): Promise<void> {
    await this.queue.end();
  }

  /** Returns the recorded bundles, including the settled ones that were not forgotten. */
  public getBundles(): L1Bundle[] {
    return [...this.bundles.values()];
  }

  /** Returns the bundles that have a transaction. There are several if it was offered again after a miss. */
  public getBundlesWith(hash: Hex): L1Bundle[] {
    return this.getBundles().filter(({ transactions }) => transactions.some(tx => tx.hash === hash));
  }

  /**
   * Records a bundle, and resolves once it is safe to send it.
   * @throws L1BundleRejectedError if it must not be sent.
   */
  public record(bundle: NewL1Bundle): Promise<RecordedL1Bundle> {
    return this.queue.put(async () => {
      const { id, provider, targetBlockNumber, proof, exits } = bundle;
      const signed = [proof, ...exits];
      const transactions = await Promise.all(
        signed.map(({ serializedTransaction }, i) => this.decode(serializedTransaction, i === 0 ? 'proof' : 'exit')),
      );
      this.checkNewBundle(bundle, transactions);

      const recorded = await Promise.all(
        signed.map(({ isRecorded }, i) => isRecorded({ hash: transactions[i].hash, bundleId: id, targetBlockNumber })),
      );
      const missing = transactions.find((_, i) => recorded[i] !== true);
      if (missing) {
        throw new L1BundleRejectedError(
          'not-recorded',
          `the journal of ${missing.sender} does not have ${missing.hash}`,
        );
      }

      const newBundle = { id, l1ChainId: this.l1ChainId, provider, targetBlockNumber, transactions };
      await this.commit([newBundle]);
      this.log.verbose(`Recorded L1 bundle ${id}`, toLogContext(newBundle));
      return new RecordedL1Bundle(
        newBundle,
        signed.map(({ serializedTransaction }) => serializedTransaction),
      );
    });
  }

  /** Deletes settled bundles, once their owner no longer needs them. */
  public forget(ids: string[]): Promise<void> {
    return this.queue.put(async () => {
      const known = ids.filter(id => this.bundles.has(id));
      const open = known.find(id => !isSettledBundle(this.bundles.get(id)!));
      if (open) {
        throw new Error(`Cannot forget L1 bundle ${open} since a transaction of it could still be mined`);
      }
      await this.store.deleteBundles(known);
      known.forEach(id => this.bundles.delete(id));
    });
  }

  /**
   * Updates every bundle to the given block, which has to be the head of the canonical chain, and returns those that
   * changed. If it throws, because L1 could not be read or had a reorg meanwhile, nothing changes. A block before one that
   * was already seen is not applied, since it may only be a lagging RPC, and the journal accepts no bundles meanwhile.
   */
  public reconcile(block: L1BlockRef): Promise<{ applied: boolean; changed: L1Bundle[] }> {
    return this.queue.put(async () => {
      if (block.number < this.getLastSeenBlockNumber()) {
        this.behind = true;
        return { applied: false, changed: [] };
      }

      const view = new CanonicalL1View(this.client, block, this.log);
      const finalizedBlockNumber = await view.getFinalizedBlockNumber();
      const updated = await Promise.all(
        this.getBundles().map(async bundle => ({
          ...bundle,
          transactions: await Promise.all(
            bundle.transactions.map(async tx => ({
              ...tx,
              state: await this.resolveState(tx, view, finalizedBlockNumber),
            })),
          ),
        })),
      );
      await view.assertCanonical();

      const changed = updated.filter(bundle => jsonStringify(bundle) !== jsonStringify(this.bundles.get(bundle.id)!));
      await this.commit(changed);
      this.lastBlock = block;
      this.behind = false;
      changed.forEach(bundle => this.log.info(`L1 bundle ${bundle.id} changed`, toLogContext(bundle)));
      return { applied: true, changed };
    });
  }

  private async resolveState(
    { hash, sender, nonce, state }: BundledTransaction,
    view: CanonicalL1View,
    finalizedBlockNumber = -1n,
  ): Promise<BundledTransactionState> {
    if (state.type === 'mined' && state.irreversible) {
      return state;
    }
    const isUsedForGood = state.type === 'replaced' && state.irreversible;
    if (!isUsedForGood && (await view.getTransactionCount(sender)) <= nonce) {
      return { type: 'pending' };
    }
    const receipt = await view.getReceipt(hash);
    if (receipt) {
      const irreversible = receipt.blockNumber <= finalizedBlockNumber;
      return { type: 'mined', irreversible, ...toL1AttemptOutcome(receipt) };
    }
    if (isUsedForGood) {
      return state;
    }
    // An RPC can lack a receipt for a while, so a transaction that was mined still is while the chain has its block.
    if (state.type !== 'pending' && (await view.getBlockHash(state.blockNumber)) === state.blockHash) {
      return { ...state, irreversible: state.blockNumber <= finalizedBlockNumber };
    }
    const { number: blockNumber, hash: blockHash } = view.block;
    return { type: 'replaced', irreversible: blockNumber <= finalizedBlockNumber, blockNumber, blockHash };
  }

  /** Reads a transaction from its signed bytes, so that the journal does not depend on what the caller says about it. */
  private async decode(serializedTransaction: Hex, role: BundledTransaction['role']): Promise<BundledTransaction> {
    const transaction = await tryDecode(serializedTransaction);
    if (!transaction || transaction.chainId !== this.l1ChainId) {
      // Without the cause, since the errors of viem have the signed bytes.
      throw new L1BundleRejectedError(
        'invalid-transaction',
        `its ${role} is not a signed EIP-1559 transaction for chain ${this.l1ChainId}`,
      );
    }
    const { sender, data, nonce = 0, gas = 0n, value = 0n } = transaction;
    const { maxFeePerGas = 0n, maxPriorityFeePerGas = 0n } = transaction;
    const isProof = data?.toLowerCase().startsWith(PROOF_SELECTOR) ?? false;
    if (isProof !== (role === 'proof')) {
      throw new L1BundleRejectedError(
        'proof-misplaced',
        isProof
          ? 'an epoch proof is among the transactions that can be left out'
          : 'the transaction that cannot be left out is not an epoch proof',
      );
    }
    return {
      role,
      hash: keccak256(serializedTransaction),
      sender,
      nonce,
      gasLimit: gas,
      maxFeePerGas,
      maxPriorityFeePerGas,
      maxSpend: gas * maxFeePerGas + value,
      state: { type: 'pending' },
    };
  }

  private checkNewBundle({ id, targetBlockNumber }: NewL1Bundle, transactions: BundledTransaction[]): void {
    const senders = transactions.map(({ sender }) => sender.toString());
    if (unique(senders).length !== senders.length) {
      // Leaving out one of them would leave a gap before the nonce of the next.
      throw new L1BundleRejectedError('shared-account', 'two of its transactions are from the same account');
    }
    if (!this.lastBlock || this.behind) {
      throw new L1BundleRejectedError('not-reconciled', 'the journal is not up to date with L1');
    }
    const head = this.lastBlock.number;
    if (targetBlockNumber <= head) {
      throw new L1BundleRejectedError('target-passed', `its target block ${targetBlockNumber} has passed`);
    }
    if (this.bundles.has(id)) {
      throw new L1BundleRejectedError('duplicate-id', `there is already one with ID ${id}`);
    }
    for (const earlier of this.getBundles()) {
      const sameAccount = earlier.transactions.find(({ sender }) => senders.includes(sender.toString()));
      if (sameAccount && earlier.targetBlockNumber > head) {
        throw new L1BundleRejectedError(
          'account-in-bundle',
          `${sameAccount.sender} is in bundle ${earlier.id}, whose target block has not passed`,
        );
      }
      const used = earlier.transactions.find(
        ({ sender, nonce, state }) =>
          state.type !== 'pending' && transactions.some(tx => tx.sender.equals(sender) && tx.nonce <= nonce),
      );
      if (used) {
        throw new L1BundleRejectedError('nonce-used', `nonce ${used.nonce} of ${used.sender} was used`);
      }
    }
  }

  private getLastSeenBlockNumber(): bigint {
    const seenIn = this.getBundles().flatMap(({ transactions }) =>
      transactions.flatMap(({ state }) => (state.type === 'pending' ? [] : [state.blockNumber])),
    );
    return maxBigint(this.lastBlock?.number ?? 0n, ...seenIn);
  }

  /** Writes the bundles, and only then uses them. */
  private async commit(bundles: L1Bundle[]): Promise<void> {
    if (bundles.length === 0) {
      return;
    }
    await this.store.saveBundles(bundles);
    bundles.forEach(bundle => this.bundles.set(bundle.id, bundle));
  }
}

async function tryDecode(serializedTransaction: Hex) {
  try {
    const transaction = parseTransaction(serializedTransaction as TransactionSerializedEIP1559);
    const sender = await recoverTransactionAddress({
      serializedTransaction: serializedTransaction as TransactionSerializedEIP1559,
    });
    return transaction.type === 'eip1559' ? { ...transaction, sender: EthAddress.fromString(sender) } : undefined;
  } catch {
    return undefined;
  }
}

function toLogContext({ id, provider, targetBlockNumber, transactions }: L1Bundle) {
  return {
    bundleId: id,
    provider,
    targetBlockNumber,
    transactions: transactions.map(({ role, hash, sender, nonce, state }) => ({ role, hash, sender, nonce, ...state })),
  };
}
