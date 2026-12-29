import { maxBigint, sumBigint } from '@aztec-labs/foundation/bigint';
import { chunk, compactArray, unique, uniqueBy } from '@aztec-labs/foundation/collection';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { jsonParseWithSchema, jsonStringify } from '@aztec-labs/foundation/json-rpc';
import { type Logger, createLogger } from '@aztec-labs/foundation/log';
import { SerialQueue } from '@aztec-labs/foundation/queue';
import { type Hex, isHash } from 'viem';

import {
  type L1Attempt,
  type L1AttemptDeployment,
  type L1AttemptOutcome,
  L1AttemptSchema,
  type L1AttemptState,
  type L1AttemptWork,
  isIrreversibleAttempt,
  toL1AttemptOutcome,
} from './attempt.js';
import { CanonicalL1View, type L1AttemptClient, type L1BlockRef } from './canonical_view.js';
import type { IL1AttemptStore } from './store.js';

/** Receipts to ask L1 for at the same time, for the attempts at one nonce. */
const MAX_RECEIPTS_AT_ONCE = 20;

/** An attempt to record. Everything has to be final, since the transaction is already signed. */
export type NewL1Attempt = Pick<
  L1Attempt,
  | 'hash'
  | 'deployment'
  | 'route'
  | 'target'
  | 'role'
  | 'payee'
  | 'sender'
  | 'nonce'
  | 'gasLimit'
  | 'maxFeePerGas'
  | 'maxPriorityFeePerGas'
> & {
  work: Omit<L1AttemptWork, 'retired'>[];
  /** Wei that the transaction sends. */
  value?: bigint;
  /** ID of the bundle that it will be offered in, if any. */
  bundleId?: string;
};

/**
 * Why no new attempt can be signed with an account:
 * - `not-reconciled`: the journal has not read the state of the account from L1 yet.
 * - `behind`: L1 went back to an earlier block, or the RPC lags, so what is known may not hold.
 * - `live-attempt`: an attempt has not reached its target.
 * - `unknown-winner`: a transaction that the journal does not know used the nonce of an attempt.
 * - `nonce-below-expected`: the account has fewer transactions than the journal knows of.
 */
export type L1SenderFenceReason =
  | 'not-reconciled'
  | 'behind'
  | 'live-attempt'
  | 'unknown-winner'
  | 'nonce-below-expected';

/** Whether an account can sign a new attempt, and with which nonce. */
export type L1SenderStatus = { type: 'available'; nonce: number } | { type: 'fenced'; reason: L1SenderFenceReason };

/** Why the journal did not accept an attempt, which then must not be sent. */
export type L1AttemptRejection =
  | 'invalid-hash'
  | 'sender-fenced'
  | 'wrong-nonce'
  | 'target-passed'
  | 'already-recorded'
  | 'work-held'
  | 'work-retired';

/** Thrown when the journal does not accept an attempt. The transaction must not be sent. */
export class L1AttemptRejectedError extends Error {
  constructor(
    public readonly reason: L1AttemptRejection,
    message: string,
  ) {
    super(message);
    this.name = 'L1AttemptRejectedError';
  }
}

/** Account and nonce that some work is tied to, because an attempt that includes it could still be mined. */
export type L1WorkHold = { sender: EthAddress; nonce: number; retired: boolean };

/** What a reconciliation did. */
export type L1ReconcileResult = {
  /** False if the block is before one that was already seen. The journal then keeps what it knew. */
  applied: boolean;
  /** Attempts whose state changed. */
  changed: L1Attempt[];
  /** Accounts that lost a mined transaction in an L1 reorg, even if it was mined again. */
  reorgedSenders: EthAddress[];
};

/**
 * Whether an outcome in the given block can be relied on forever. Work only moves to another account or nonce, and
 * history is only deleted, once this holds.
 */
function isIrreversible(blockNumber: bigint, finalizedBlockNumber: bigint | undefined): boolean {
  return finalizedBlockNumber !== undefined && blockNumber <= finalizedBlockNumber;
}

/**
 * Durable record of the L1 transactions signed with a set of accounts that no one else uses, and of what became of
 * them. Every transaction from those accounts has to be recorded before it is sent.
 *
 * A signature cannot be revoked, and a transaction sent through a private endpoint can stay unseen until it is mined.
 * So the journal only trusts the nonces and receipts of the canonical chain, and never an answer, an error or the lack
 * of one:
 * - It picks the nonce of each transaction, and allows a new one only when no other can be on its way to be mined.
 * - After an attempt misses its target, its nonce can be used again, even for other work. Whichever is mined, the
 *   journal knows it.
 * - Work stays tied to its account and nonce until another attempt uses that nonce irreversibly. Otherwise it could be
 *   done twice.
 *
 * Its owner calls {@link reconcile} at startup and on each new L1 block. Until then no account is available.
 */
export class L1AttemptJournal {
  private readonly attempts = new Map<Hex, L1Attempt>();
  /** Transaction count of each account at the last reconciled block. */
  private readonly transactionCounts = new Map<string, number>();
  private lastBlock: L1BlockRef | undefined;
  /** Whether the last block given to reconcile was before one seen earlier. */
  private behind = false;
  /** Keeps reconciliations and writes from interleaving, since each decides based on what the previous one left. */
  private readonly queue = new SerialQueue();

  private constructor(
    private readonly client: L1AttemptClient,
    private readonly store: IL1AttemptStore,
    private readonly l1ChainId: number,
    private readonly senders: EthAddress[],
    private readonly log: Logger,
  ) {
    this.queue.start();
  }

  /**
   * Loads the journal. Throws if the store cannot be read in full.
   * @param senders - Accounts in use. Those that only have recorded attempts are reconciled as well.
   */
  public static async open(deps: {
    client: L1AttemptClient;
    store: IL1AttemptStore;
    l1ChainId: number;
    senders: EthAddress[];
    log?: Logger;
  }): Promise<L1AttemptJournal> {
    const { client, store, l1ChainId, senders, log = createLogger('ethereum:l1-attempt-journal') } = deps;
    const journal = new L1AttemptJournal(client, store, l1ChainId, senders, log);
    const stored = await store.loadAttempts();
    for (const attempt of stored.filter(attempt => attempt.l1ChainId === l1ChainId)) {
      journal.attempts.set(attempt.hash, attempt);
    }
    log.info(`Loaded L1 attempt journal`, { l1ChainId, attempts: journal.attempts.size });
    return journal;
  }

  /** Waits for the operations in progress and rejects new ones. Does not close the store. */
  public async stop(): Promise<void> {
    await this.queue.end();
  }

  /** Returns whether the account can sign a new attempt as of the last reconciled block, and its nonce. */
  public getSenderStatus(sender: EthAddress): L1SenderStatus {
    const fenced = (reason: L1SenderFenceReason): L1SenderStatus => ({ type: 'fenced', reason });
    const count = this.transactionCounts.get(sender.toString());
    if (count === undefined) {
      return fenced('not-reconciled');
    }
    if (this.behind) {
      return fenced('behind');
    }
    const attempts = this.getAttempts().filter(attempt => attempt.sender.equals(sender));
    const open = attempts.filter(attempt => !isIrreversibleAttempt(attempt));
    const settled = attempts.filter(isIrreversibleAttempt);
    if (settled.some(({ nonce }) => count <= nonce) || (open.length > 0 && open.every(({ nonce }) => count < nonce))) {
      return fenced('nonce-below-expected');
    }
    const unresolved = open.filter(isUnresolved);
    if (unresolved.some(({ nonce }) => nonce < count)) {
      return fenced('unknown-winner');
    }
    if (unresolved.some(({ state }) => state.type === 'live')) {
      return fenced('live-attempt');
    }
    return { type: 'available', nonce: count };
  }

  /** Returns the recorded attempts, including those with an irreversible outcome that were not forgotten. */
  public getAttempts(): L1Attempt[] {
    return [...this.attempts.values()];
  }

  /**
   * Returns whether a transaction is recorded for a bundle, only for a private endpoint, and no other can be signed before
   * the target of the bundle.
   */
  public hasBundledAttempt(expected: { hash: Hex; bundleId: string; targetBlockNumber: bigint }): boolean {
    const attempt = this.attempts.get(expected.hash);
    return (
      attempt?.state.type === 'live' &&
      attempt.route.type === 'private' &&
      attempt.target.blockNumber === expected.targetBlockNumber &&
      attempt.bundleIds?.at(-1) === expected.bundleId
    );
  }

  /**
   * Returns the account and nonce that the work is tied to, if any. It can only be attempted again with those. Once an
   * outcome is irreversible the work is no longer tied, also if it was done, so its owner has to remember that.
   */
  public getWorkHold(deployment: L1AttemptDeployment, workKey: string): L1WorkHold | undefined {
    const attempt = this.findHolder(deployment, workKey);
    return (
      attempt && {
        sender: attempt.sender,
        nonce: attempt.nonce,
        retired: attempt.work.some(({ key, retired }) => key === workKey && retired),
      }
    );
  }

  /**
   * Returns the most wei that attempts without an outcome can spend. Attempts with the same account and nonce count
   * once, at the highest, since one at most can be mined.
   */
  public getUnresolvedSpend(): bigint {
    const unresolved = this.getAttempts().filter(isUnresolved);
    return sumBigint(groupByNonce(unresolved).map(group => maxBigint(...group.map(({ maxSpend }) => maxSpend))));
  }

  /**
   * Records a signed transaction, and resolves once it is safe to send it. It must not be sent if this throws.
   * @throws L1AttemptRejectedError if sending it could conflict with another attempt.
   */
  public record(attempt: NewL1Attempt): Promise<L1Attempt> {
    return this.queue.put(async () => {
      const recorded = this.checkNewAttempt(attempt);
      await this.commit([recorded]);
      this.log.verbose(`Recorded L1 attempt ${recorded.hash}`, toLogContext(recorded));
      return recorded;
    });
  }

  /**
   * Gives up on work that was attempted, for example because its deadline passed. The attempts that include it are still
   * tracked, since they can be mined, and meanwhile no new one can include it.
   */
  public retireWork(deployment: L1AttemptDeployment, workKeys: string[]): Promise<void> {
    return this.queue.put(async () => {
      const isRetired = (work: L1AttemptWork) => workKeys.includes(work.key) && !work.retired;
      const changed = this.getAttempts()
        .filter(attempt => isSameDeployment(attempt.deployment, deployment) && attempt.work.some(isRetired))
        .map(attempt => ({
          ...attempt,
          work: attempt.work.map(work => (isRetired(work) ? { ...work, retired: true } : work)),
        }));
      await this.commit(changed);
    });
  }

  /**
   * Moves the target of a private attempt to the block after the last reconciled one, if it is later, so that its account
   * does not wait for a transaction that nobody else has. Only for one that was certainly never sent: not if a request with
   * it began, however that ended. Does nothing if the attempt is not live, or if it was signed for a bundle.
   *
   * The rest is as after any miss. The work stays tied to the account and the nonce, and if the transaction lands anyway,
   * the journal knows it.
   * @returns Whether the target changed.
   */
  public shortenTarget(hash: Hex): Promise<boolean> {
    return this.queue.put(async () => {
      const attempt = this.attempts.get(hash);
      const { lastBlock } = this;
      if (
        !lastBlock ||
        attempt?.state.type !== 'live' ||
        attempt.route.type !== 'private' ||
        attempt.bundleIds?.length ||
        attempt.target.blockNumber <= lastBlock.number + 1n
      ) {
        return false;
      }
      const shortened: L1Attempt = {
        ...attempt,
        target: { blockNumber: lastBlock.number + 1n, parentHash: lastBlock.hash },
      };
      await this.commit([shortened]);
      this.log.verbose(`Shortened the target of L1 attempt ${hash}, which was not sent`, toLogContext(shortened));
      return true;
    });
  }

  /** Deletes attempts whose outcome is irreversible, once their owner no longer needs them. */
  public forget(hashes: Hex[]): Promise<void> {
    return this.queue.put(async () => {
      const known = hashes.filter(hash => this.attempts.has(hash));
      const reversible = known.find(hash => !isIrreversibleAttempt(this.attempts.get(hash)!));
      if (reversible) {
        throw new Error(`Cannot forget L1 attempt ${reversible} since its outcome can still change`);
      }
      await this.store.deleteAttempts(known);
      known.forEach(hash => this.attempts.delete(hash));
    });
  }

  /**
   * Updates every attempt and account to the given block, which has to be the head of the canonical chain. If it throws,
   * because L1 could not be read or had a reorg meanwhile, nothing changes.
   */
  public reconcile(block: L1BlockRef): Promise<L1ReconcileResult> {
    return this.queue.put(() => this.doReconcile(block));
  }

  private async doReconcile(block: L1BlockRef): Promise<L1ReconcileResult> {
    const lastSeenBlockNumber = this.getLastSeenBlockNumber();
    if (block.number < lastSeenBlockNumber) {
      // A lagging RPC looks the same as a reorg to a shorter chain. Undoing outcomes would be wrong in the first case,
      // and in the second the chain soon grows past this point.
      if (!this.behind) {
        this.log.warn(`L1 block ${block.number} is before the last one seen by the attempt journal`, {
          blockNumber: block.number,
          lastSeenBlockNumber,
        });
      }
      this.behind = true;
      return { applied: false, changed: [], reorgedSenders: [] };
    }

    const view = new CanonicalL1View(this.client, block, this.log);
    const finalizedBlockNumber = await view.getFinalizedBlockNumber();
    const reversible = this.getAttempts().filter(attempt => !isIrreversibleAttempt(attempt));
    const senders = uniqueBy([...this.senders, ...reversible.map(({ sender }) => sender)], sender => sender.toString());
    const results = await Promise.all(
      senders.map(async sender => {
        const count = await view.getTransactionCount(sender);
        const groups = groupByNonce(reversible.filter(attempt => attempt.sender.equals(sender)));
        const states = await Promise.all(
          groups.map(group => this.resolveNonce(group, count, view, finalizedBlockNumber)),
        );
        return { sender, count, attempts: states.flat() };
      }),
    );
    await view.assertCanonical();

    const changed = results
      .flatMap(({ attempts }) => attempts)
      .filter(({ hash, state }) => jsonStringify(state) !== jsonStringify(this.attempts.get(hash)!.state));
    const reorgedSenders = senders.filter(sender =>
      changed.some(attempt => attempt.sender.equals(sender) && this.lostOutcome(attempt)),
    );
    const previousStatuses = senders.map(sender => this.getSenderStatus(sender));

    await this.commit(changed);
    results.forEach(({ sender, count }) => this.transactionCounts.set(sender.toString(), count));
    this.lastBlock = block;
    this.behind = false;

    changed
      .filter(({ state }) => !(state.type === 'missed' && state.isTargetFinal))
      .forEach(attempt => this.log.info(`L1 attempt ${attempt.hash} is ${attempt.state.type}`, toLogContext(attempt)));
    senders.forEach((sender, i) => this.logAnomaly(sender, previousStatuses[i]));
    return { applied: true, changed, reorgedSenders };
  }

  /** Returns the attempts at one nonce of an account with the state that they have as of the block of the view. */
  private async resolveNonce(
    group: L1Attempt[],
    transactionCount: number,
    view: CanonicalL1View,
    finalizedBlockNumber: bigint | undefined,
  ): Promise<L1Attempt[]> {
    const withState = (attempt: L1Attempt, state: L1AttemptState): L1Attempt => ({ ...attempt, state });

    if (transactionCount > group[0].nonce) {
      const winner = await this.findWinner(group, view);
      if (!winner) {
        return group.map(attempt => withState(attempt, { type: 'live' }));
      }
      const irreversible = isIrreversible(winner.outcome.blockNumber, finalizedBlockNumber);
      return group.map(attempt =>
        withState(
          attempt,
          attempt.hash === winner.hash
            ? { type: 'mined', irreversible, ...winner.outcome }
            : { type: 'displaced', irreversible, winner: winner.hash },
        ),
      );
    }

    return await Promise.all(
      group.map(async attempt => {
        const { target, state } = attempt;
        if (target.blockNumber > view.block.number) {
          return withState(attempt, { type: 'live' });
        }
        if (state.type === 'missed' && state.isTargetFinal) {
          return attempt;
        }
        const targetBlockHash = await view.getBlockHash(target.blockNumber);
        const isTargetFinal = isIrreversible(target.blockNumber, finalizedBlockNumber);
        return withState(attempt, { type: 'missed', targetBlockHash, ...(isTargetFinal && { isTargetFinal }) });
      }),
    );
  }

  /** Finds which of the attempts at a nonce was mined, if it was one of them. */
  private async findWinner(
    group: L1Attempt[],
    view: CanonicalL1View,
  ): Promise<{ hash: Hex; outcome: L1AttemptOutcome } | undefined> {
    for (const { hash, state } of group) {
      if (state.type === 'mined' && (await view.getBlockHash(state.blockNumber)) === state.blockHash) {
        const { blockNumber, blockHash, status, cost } = state;
        return { hash, outcome: { blockNumber, blockHash, status, cost } };
      }
    }
    // There can be thousands, and most likely the last one was mined.
    const newestFirst = [...group].sort((a, b) => Number(b.target.blockNumber - a.target.blockNumber));
    for (const attempts of chunk(newestFirst, MAX_RECEIPTS_AT_ONCE)) {
      const receipts = await Promise.all(attempts.map(({ hash }) => view.getReceipt(hash)));
      const index = receipts.findIndex(receipt => receipt !== undefined);
      if (index !== -1) {
        return { hash: attempts[index].hash, outcome: toL1AttemptOutcome(receipts[index]!) };
      }
    }
    return undefined;
  }

  /** Checks that sending the attempt is safe, and returns what to record. */
  private checkNewAttempt({ value = 0n, work, bundleId, ...attempt }: NewL1Attempt): L1Attempt {
    const { hash, sender, nonce, target, deployment } = attempt;
    const reject = (reason: L1AttemptRejection, message: string) => {
      throw new L1AttemptRejectedError(
        reason,
        `Cannot send L1 transaction with nonce ${nonce} from ${sender}: ${message}`,
      );
    };

    // Hashes are compared as strings, and L1 returns them in lowercase.
    if (!isHash(hash) || hash !== hash.toLowerCase()) {
      reject('invalid-hash', 'its hash is not valid');
    }

    const status = this.getSenderStatus(sender);
    if (status.type === 'fenced' && !(status.reason === 'live-attempt' && this.isOrdinaryReplacement(attempt))) {
      reject('sender-fenced', `the account cannot be used (${status.reason})`);
    }
    const expectedNonce = this.transactionCounts.get(sender.toString());
    if (nonce !== expectedNonce) {
      reject('wrong-nonce', `the next nonce is ${expectedNonce}`);
    }
    if (target.blockNumber <= this.lastBlock!.number) {
      reject('target-passed', `its target block ${target.blockNumber} has passed`);
    }

    for (const { key } of work) {
      const hold = this.getWorkHold(deployment, key);
      if (hold?.retired) {
        reject('work-retired', `work ${key} was retired`);
      }
      if (hold && !(hold.sender.equals(sender) && hold.nonce === nonce)) {
        reject('work-held', `work ${key} is tied to nonce ${hold.nonce} of ${hold.sender}`);
      }
    }

    // Signing the same transaction again gives the same hash, so this offers a transaction that missed its target.
    const previous = this.attempts.get(hash);
    if (previous && previous.state.type !== 'missed') {
      reject('already-recorded', `${hash} is already recorded`);
    }
    const retired = previous?.work.find(work => work.retired);
    if (retired) {
      reject('work-retired', `work ${retired.key} was retired`);
    }

    const recorded: L1Attempt = {
      ...attempt,
      l1ChainId: this.l1ChainId,
      generation: (previous?.generation ?? 0) + 1,
      work: uniqueBy(
        [...work.map(({ key, sourceRef }) => ({ key, sourceRef, retired: false })), ...(previous?.work ?? [])],
        ({ key }) => key,
      ),
      bundleIds: this.mergeBundleIds(previous, bundleId),
      maxSpend: attempt.gasLimit * attempt.maxFeePerGas + value,
      state: { type: 'live' },
    };
    // Drops anything else that the caller passed, such as signed bytes, which must not be kept or logged.
    return jsonParseWithSchema(jsonStringify(recorded), L1AttemptSchema);
  }

  /** Keeps the bundles that the same transaction was offered in before, since any of them can still explain where it is. */
  private mergeBundleIds(previous: L1Attempt | undefined, bundleId: string | undefined): string[] | undefined {
    const bundleIds = unique([...(previous?.bundleIds ?? []), ...compactArray([bundleId])]);
    return bundleIds.length > 0 ? bundleIds : undefined;
  }

  /**
   * Returns whether the attempt replaces an ordinary transaction that is still being monitored, which is the only case
   * where an account with a live attempt can sign another.
   */
  private isOrdinaryReplacement({ route, sender, nonce }: Pick<L1Attempt, 'route' | 'sender' | 'nonce'>): boolean {
    const live = this.getAttempts().filter(
      ({ state, ...other }) => state.type === 'live' && other.sender.equals(sender),
    );
    return (
      route.type === 'ordinary' &&
      route.kind !== 'initial' &&
      live.every(other => other.route.type === 'ordinary' && other.nonce === nonce)
    );
  }

  /** Returns an attempt that includes the work and whose outcome can still change. */
  private findHolder(deployment: L1AttemptDeployment, workKey: string): L1Attempt | undefined {
    return this.getAttempts().find(
      attempt =>
        !isIrreversibleAttempt(attempt) &&
        isSameDeployment(attempt.deployment, deployment) &&
        attempt.work.some(({ key }) => key === workKey),
    );
  }

  /** Returns whether the attempt was mined in a block that is no longer canonical. */
  private lostOutcome({ hash, state }: L1Attempt): boolean {
    const previous = this.attempts.get(hash)!.state;
    return previous.type === 'mined' && !(state.type === 'mined' && state.blockHash === previous.blockHash);
  }

  private getLastSeenBlockNumber(): bigint {
    const blockNumbers = this.getAttempts().flatMap(({ state, target }) =>
      state.type === 'mined' ? [state.blockNumber] : state.type === 'missed' ? [target.blockNumber] : [],
    );
    return maxBigint(this.lastBlock?.number ?? 0n, ...blockNumbers);
  }

  /** Writes the attempts, and only then uses them. */
  private async commit(attempts: L1Attempt[]): Promise<void> {
    if (attempts.length === 0) {
      return;
    }
    await this.store.saveAttempts(attempts);
    attempts.forEach(attempt => this.attempts.set(attempt.hash, attempt));
  }

  private logAnomaly(sender: EthAddress, previous: L1SenderStatus): void {
    const status = this.getSenderStatus(sender);
    if (status.type !== 'fenced' || (previous.type === 'fenced' && previous.reason === status.reason)) {
      return;
    }
    const context = {
      sender,
      transactionCount: this.transactionCounts.get(sender.toString()),
      attempts: this.getAttempts()
        .filter(attempt => attempt.sender.equals(sender) && !isIrreversibleAttempt(attempt))
        .map(({ hash, nonce }) => ({ hash, nonce })),
    };
    if (status.reason === 'unknown-winner') {
      this.log.error(
        `An unknown transaction used a nonce of ${sender}. The account and the work of its attempts at that nonce stay ` +
          `blocked unless it turns out to be one of them. Use another L1 account instead, and check who else has its key`,
        context,
      );
    } else if (status.reason === 'nonce-below-expected') {
      this.log.error(
        `L1 has fewer transactions from ${sender} than expected, which cannot be used until then`,
        context,
      );
    }
  }
}

/** Returns whether it is not known which transaction used the nonce of the attempt, or none has. */
function isUnresolved({ state }: L1Attempt): boolean {
  return state.type === 'live' || state.type === 'missed';
}

function isSameDeployment(a: L1AttemptDeployment, b: L1AttemptDeployment): boolean {
  return a.rollupVersion === b.rollupVersion && a.ledger === b.ledger && a.vault.equals(b.vault);
}

function groupByNonce(attempts: L1Attempt[]): L1Attempt[][] {
  const groups = new Map<string, L1Attempt[]>();
  for (const attempt of attempts) {
    const key = `${attempt.sender}-${attempt.nonce}`;
    groups.set(key, [...(groups.get(key) ?? []), attempt]);
  }
  return [...groups.values()];
}

function toLogContext({ hash, generation, sender, nonce, role, route, target, state }: L1Attempt) {
  return { hash, generation, sender, nonce, role, route, targetBlockNumber: target.blockNumber, ...state };
}
