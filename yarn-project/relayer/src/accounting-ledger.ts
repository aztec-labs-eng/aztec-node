import { maxBigint, sumBigint } from '@aztec-labs/foundation/bigint';
import { getKeys, partition, uniqueBy } from '@aztec-labs/foundation/collection';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { toArray } from '@aztec-labs/foundation/iterable';
import { jsonParseWithSchema, jsonStringify } from '@aztec-labs/foundation/json-rpc';
import { type ZodFor, optional, schemas } from '@aztec-labs/foundation/schemas';
import type { AztecAsyncKVStore, AztecAsyncMap, AztecAsyncSingleton } from '@aztec-labs/kv-store';
import { ProofTransactionPurposes } from '@aztec-labs/stdlib/interfaces/server';
import type { Hex } from 'viem';
import { z } from 'zod';

import { VAULT_ACTIONS } from './work-keys.js';

const DAY_S = 24n * 60n * 60n;

/** The windows of the accounting, by their names in the metrics, in seconds. */
export const ACCOUNTING_WINDOWS = { ['7d']: 7n * DAY_S, ['30d']: 30n * DAY_S } as const;

export type AccountingWindow = keyof typeof ACCOUNTING_WINDOWS;

export const EARNED_COMPONENTS = ['gas_reimbursement', 'execution_tip', 'latency_tip'] as const;

/** What the vault pays for: the gas of an execution, the execution, or a proof that came in time. */
export type EarnedComponent = (typeof EARNED_COMPONENTS)[number];

export const FEE_TYPES = ['execution', ...VAULT_ACTIONS, ...ProofTransactionPurposes] as const;

/** What a transaction of the operator was for. The node only sends a discretionary proof if the tips pay for it. */
export type FeeType = (typeof FEE_TYPES)[number];

export const FEE_ROUTES = ['ordinary', 'private', 'bundle'] as const;

/** How a transaction was sent: to everyone, to a private endpoint alone, or there with others that go in the same block. */
export type FeeRoute = (typeof FEE_ROUTES)[number];

export const FEE_STATUSES = ['success', 'reverted'] as const;

export type FeeStatus = (typeof FEE_STATUSES)[number];

/** An amount of AZTEC in its base units, and what it was worth in wei when the vault emitted its event. */
export type ValuedAmount = { aztec: bigint; wei: bigint };

/** What identifies the nonce of an account. */
export type AccountNonce = { sender: EthAddress; nonce: number };

/** What a transaction is for and how it was sent. Without a type, it is not for the relayer nor a proof. */
export type FeeLabels = { type?: FeeType; route: FeeRoute };

/** A transaction that this node signed. One nonce can have several, and at most one of them is mined. */
export type SentTransaction = AccountNonce & FeeLabels & { hash: Hex };

/** A transaction that a final block has. */
export type AccountedTransaction = SentTransaction & { status: FeeStatus; /** Paid in fees, in wei. */ cost: bigint };

/** A successful execution that nothing can ever pay for, and what it cost in wei. */
export type UnpaidExecution = AccountNonce & { cost: bigint };

/** A final L1 block. The timestamp is in seconds. */
export type AccountedBlockId = { number: number; hash: Hex; timestamp: bigint };

/** What a final L1 block has of the operator. */
export type AccountedBlock = AccountedBlockId & {
  earned: Partial<Record<EarnedComponent, ValuedAmount>>;
  /** What the vault paid to collections. A settlement pays the execution at once, without one. */
  collected: ValuedAmount;
  transactions: AccountedTransaction[];
  /** Those that turned out to be unpaid as of this block. Their own blocks are earlier. */
  unpaid: UnpaidExecution[];
};

/** Up to where the accounting is, and since when it misses nothing. */
export type AccountingState = {
  /** The last final block that it has. */
  cursor: AccountedBlockId;
  /** Time in seconds since which everything is known. */
  completeSince: bigint;
};

/** What follows the last block of the accounting. */
export type AccountingUpdate = AccountingState & {
  /** The blocks up to the cursor that have something, in order. */
  blocks: AccountedBlock[];
  /** First nonce that no final block has of each account that it follows. The others are forgotten. */
  nonces: AccountNonce[];
  /** The candidates that were looked at, whether or not the blocks have them. They are not candidates any more. */
  reviewedUnpaid: AccountNonce[];
};

const amountSchema: ZodFor<ValuedAmount> = z.object({ aztec: schemas.BigInt, wei: schemas.BigInt });
const hashSchema = z.custom<Hex>(value => typeof value === 'string' && value.startsWith('0x'));
const nonceFields = { sender: schemas.EthAddress, nonce: z.number().int().nonnegative() };
const blockIdFields = { number: z.number().int().nonnegative(), hash: hashSchema, timestamp: schemas.BigInt };
const sentFields = { ...nonceFields, hash: hashSchema, type: optional(z.enum(FEE_TYPES)), route: z.enum(FEE_ROUTES) };

const SentTransactionSchema: ZodFor<SentTransaction> = z.object(sentFields);

const AccountedBlockSchema: ZodFor<AccountedBlock> = z.object({
  ...blockIdFields,
  earned: z.object({
    ['gas_reimbursement']: optional(amountSchema),
    ['execution_tip']: optional(amountSchema),
    ['latency_tip']: optional(amountSchema),
  }),
  collected: amountSchema,
  transactions: z.array(z.object({ ...sentFields, status: z.enum(FEE_STATUSES), cost: schemas.BigInt })),
  unpaid: z.array(z.object({ ...nonceFields, cost: schemas.BigInt })),
});

const AccountingStateSchema: ZodFor<AccountingState> = z.object({
  cursor: z.object(blockIdFields),
  completeSince: schemas.BigInt,
});

/** The sums over a window. Adding what a block has and then taking it away leaves them as they were. */
export class AccountingTotals {
  public readonly earned = makeRecord(EARNED_COMPONENTS, (): ValuedAmount => ({ aztec: 0n, wei: 0n }));
  public readonly collected: ValuedAmount = { aztec: 0n, wei: 0n };
  public readonly unpaid = { count: 0, cost: 0n };
  private readonly fees = new Map<string, bigint>();

  public add(block: AccountedBlock): void {
    this.apply(block, 1);
  }

  public subtract(block: AccountedBlock): void {
    this.apply(block, -1);
  }

  /** Returns what the transactions of a kind cost, in wei. */
  public getFees(type: FeeType, route: FeeRoute, status: FeeStatus): bigint {
    return this.fees.get(`${type}:${route}:${status}`) ?? 0n;
  }

  private apply({ earned, collected, transactions, unpaid }: AccountedBlock, sign: 1 | -1): void {
    const factor = BigInt(sign);
    const addAmount = (total: ValuedAmount, { aztec, wei }: ValuedAmount) => {
      total.aztec += factor * aztec;
      total.wei += factor * wei;
    };
    for (const component of EARNED_COMPONENTS) {
      addAmount(this.earned[component], earned[component] ?? { aztec: 0n, wei: 0n });
    }
    addAmount(this.collected, collected);
    for (const { type, route, status, cost } of transactions) {
      if (type) {
        const key = `${type}:${route}:${status}`;
        this.fees.set(key, (this.fees.get(key) ?? 0n) + factor * cost);
      }
    }
    this.unpaid.count += sign * unpaid.length;
    this.unpaid.cost += factor * sumBigint(unpaid.map(({ cost }) => cost));
  }
}

/**
 * What the operator earned and paid in the final L1 blocks of the last 30 days, the block that this is up to date with, and
 * the transactions that the node signed. A block and what it changes are saved together, so none is counted twice.
 *
 * Only blocks that have something are kept. The sums are calculated from them when it opens, and then kept up to date, so
 * that reading them takes no time.
 */
export class AccountingLedger {
  private readonly blocks: AztecAsyncMap<number, string>; // key: number of the L1 block
  private readonly sent: AztecAsyncMap<string, string>; // key: account, nonce and hash
  private readonly nonces: AztecAsyncMap<string, number>; // key: account
  /** Executions that nobody can pay for any more. The value says if it was looked at already. */
  private readonly unpaid: AztecAsyncMap<string, boolean>; // key: account and nonce
  private readonly savedState: AztecAsyncSingleton<string>;
  /** All the deployments that the database has something for. */
  private readonly domains: AztecAsyncMap<string, boolean>;
  /** The first nonce of each account that no deployment has forgotten. The ones before it are out of all the windows. */
  private readonly firstNonces: AztecAsyncMap<string, number>; // key: account

  private state: AccountingState | undefined;
  private totals = makeTotals();
  /** Number of an L1 block for each window. All the ones before it are out of the window. */
  private windowStarts = makeRecord(getWindows(), () => 0);

  /** @param domain - Tells apart the relay deployments in the same database. */
  constructor(
    private readonly store: AztecAsyncKVStore,
    private readonly domain: string,
  ) {
    this.blocks = store.openMap(`${domain}_accounting_blocks`);
    this.sent = this.openSent(domain);
    this.nonces = store.openMap(`${domain}_accounting_nonces`);
    this.unpaid = store.openMap(`${domain}_accounting_unpaid`);
    this.savedState = store.openSingleton(`${domain}_accounting_state`);
    this.domains = store.openMap('accounting_domains');
    this.firstNonces = store.openMap('accounting_first_nonces');
  }

  /** Reads what is saved. Has to be called before anything else but `saveSent` and `addUnpaid`. */
  public async load(): Promise<void> {
    await this.domains.set(this.domain, true);
    const saved = await this.savedState.getAsync();
    this.state = saved === undefined ? undefined : jsonParseWithSchema(saved, AccountingStateSchema);
    await this.sumBlocks();
  }

  /** Returns up to where the accounting is, or undefined if it has not started. */
  public getState(): AccountingState | undefined {
    return this.state;
  }

  public getTotals(window: AccountingWindow): AccountingTotals {
    return this.totals[window];
  }

  /** Whether everything of a window is known. The window ends at the last block. */
  public isComplete(window: AccountingWindow): boolean {
    return this.state !== undefined && getWindowStart(this.state.cursor, window) >= this.state.completeSince;
  }

  /** Returns the first nonce that is not in the accounting of each account that it follows. */
  public async getNonces(): Promise<AccountNonce[]> {
    const saved = await toArray(this.nonces.entriesAsync());
    return saved.map(([sender, nonce]) => ({ sender: EthAddress.fromString(sender), nonce }));
  }

  /** Remembers what a transaction is for. Has to be saved before the transaction is mined to be counted. */
  public async saveSent(transaction: SentTransaction): Promise<void> {
    await this.sent.set(`${getNonceKey(transaction)}:${transaction.hash}`, jsonStringify(transaction));
  }

  /**
   * Returns the transactions that the node signed with a nonce, in no particular order. Those from when it worked with
   * another deployment have no type, since what they earn is not here either. A mandatory proof is for none of them.
   */
  public async getSent(key: AccountNonce): Promise<SentTransaction[]> {
    const read = async (sent: AztecAsyncMap<string, string>) =>
      (await toArray(sent.valuesAsync(getSentRange(key)))).map(value =>
        jsonParseWithSchema(value, SentTransactionSchema),
      );
    const result = await read(this.sent);
    for (const domain of await toArray(this.domains.keysAsync())) {
      const others = domain === this.domain ? [] : await read(this.openSent(domain));
      result.push(...others.map(tx => (tx.type === 'mandatory_proof' ? tx : { ...tx, type: undefined })));
    }
    return uniqueBy(result, ({ hash }) => hash);
  }

  /** Whether a final block that is out of all the windows has a nonce, so that it does not matter what it was for. */
  public async isForgotten({ sender, nonce }: AccountNonce): Promise<boolean> {
    return nonce < ((await this.firstNonces.getAsync(sender.toString())) ?? 0);
  }

  /** Returns the last nonce that each account signed with, of those with transactions that it still remembers. */
  public async getLastSentNonces(): Promise<AccountNonce[]> {
    const result: AccountNonce[] = [];
    // The last key is of the last nonce of an account, and before all those of the account goes another one.
    let end: string | undefined;
    for (;;) {
      const [key] = await toArray(this.sent.keysAsync({ end, reverse: true, limit: 1 }));
      if (key === undefined) {
        return result;
      }
      const last = parseNonceKey(key);
      result.push(last);
      end = `${last.sender}:`;
    }
  }

  /** Adds executions that may turn out to be unpaid, without those that are there already. */
  public async addUnpaid(executions: AccountNonce[]): Promise<void> {
    for (const key of executions.map(getNonceKey)) {
      await this.unpaid.setIfNotExists(key, false);
    }
  }

  /** Returns the executions that were added and that nobody has looked at. */
  public async getUnpaidCandidates(): Promise<AccountNonce[]> {
    const saved = await toArray(this.unpaid.entriesAsync());
    return saved.filter(([, isReviewed]) => !isReviewed).map(([key]) => parseNonceKey(key));
  }

  /** Moves to a later final block, with what the blocks up to it have. */
  public async advance(update: AccountingUpdate): Promise<void> {
    const { cursor, completeSince, blocks, nonces, reviewedUnpaid } = update;
    const previous = this.state?.cursor;
    if (previous && cursor.number <= previous.number) {
      throw new Error(`The accounting is already at L1 block ${previous.number}, after block ${cursor.number}`);
    }
    const state = { cursor, completeSince };
    const expired = makeRecord(getWindows(), (): AccountedBlock[] => []);
    for (const window of getWindows()) {
      expired[window] = await this.getExpired(window, cursor);
    }
    await this.store.transactionAsync(async () => {
      for (const key of reviewedUnpaid) {
        await this.unpaid.set(getNonceKey(key), true);
      }
      for (const block of blocks) {
        await this.blocks.set(block.number, jsonStringify(block));
        for (const execution of block.unpaid) {
          await this.unpaid.set(getNonceKey(execution), true);
        }
      }
      await this.replaceNonces(nonces);
      for (const block of [...expired['30d'], ...blocks.filter(block => !isInWindow(block, cursor, '30d'))]) {
        await this.deleteBlock(block);
      }
      await this.savedState.set(jsonStringify(state));
    });
    this.state = state;
    for (const window of getWindows()) {
      expired[window].forEach(block => this.totals[window].subtract(block));
      // After some time without running, a new block can be out of a window already.
      const [added, outdated] = partition(blocks, block => isInWindow(block, cursor, window));
      added.forEach(block => this.totals[window].add(block));
      const last = outdated.at(-1) ?? expired[window].at(-1);
      this.windowStarts[window] = last ? last.number + 1 : this.windowStarts[window];
    }
  }

  /** Returns the blocks that have something, from the last one. */
  public async *getBlocksInReverse(): AsyncIterableIterator<AccountedBlock> {
    for await (const value of this.blocks.valuesAsync({ reverse: true })) {
      yield jsonParseWithSchema(value, AccountedBlockSchema);
    }
  }

  /** Goes back to an earlier block, to read again those after it. */
  public async rewind(to: AccountedBlockId): Promise<void> {
    if (!this.state) {
      throw new Error('The accounting has not started');
    }
    const { cursor, completeSince } = this.state;
    // The blocks that are out of the longest window are gone, and with an earlier end some would be in it again.
    const state = { cursor: to, completeSince: maxBigint(completeSince, getWindowStart(cursor, '30d')) };
    const nonces = new Map((await this.getNonces()).map(({ sender, nonce }) => [sender.toString(), nonce]));
    await this.store.transactionAsync(async () => {
      for (const value of await toArray(this.blocks.valuesAsync({ start: to.number + 1 }))) {
        const block = jsonParseWithSchema(value, AccountedBlockSchema);
        for (const execution of block.unpaid) {
          await this.unpaid.set(getNonceKey(execution), false);
        }
        for (const { sender, nonce } of block.transactions) {
          if (await this.unpaid.hasAsync(getNonceKey({ sender, nonce }))) {
            await this.unpaid.set(getNonceKey({ sender, nonce }), false);
          }
          const key = sender.toString();
          nonces.set(key, Math.min(nonces.get(key) ?? nonce, nonce));
        }
        await this.blocks.delete(block.number);
      }
      for (const [account, nonce] of nonces) {
        await this.nonces.set(account, nonce);
      }
      await this.savedState.set(jsonStringify(state));
    });
    this.state = state;
    await this.sumBlocks();
  }

  /** Forgets everything but the transactions that the node signed, to start again. */
  public async reset(): Promise<void> {
    await this.store.transactionAsync(async () => {
      for (const number of await toArray(this.blocks.keysAsync())) {
        await this.blocks.delete(number);
      }
      await this.replaceNonces([]);
      await this.savedState.delete();
    });
    this.state = undefined;
    await this.sumBlocks();
  }

  /** Closes its database. Nothing else can be called after this. */
  public async close(): Promise<void> {
    await this.store.close();
  }

  private openSent(domain: string): AztecAsyncMap<string, string> {
    return this.store.openMap(`${domain}_accounting_sent`);
  }

  private async replaceNonces(nonces: AccountNonce[]): Promise<void> {
    for (const account of await toArray(this.nonces.keysAsync())) {
      await this.nonces.delete(account);
    }
    for (const { sender, nonce } of nonces) {
      await this.nonces.set(sender.toString(), nonce);
    }
  }

  /** Calculates the sums again from the blocks. */
  private async sumBlocks(): Promise<void> {
    const totals = makeTotals();
    const starts = makeRecord(getWindows(), () => 0);
    if (this.state) {
      const { cursor } = this.state;
      for await (const value of this.blocks.valuesAsync()) {
        const block = jsonParseWithSchema(value, AccountedBlockSchema);
        for (const window of getWindows()) {
          if (isInWindow(block, cursor, window)) {
            totals[window].add(block);
          } else {
            starts[window] = block.number + 1;
          }
        }
      }
    }
    this.totals = totals;
    this.windowStarts = starts;
  }

  /** Returns the blocks whose amounts are in the sums of a window, and that are not in the one that ends at a block. */
  private async getExpired(window: AccountingWindow, end: AccountedBlockId): Promise<AccountedBlock[]> {
    const time = getWindowStart(end, window);
    const result: AccountedBlock[] = [];
    for await (const value of this.blocks.valuesAsync({ start: this.windowStarts[window] })) {
      const block = jsonParseWithSchema(value, AccountedBlockSchema);
      if (block.timestamp > time) {
        break;
      }
      result.push(block);
    }
    return result;
  }

  private async deleteBlock({ number, transactions, unpaid }: AccountedBlock): Promise<void> {
    await this.blocks.delete(number);
    for (const { sender, nonce } of transactions) {
      if (!(await this.isForgotten({ sender, nonce }))) {
        await this.firstNonces.set(sender.toString(), nonce + 1);
      }
      // Also those with earlier nonces, such as the ones from before the accounting started.
      const { start } = getSentRange({ sender, nonce: 0 });
      const { end } = getSentRange({ sender, nonce });
      for (const key of await toArray(this.sent.keysAsync({ start, end }))) {
        await this.sent.delete(key);
      }
      const unpaidRange = { start: getNonceKey({ sender, nonce: 0 }), end: `${getNonceKey({ sender, nonce })};` };
      for (const key of await toArray(this.unpaid.keysAsync(unpaidRange))) {
        await this.unpaid.delete(key);
      }
    }
    for (const execution of unpaid) {
      await this.unpaid.delete(getNonceKey(execution));
    }
  }
}

function getWindows(): AccountingWindow[] {
  return getKeys(ACCOUNTING_WINDOWS);
}

/** Returns the last time that is before a window that ends at a block. */
function getWindowStart({ timestamp }: AccountedBlockId, window: AccountingWindow): bigint {
  return timestamp - ACCOUNTING_WINDOWS[window];
}

/** Whether a block is in the window that ends at another. */
function isInWindow({ timestamp }: AccountedBlockId, end: AccountedBlockId, window: AccountingWindow): boolean {
  return timestamp > getWindowStart(end, window);
}

function makeTotals(): Record<AccountingWindow, AccountingTotals> {
  return makeRecord(getWindows(), () => new AccountingTotals());
}

function makeRecord<K extends string, V>(keys: readonly K[], make: () => V): Record<K, V> {
  return Object.fromEntries(keys.map(key => [key, make()])) as Record<K, V>;
}

function getNonceKey({ sender, nonce }: AccountNonce): string {
  // With a fixed length, the order of the keys is that of the nonces.
  return `${sender}:${nonce.toString().padStart(16, '0')}`;
}

function parseNonceKey(key: string): AccountNonce {
  const [sender, nonce] = key.split(':');
  return { sender: EthAddress.fromString(sender), nonce: Number(nonce) };
}

/** Returns the keys of the transactions with a nonce. */
function getSentRange(key: AccountNonce): { start: string; end: string } {
  const prefix = getNonceKey(key);
  // The character that follows the separator of the hash.
  return { start: `${prefix}:`, end: `${prefix};` };
}
