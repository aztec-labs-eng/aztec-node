import { maxBigint } from '@aztec-labs/foundation/bigint';
import { chunk, compactArray, pick, unique, uniqueBy } from '@aztec-labs/foundation/collection';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { jsonStringify } from '@aztec-labs/foundation/json-rpc';
import { type Logger, createLogger } from '@aztec-labs/foundation/log';
import { SerialQueue } from '@aztec-labs/foundation/queue';
import {
  type Hex,
  type TransactionSerializedEIP1559,
  keccak256,
  parseTransaction,
  recoverTransactionAddress,
} from 'viem';

import {
  computeSignedTransactionHash,
  getWrappedBlobHashes,
  parseSignedTransaction,
  recoverSignedTransactionAddress,
} from '../blob_tx.js';
import {
  CHECK_GUARDED_PLAN_SELECTOR,
  SUBMIT_GUARDED_PLAN_SELECTOR,
  SUBMIT_PROOF_SELECTORS,
} from '../contracts/guarded_proof.js';
import { type L1AttemptOutcome, toL1AttemptOutcome } from '../l1_attempts/attempt.js';
import { CanonicalL1View, type L1AttemptClient, type L1BlockRef } from '../l1_attempts/canonical_view.js';
import {
  type BundledProposal,
  type BundledTransaction,
  type BundledTransactionState,
  type L1Bundle,
  isGuardedBundle,
  isSettledBundle,
} from './bundle.js';
import { RecordedOffer } from './offer.js';
import type { IL1BundleStore } from './store.js';

/** Most exits that a bundle can have. */
export const MAX_BUNDLE_EXITS = 8;

/** Receipts to ask L1 for at the same time, for the transactions at one nonce. */
const MAX_RECEIPTS_AT_ONCE = 20;

/** A signed transaction to put in a bundle. */
export type SignedBundleTransaction = {
  serializedTransaction: Hex;
  /**
   * Returns whether whoever signed the transaction has recorded it for this bundle, in a journal that survives a restart
   * and keeps its nonce from being used for anything else until the target block passes.
   */
  isRecorded: (expected: { hash: Hex; bundleId: string; targetBlockNumber: bigint }) => boolean | Promise<boolean>;
  /** Until when it can be offered, in milliseconds. Unset if nothing that it was made with gets old. */
  validUntilMs?: number;
};

/** A bundle to record. Its transactions are already signed and recorded by their accounts. */
export type NewL1Bundle = Pick<L1Bundle, 'id' | 'endpointIds' | 'targetBlockNumber' | 'parent'> & {
  /** Signed bytes of the blob transaction that goes first, with its blobs, exactly as its sender made it public. */
  proposal?: Hex;
  proof: SignedBundleTransaction;
  /** What an endpoint can leave out if it fails after the proof. Can be empty. */
  exits: SignedBundleTransaction[];
  /** Goes last, if the proof depends on the exits. From the account of the proof, with the nonce after it. */
  check?: SignedBundleTransaction;
};

/** Why the journal did not accept a bundle, which then cannot be sent. */
export type L1BundleRejection =
  | 'invalid-transaction'
  | 'invalid-proposal'
  | 'no-endpoints'
  | 'too-many-exits'
  | 'proof-misplaced'
  | 'check-misplaced'
  | 'second-check'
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
 * A proof that depends on its exits is only recorded with the check that goes after them, and a check only with its proof.
 *
 * Its owner calls {@link reconcile} at startup and on each new L1 block. Until then it does not accept bundles.
 */
export class L1BundleJournal {
  private readonly bundles = new Map<string, L1Bundle>();
  private lastBlock: L1BlockRef | undefined;
  /** Whether the last block given to reconcile was before one seen earlier. */
  private behind = false;
  /** Says which of the older receipts are next, for a nonce that was used by none of the known transactions. */
  private receiptTurn = 0;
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
  public record(bundle: NewL1Bundle): Promise<RecordedOffer> {
    return this.queue.put(async () => {
      const { id, endpointIds, targetBlockNumber, parent, proof, exits, check } = bundle;
      const signed = compactArray([proof, ...exits, check]);
      const proposal = bundle.proposal && (await this.decodeProposal(bundle.proposal));
      const transactions = await Promise.all(
        signed.map(tx =>
          this.decode(tx.serializedTransaction, tx === proof ? 'proof' : tx === check ? 'check' : 'exit'),
        ),
      );
      checkGuard(bundle, transactions);
      this.checkNewBundle(bundle, transactions, proposal);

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

      const l1ChainId = this.l1ChainId;
      const newBundle = { id, l1ChainId, endpointIds, targetBlockNumber, parent, proposal, transactions };
      await this.commit([newBundle]);
      this.log.verbose(`Recorded L1 bundle ${id}`, toLogContext(newBundle));
      return new RecordedOffer(
        {
          type: 'proof',
          id,
          endpointIds,
          targetBlockNumber,
          transactions: [
            ...(proposal ? [{ role: 'proposal' as const, ...pick(proposal, 'hash', 'sender') }] : []),
            ...transactions.map(tx => pick(tx, 'role', 'hash', 'sender')),
          ],
        },
        compactArray([bundle.proposal, ...signed.map(({ serializedTransaction }) => serializedTransaction)]),
      );
    });
  }

  /**
   * Deletes a bundle that nobody got, and makes sure that nobody can get it later. If it throws, the bundle still counts
   * as one that may have been sent.
   * @throws If something took its signed transactions, since then an endpoint may have them.
   */
  public discard(recorded: RecordedOffer): Promise<void> {
    return this.queue.put(async () => {
      // Throws if they were taken before.
      recorded.takeSignedTransactions();
      const { id } = recorded.offer;
      await this.store.deleteBundles([id]);
      this.bundles.delete(id);
      this.log.verbose(`Discarded L1 bundle ${id}, which was not sent`, { bundleId: id });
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
      const states = await this.resolveStates(view, finalizedBlockNumber);
      const updated = this.getBundles().map(bundle => ({
        ...bundle,
        transactions: bundle.transactions.map(tx => ({ ...tx, state: states.get(tx.hash)! })),
      }));
      await view.assertCanonical();

      const changed = updated.filter(bundle => jsonStringify(bundle) !== jsonStringify(this.bundles.get(bundle.id)!));
      await this.commit(changed);
      this.lastBlock = block;
      this.behind = false;
      changed.forEach(bundle => this.log.info(`L1 bundle ${bundle.id} changed`, toLogContext(bundle)));
      return { applied: true, changed };
    });
  }

  /**
   * Returns the state of every transaction, by its hash, as of the block of the view. A proof that keeps missing its
   * block leaves many with the same nonce, so what it reads depends on the nonces, and not on how many there are.
   */
  private async resolveStates(
    view: CanonicalL1View,
    finalizedBlockNumber = -1n,
  ): Promise<Map<Hex, BundledTransactionState>> {
    this.receiptTurn++;
    const groups = groupByNonce(this.getBundles());
    const states = await Promise.all(groups.map(group => this.resolveNonce(group, view, finalizedBlockNumber)));
    return new Map(states.flat());
  }

  /** Returns the states of the transactions of an account with one nonce, of which L1 can have one at most. */
  private async resolveNonce(
    group: BundledTransactionInBundle[],
    view: CanonicalL1View,
    finalizedBlockNumber: bigint,
  ): Promise<[Hex, BundledTransactionState][]> {
    const { sender, nonce } = group[0].tx;
    const isUsedForGood = group.some(({ tx: { state } }) => state.type !== 'pending' && state.irreversible);
    if (!isUsedForGood && (await view.getTransactionCount(sender)) <= nonce) {
      return group.map(({ tx }) => [tx.hash, { type: 'pending' }]);
    }
    const winner = await this.findWinner(group, view);
    if (winner) {
      const { hash, outcome } = winner;
      const { blockNumber, blockHash } = outcome;
      const irreversible = blockNumber <= finalizedBlockNumber || winner.irreversible;
      return group.map(({ tx }) => [
        tx.hash,
        tx.hash === hash
          ? { type: 'mined', irreversible, ...outcome }
          : { type: 'replaced', irreversible, blockNumber, blockHash },
      ]);
    }
    return await Promise.all(
      group.map(async ({ tx: { hash, state } }): Promise<[Hex, BundledTransactionState]> => {
        if (state.type === 'replaced') {
          if (state.irreversible) {
            return [hash, state];
          }
          if ((await view.getBlockHash(state.blockNumber)) === state.blockHash) {
            return [hash, { ...state, irreversible: state.blockNumber <= finalizedBlockNumber }];
          }
        }
        const { number: blockNumber, hash: blockHash } = view.block;
        return [hash, { type: 'replaced', irreversible: blockNumber <= finalizedBlockNumber, blockNumber, blockHash }];
      }),
    );
  }

  /** Finds which of the transactions with a nonce that was used is in the chain, if it is one of them. */
  private async findWinner(
    group: BundledTransactionInBundle[],
    view: CanonicalL1View,
  ): Promise<{ hash: Hex; outcome: L1AttemptOutcome; irreversible: boolean } | undefined> {
    // An RPC can lack a receipt for a while, so a transaction that was mined still is while the chain has its block.
    for (const { tx } of group) {
      const { hash, state } = tx;
      if (
        state.type === 'mined' &&
        (state.irreversible || (await view.getBlockHash(state.blockNumber)) === state.blockHash)
      ) {
        const { blockNumber, blockHash, status, cost, irreversible } = state;
        return { hash, irreversible, outcome: { blockNumber, blockHash, status, cost } };
      }
    }
    // Most likely the last one was mined.
    const newestFirst = uniqueBy(
      [...group].sort((a, b) => Number(b.targetBlockNumber - a.targetBlockNumber)),
      ({ tx }) => tx.hash,
    );
    const [newest, ...older] = chunk(newestFirst, MAX_RECEIPTS_AT_ONCE);
    // Once L1 had none of them, a receipt can still show up later, but reading all of them for each block is too much.
    const wasSearched = group.every(({ tx }) => tx.state.type === 'replaced');
    const toRead = wasSearched ? compactArray([newest, older[this.receiptTurn % older.length]]) : [newest, ...older];
    for (const transactions of toRead) {
      const receipts = await Promise.all(transactions.map(({ tx }) => view.getReceipt(tx.hash)));
      const index = receipts.findIndex(receipt => receipt !== undefined);
      if (index !== -1) {
        const outcome = toL1AttemptOutcome(receipts[index]!);
        return { hash: transactions[index].tx.hash, irreversible: false, outcome };
      }
    }
    return undefined;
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
    const calls = (selector: Hex) => !!data?.toLowerCase().startsWith(selector);
    if (calls(CHECK_GUARDED_PLAN_SELECTOR) !== (role === 'check')) {
      throw new L1BundleRejectedError('check-misplaced', `its ${role} has the wrong call for that`);
    }
    const isProof = [...SUBMIT_PROOF_SELECTORS, SUBMIT_GUARDED_PLAN_SELECTOR].some(calls);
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

  /** Reads the proposal from its signed bytes. Its blobs have to come with it, or no block could have it. */
  private async decodeProposal(serializedTransaction: Hex): Promise<BundledProposal> {
    const proposal = await tryDecodeProposal(serializedTransaction, this.l1ChainId);
    if (!proposal) {
      // Without the cause, since the errors of viem have the signed bytes.
      throw new L1BundleRejectedError(
        'invalid-proposal',
        `its proposal is not a signed blob transaction with its blobs for chain ${this.l1ChainId}`,
      );
    }
    return proposal;
  }

  private checkNewBundle(
    { id, endpointIds, targetBlockNumber, exits }: NewL1Bundle,
    transactions: BundledTransaction[],
    proposal: BundledProposal | undefined,
  ): void {
    if (endpointIds.length === 0) {
      throw new L1BundleRejectedError('no-endpoints', 'it is for no endpoint');
    }
    if (exits.length > MAX_BUNDLE_EXITS) {
      throw new L1BundleRejectedError('too-many-exits', `it has more than ${MAX_BUNDLE_EXITS} exits`);
    }
    // The check is from the account of the proof, and goes with it or not at all.
    const senders = transactions.filter(({ role }) => role !== 'check').map(({ sender }) => sender.toString());
    const allSenders = compactArray([proposal?.sender.toString(), ...senders]);
    if (unique(allSenders).length !== allSenders.length) {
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
    const isChecked = isGuardedBundle({ transactions });
    for (const earlier of this.getBundles()) {
      if (isChecked && isGuardedBundle(earlier) && earlier.targetBlockNumber === targetBlockNumber) {
        throw new L1BundleRejectedError(
          'second-check',
          `bundle ${earlier.id} for the same block has a proof that depends on its exits too`,
        );
      }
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

/**
 * Checks that a proof that depends on its exits goes with them and with their check, and no other proof does.
 * @throws L1BundleRejectedError if not.
 */
function checkGuard({ proof, exits, check, proposal }: NewL1Bundle, transactions: BundledTransaction[]): void {
  const [first] = transactions;
  const last = transactions.at(-1)!;
  const [proofCall, checkCall] = compactArray([proof, check]).map(({ serializedTransaction }) =>
    parseTransaction(serializedTransaction as TransactionSerializedEIP1559),
  );
  const isGuarded = !!proofCall.data?.toLowerCase().startsWith(SUBMIT_GUARDED_PLAN_SELECTOR);
  if (isGuarded !== (check !== undefined)) {
    const problem = isGuarded
      ? 'its proof depends on the exits, and nothing checks them'
      : 'it has a check, and its proof does not depend on the exits';
    throw new L1BundleRejectedError('check-misplaced', problem);
  }
  if (!check) {
    return;
  }
  const isPair = last.sender.equals(first.sender) && last.nonce === first.nonce + 1 && checkCall.to === proofCall.to;
  if (!isPair || exits.length === 0 || proposal) {
    throw new L1BundleRejectedError(
      'check-misplaced',
      'its check has to go after some exits, to the contract of the proof, from the same account and with the next nonce',
    );
  }
}

/** A transaction of the node, and the block that its bundle was for. */
type BundledTransactionInBundle = { tx: BundledTransaction; targetBlockNumber: bigint };

function groupByNonce(bundles: L1Bundle[]): BundledTransactionInBundle[][] {
  const groups = new Map<string, BundledTransactionInBundle[]>();
  for (const { targetBlockNumber, transactions } of bundles) {
    for (const tx of transactions) {
      const key = `${tx.sender}-${tx.nonce}`;
      const group = groups.get(key) ?? [];
      group.push({ tx, targetBlockNumber });
      groups.set(key, group);
    }
  }
  return [...groups.values()];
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

async function tryDecodeProposal(serializedTransaction: Hex, l1ChainId: number): Promise<BundledProposal | undefined> {
  try {
    const { type, chainId, nonce = 0, blobVersionedHashes } = parseSignedTransaction(serializedTransaction);
    const wrapped = getWrappedBlobHashes(serializedTransaction);
    if (type !== 'eip4844' || chainId !== l1ChainId || !blobVersionedHashes?.length) {
      return undefined;
    }
    if (wrapped?.join() !== blobVersionedHashes.join()) {
      return undefined;
    }
    const sender = EthAddress.fromString(await recoverSignedTransactionAddress(serializedTransaction));
    return {
      hash: computeSignedTransactionHash(serializedTransaction),
      sender,
      nonce,
      blobVersionedHashes: [...blobVersionedHashes],
    };
  } catch {
    return undefined;
  }
}

function toLogContext({ id, endpointIds, targetBlockNumber, proposal, transactions }: L1Bundle) {
  return {
    bundleId: id,
    endpointIds,
    targetBlockNumber,
    proposal: proposal?.hash,
    transactions: transactions.map(({ role, hash, sender, nonce, state }) => ({ role, hash, sender, nonce, ...state })),
  };
}
