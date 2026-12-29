import { isTransientL1RpcError } from '@aztec-labs/ethereum/client';
import { RollupContract, fetchLogsBisectingRange } from '@aztec-labs/ethereum/contracts';
import { toL1AttemptOutcome } from '@aztec-labs/ethereum/l1-attempts';
import type { ViemPublicClient } from '@aztec-labs/ethereum/types';
import { compactArray, getKeys, unique, uniqueBy } from '@aztec-labs/foundation/collection';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { Logger, LoggerBindings } from '@aztec-labs/foundation/log';
import { RunningPromise } from '@aztec-labs/foundation/running-promise';
import type { DateProvider } from '@aztec-labs/foundation/timer';
import { getErrorCause } from '@aztec-labs/foundation/types';
import type { AztecAsyncKVStore } from '@aztec-labs/kv-store';
import { createStore } from '@aztec-labs/kv-store/lmdb-v2';
import { RELAY_VAULT_ABI, type RelayDeployment, computeRelayDomain } from '@aztec-labs/relay-lib';
import type { DataStoreConfig } from '@aztec-labs/stdlib/kv-store';
import { type Hex, TransactionReceiptNotFoundError } from 'viem';

import {
  ACCOUNTING_WINDOWS,
  type AccountNonce,
  type AccountedBlock,
  type AccountedBlockId,
  AccountingLedger,
  type AccountingTotals,
  type AccountingWindow,
  type EarnedComponent,
  type UnpaidExecution,
} from './accounting-ledger.js';
import { aztecToWei } from './call-price.js';
import { describeError } from './errors.js';
import type { RelayerComponent } from './relayer-service.js';
import type { RelayRequestStore } from './request-store.js';
import type { SentTransactions } from './sent-transactions.js';

const DEFAULT_POLL_INTERVAL_MS = 60_000;
/** How long to look for something that L1 has to have. Some RPCs take a while to show it, and others forget it. */
const GIVE_UP_AFTER_MS = 10 * 60_000;
/** Many RPCs do not return the events of more blocks than some thousands. */
const MAX_BLOCKS_PER_QUERY = 5_000;

const ACCOUNTING_STORE_NAME = 'relayer-accounting';
const ACCOUNTING_STORE_SCHEMA_VERSION = 1;

/** Opens the database of the accounting in the data directory. One of another version is erased, to start again. */
export function openAccountingDatabase(
  { dataDirectory, dataStoreMapSizeKb, dataStoreMaxReaders }: Omit<DataStoreConfig, 'rollupAddress'>,
  bindings?: LoggerBindings,
): Promise<AztecAsyncKVStore> {
  // Not bound to the rollup address, since the ledger already tells apart the deployments.
  const config = { dataDirectory, dataStoreMapSizeKb, dataStoreMaxReaders };
  return createStore(ACCOUNTING_STORE_NAME, ACCOUNTING_STORE_SCHEMA_VERSION, config, bindings);
}

export type AccountingTrackerDeps = {
  client: ViemPublicClient;
  vault: EthAddress;
  rollup: EthAddress;
  /** Accounts of the node whose transactions are for the relayer or for proofs. */
  accounts: EthAddress[];
  payee: EthAddress;
  proverIds: EthAddress[];
  /** The prover whose proofs the accounts send, if the node proves. */
  ownProverId?: EthAddress;
  /** Whether the operator has a prover in another node, since then nobody here knows what its proofs cost. */
  hasOtherProvers: boolean;
  /** Has the addresses that the operator had before. */
  tracker: { readonly requests: Pick<RelayRequestStore, 'getPayees' | 'getProvers'> };
  /** Keeps the ledger open until every role of the node has stopped, which is later than the tracker. */
  sent: Pick<SentTransactions, 'attach' | 'getLedger' | 'flush'>;
  openDatabase: () => Promise<AztecAsyncKVStore>;
  dateProvider: DateProvider;
  log: Logger;
  pollIntervalMs?: number;
};

/** What the operator earned and paid until a final L1 block. */
export type AccountingSnapshot = {
  /** Timestamp of the block, in seconds. The windows end at it. */
  asOf: bigint;
  windows: { window: AccountingWindow; isComplete: boolean; totals: AccountingTotals }[];
};

/** What the accounting misses, for the log. */
type Gap = { message: string; context: object };

/**
 * Keeps the accounts of the operator, from the final blocks of L1: what the vault says that it earned and collected, and
 * what the transactions of its accounts cost. Only looks at the blocks after the first one that it sees.
 *
 * Whatever it cannot find out is left out, and then the windows that have that time are not complete. It never
 * estimates an amount. Nothing else in the relayer depends on it, so it only logs its errors, and tries again.
 */
export class AccountingTracker implements RelayerComponent {
  public readonly name = 'accounting';

  private running: RunningPromise | undefined;
  private deployment: RelayDeployment | undefined;
  private ledger: AccountingLedger | undefined;
  private stopping = new AbortController();
  /** Whether the last pass read all that it had to. */
  private isCurrent = false;
  private isFailing = false;
  /** When each read that L1 does not answer started to fail, in milliseconds. */
  private readonly missingSince = new Map<string, number>();
  /** Executions that turned out to be unpaid and that are not saved, by account and nonce. */
  private readonly unsavedUnpaid = new Map<string, AccountNonce>();

  constructor(private readonly deps: AccountingTrackerDeps) {}

  public start(deployment: RelayDeployment): Promise<void> {
    const { log, pollIntervalMs = DEFAULT_POLL_INTERVAL_MS } = this.deps;
    this.deployment = deployment;
    this.stopping = new AbortController();
    this.running = new RunningPromise(() => this.poll(), log, pollIntervalMs);
    this.running.start();
    return Promise.resolve();
  }

  public async stop(): Promise<void> {
    this.stopping.abort();
    await this.running?.stop();
    await this.trySaveUnpaid();
    this.isCurrent = false;
    this.ledger = undefined;
  }

  /** Reads the new final blocks now, without waiting for the next poll. */
  public async sync(): Promise<void> {
    await this.running?.trigger();
  }

  /** Returns undefined until it knows the first final block. */
  public getSnapshot(): AccountingSnapshot | undefined {
    const { ledger, isCurrent, deps } = this;
    const state = ledger?.getState();
    if (!ledger || !state) {
      return undefined;
    }
    const windows = getKeys(ACCOUNTING_WINDOWS).map((window): AccountingSnapshot['windows'][number] => ({
      window,
      isComplete: isCurrent && !deps.hasOtherProvers && ledger.isComplete(window),
      totals: ledger.getTotals(window),
    }));
    return { asOf: state.cursor.timestamp, windows };
  }

  /** Remembers executions that nothing can pay for any more, and saves them in the background. Never throws. */
  public addUnpaid(executions: AccountNonce[]): void {
    executions.forEach(({ sender, nonce }) => this.unsavedUnpaid.set(`${sender}:${nonce}`, { sender, nonce }));
    if (executions.length > 0) {
      void this.trySaveUnpaid();
    }
  }

  private async trySaveUnpaid(): Promise<void> {
    try {
      await this.saveUnpaid();
    } catch (err) {
      this.deps.log.warn(`Could not save the executions that are not paid, will try again: ${describeError(err)}`);
    }
  }

  private async saveUnpaid(): Promise<void> {
    const { ledger, unsavedUnpaid } = this;
    const unsaved = [...unsavedUnpaid];
    if (ledger && unsaved.length > 0) {
      await ledger.addUnpaid(unsaved.map(([, execution]) => execution));
      unsaved.forEach(([key]) => unsavedUnpaid.delete(key));
    }
  }

  /** Never throws. */
  private async poll(): Promise<void> {
    const { log } = this.deps;
    try {
      const ledger = (this.ledger ??= this.deps.sent.getLedger() ?? (await this.open()));
      await this.deps.sent.flush();
      await this.saveUnpaid();
      await this.readFinalBlocks(ledger);
      this.isCurrent = true;
      this.isFailing = false;
    } catch (err) {
      this.isCurrent = false;
      if (!this.stopping.signal.aborted) {
        const level = this.isFailing ? 'verbose' : 'warn';
        this.isFailing = true;
        log[level](`Could not bring the accounting of the relayer up to date, will try again: ${describeError(err)}`);
      }
    }
  }

  private async open(): Promise<AccountingLedger> {
    const { sent, openDatabase } = this.deps;
    const ledger = new AccountingLedger(await openDatabase(), computeRelayDomain(this.deployment!).toString());
    try {
      await ledger.load();
    } catch (err) {
      await ledger.close();
      throw err;
    }
    sent.attach(ledger);
    return ledger;
  }

  private async readFinalBlocks(ledger: AccountingLedger): Promise<void> {
    const { client, accounts, hasOtherProvers, log } = this.deps;
    const last = toBlockId(await client.getBlock({ blockTag: 'finalized', includeTransactions: false }));
    const previous = await this.checkCursor(ledger);
    if (!previous) {
      const nonces = await Promise.all(
        accounts.map(async sender => ({ sender, nonce: await getTransactionCount(client, sender, last) })),
      );
      log.info(`Starting the accounting of the relayer at L1 block ${last.number}`, { blockNumber: last.number });
      const { timestamp } = last;
      await ledger.advance({ cursor: last, completeSince: timestamp, blocks: [], nonces, reviewedUnpaid: [] });
      return;
    }
    if (last.number < previous.cursor.number) {
      throw new Error(`The last final L1 block is ${last.number}, before block ${previous.cursor.number}`);
    }
    if (last.number === previous.cursor.number) {
      return;
    }

    const { missingSince, stopping } = this;
    const pass = new AccountingPass(this.deps, ledger, previous.cursor, last, missingSince, stopping.signal);
    const { gaps, ...update } = await pass.read();
    if (!(await this.isInL1(last))) {
      throw new Error(`L1 does not have block ${last.hash} any more`);
    }
    const isMissing = gaps.length > 0 || hasOtherProvers;
    await ledger.advance({
      ...update,
      cursor: last,
      completeSince: isMissing ? last.timestamp : previous.completeSince,
    });
    this.missingSince.clear();
    gaps.forEach(({ message, context }) =>
      log.warn(`The accounting of the relayer is not complete: ${message}`, context),
    );
  }

  /** Returns up to where the accounting is, once it is sure that L1 still has that block. */
  private async checkCursor(ledger: AccountingLedger) {
    const { log } = this.deps;
    const state = ledger.getState();
    if (!state || (await this.isInL1(state.cursor))) {
      return state;
    }
    this.isCurrent = false;
    log.error(`L1 does not have block ${state.cursor.hash} any more, although it was final`, { ...state.cursor });
    for await (const { number, hash, timestamp } of ledger.getBlocksInReverse()) {
      if (number <= state.cursor.number && (await this.isInL1({ number, hash, timestamp }))) {
        await ledger.rewind({ number, hash, timestamp });
        return ledger.getState();
      }
    }
    await ledger.reset();
    return undefined;
  }

  private async isInL1({ number, hash }: AccountedBlockId): Promise<boolean> {
    const block = await this.deps.client.getBlock({ blockNumber: BigInt(number), includeTransactions: false });
    return block.hash === hash;
  }
}

/** Reads what the final blocks after one, until another, have of the operator. */
class AccountingPass {
  private readonly blocks = new Map<number, AccountedBlock>();
  private readonly blockIds = new Map<bigint, AccountedBlockId>();
  private readonly prices = new Map<Hex, Promise<bigint | undefined>>();
  private readonly gaps: Gap[] = [];
  /** Something that L1 did not have, and that it could still have later. */
  private unanswered: Error | undefined;
  private readonly rollup: RollupContract;

  constructor(
    private readonly deps: AccountingTrackerDeps,
    private readonly ledger: AccountingLedger,
    private readonly from: AccountedBlockId,
    private readonly to: AccountedBlockId,
    /** When each read that L1 does not answer started to fail, in milliseconds. */
    private readonly missingSince: Map<string, number>,
    private readonly signal: AbortSignal,
  ) {
    this.rollup = new RollupContract(deps.client, deps.rollup.toString());
  }

  /** @throws If something could not be read and has to be tried again. Then nothing of the pass counts. */
  public async read() {
    await this.readEvents();
    const nonces = await this.readTransactions();
    const reviewedUnpaid = await this.reviewUnpaid(nonces);
    if (this.unanswered) {
      throw this.unanswered;
    }
    const blocks = [...this.blocks.values()].sort((a, b) => a.number - b.number);
    return { blocks, nonces, reviewedUnpaid, gaps: this.gaps };
  }

  private async readEvents(): Promise<void> {
    const { payee, proverIds, tracker } = this.deps;
    const payees = uniqueAddresses([payee, ...(await tracker.requests.getPayees())]);
    const provers = uniqueAddresses([...proverIds, ...(await tracker.requests.getProvers())]);
    for (let start = this.from.number + 1; start <= this.to.number; start += MAX_BLOCKS_PER_QUERY) {
      this.signal.throwIfAborted();
      const end = Math.min(start + MAX_BLOCKS_PER_QUERY - 1, this.to.number);
      await this.readEventsBetween(BigInt(start), BigInt(end), payees, provers);
    }
  }

  private async readEventsBetween(fromBlock: bigint, toBlock: bigint, payees: Hex[], provers: Hex[]): Promise<void> {
    const { client, vault, proverIds, ownProverId } = this.deps;
    const filter = { address: vault.toString(), abi: RELAY_VAULT_ABI, strict: true } as const;
    const beneficiary = unique([...payees, ...provers]);
    const getEvents = async <T extends { blockHash: Hex; transactionHash: Hex; logIndex: number }>(
      fetch: (range: { fromBlock: bigint; toBlock: bigint }) => Promise<T[]>,
    ) => {
      const events = await fetchLogsBisectingRange(fromBlock, toBlock, (fromBlock, toBlock) =>
        fetch({ fromBlock, toBlock }),
      );
      return uniqueBy(events, event => `${event.blockHash}:${event.transactionHash}:${event.logIndex}`);
    };
    const [settled, tips, collected] = await Promise.all([
      getEvents(range =>
        client.getContractEvents({ ...filter, ...range, eventName: 'RequestSettled', args: { payee: payees } }),
      ),
      // An empty list would match all of them.
      provers.length > 0
        ? getEvents(range =>
            client.getContractEvents({
              ...filter,
              ...range,
              eventName: 'LatencyTipAccrued',
              args: { prover: provers },
            }),
          )
        : [],
      getEvents(range =>
        client.getContractEvents({ ...filter, ...range, eventName: 'Collected', args: { beneficiary } }),
      ),
    ]);
    for (const { args, blockNumber, blockHash } of settled) {
      const block = await this.getBlockOfEvent(blockNumber, blockHash);
      await this.addEarned(block, blockHash, 'gas_reimbursement', args.gasPayment);
      await this.addEarned(block, blockHash, 'execution_tip', args.netRelayTip);
    }
    for (const { args, blockNumber, blockHash } of tips) {
      await this.addEarned(await this.getBlockOfEvent(blockNumber, blockHash), blockHash, 'latency_tip', args.netTip);
    }
    const formerProvers = tips
      .map(({ args }) => EthAddress.fromString(args.prover))
      .filter(prover => ![...proverIds, ...compactArray([ownProverId])].some(id => id.equals(prover)));
    for (const prover of uniqueAddresses(formerProvers)) {
      this.addGap(`it does not know what the proofs of ${prover} cost, which it was set to collect for before`, {
        prover,
      });
    }
    for (const { args, blockNumber, blockHash } of collected) {
      const block = await this.getBlockOfEvent(blockNumber, blockHash);
      const { aztec, wei } = block.collected;
      block.collected = { aztec: aztec + args.amount, wei: wei + (await this.toWei(args.amount, block, blockHash)) };
    }
  }

  private async addEarned(block: AccountedBlock, hash: Hex, component: EarnedComponent, amount: bigint): Promise<void> {
    const { aztec, wei } = block.earned[component] ?? { aztec: 0n, wei: 0n };
    block.earned[component] = { aztec: aztec + amount, wei: wei + (await this.toWei(amount, block, hash)) };
  }

  /** Returns what an amount was worth in a block, or zero, and a gap, if that is not known. */
  private async toWei(amount: bigint, { number }: AccountedBlock, blockHash: Hex): Promise<bigint> {
    if (amount === 0n) {
      return 0n;
    }
    const readPrice = async () => {
      const price = await this.tryRead(`price:${blockHash}`, async () => {
        const ethPerFeeAsset = await this.rollup.getEthPerFeeAsset({ blockHash });
        return ethPerFeeAsset > 0n ? ethPerFeeAsset : undefined;
      });
      if (price === undefined) {
        this.addGap(`the L1 RPC does not have the price of the fee asset in L1 block ${number}`, { number, blockHash });
      }
      return price;
    };
    const reading = this.prices.get(blockHash) ?? readPrice();
    this.prices.set(blockHash, reading);
    return aztecToWei(amount, (await reading) ?? 0n);
  }

  /** Reads what the transactions of each account cost. Returns the first nonces that are not used yet. */
  private async readTransactions(): Promise<AccountNonce[]> {
    const known = new Map((await this.ledger.getNonces()).map(({ sender, nonce }) => [sender.toString(), nonce]));
    const next: AccountNonce[] = [];
    const { client, accounts } = this.deps;
    for (const sender of accounts) {
      const count = await getTransactionCount(client, sender, this.to);
      const start = known.get(sender.toString()) ?? (await this.getFirstNonce(sender, count));
      await this.readNonces(sender, start, count);
      next.push({ sender, nonce: count });
      known.delete(sender.toString());
    }
    for (const [account, nonce] of known) {
      const left = await this.readFormerAccount({ sender: EthAddress.fromString(account), nonce });
      next.push(...(left ? [left] : []));
    }
    return next;
  }

  /** Follows an account that the node does not use any more while something that it signed can still be mined. */
  private async readFormerAccount({ sender, nonce }: AccountNonce): Promise<AccountNonce | undefined> {
    const lastSent = await this.ledger.getLastSentNonce(sender);
    if (lastSent === undefined || lastSent < nonce) {
      return undefined;
    }
    const count = await getTransactionCount(this.deps.client, sender, this.to);
    // What comes after the transactions of this node is of whoever has the account now.
    await this.readNonces(sender, nonce, Math.min(count, lastSent + 1));
    return count <= lastSent ? { sender, nonce: count } : undefined;
  }

  private async readNonces(sender: EthAddress, start: number, end: number): Promise<void> {
    for (let nonce = start; nonce < end; nonce++) {
      this.signal.throwIfAborted();
      if (!(await this.readTransaction({ sender, nonce }))) {
        this.addGap(
          `it does not know what the transaction of ${sender} with nonce ${nonce} was for, or what it cost. ` +
            'Something else may use the account',
          { account: sender, nonce },
        );
      }
    }
  }

  /** Returns from which nonce to follow an account that the accounting does not have yet. */
  private async getFirstNonce(sender: EthAddress, count: number): Promise<number> {
    const first = await this.tryRead(`nonce:${sender}`, () => getTransactionCount(this.deps.client, sender, this.from));
    if (first === undefined) {
      this.addGap(`the L1 RPC does not have the nonce of ${sender} in L1 block ${this.from.number}`, { sender });
    }
    return first ?? count;
  }

  /** Adds a transaction to its block. Returns false if nobody knows what it was for or what it cost. */
  private async readTransaction(key: AccountNonce): Promise<boolean> {
    const { client } = this.deps;
    const sent = await this.ledger.getSent(key);
    if (sent.length === 0) {
      return false;
    }
    const found = await this.tryRead(`transaction:${key.sender}:${key.nonce}`, async () => {
      for (const transaction of sent) {
        try {
          const receipt = await client.getTransactionReceipt({ hash: transaction.hash });
          if (await this.isInRange(receipt)) {
            return { transaction, receipt };
          }
        } catch (err) {
          if (!getErrorCause(err, TransactionReceiptNotFoundError)) {
            throw err;
          }
        }
      }
      return undefined;
    });
    if (!found) {
      return false;
    }
    const { blockNumber, status, cost } = toL1AttemptOutcome(found.receipt);
    (await this.getBlock(blockNumber)).transactions.push({ ...found.transaction, status, cost });
    return true;
  }

  /** Adds the executions that turned out to be unpaid to the last block. Returns the ones that it looked at. */
  private async reviewUnpaid(nonces: AccountNonce[]): Promise<AccountNonce[]> {
    const candidates = await this.ledger.getUnpaidCandidates();
    const isUsed = ({ sender, nonce }: AccountNonce) =>
      !nonces.some(next => next.sender.equals(sender) && next.nonce <= nonce);
    const used = candidates.filter(isUsed);
    if (used.length > 0) {
      const unpaid: UnpaidExecution[] = [];
      let left = used;
      const review = ({ transactions }: AccountedBlock) => {
        const found = transactions.filter(transaction => left.some(candidate => isSameNonce(candidate, transaction)));
        left = left.filter(candidate => !found.some(transaction => isSameNonce(candidate, transaction)));
        for (const { sender, nonce, type, status, cost } of found) {
          if (type === 'execution' && status === 'success') {
            unpaid.push({ sender, nonce, cost });
          }
        }
      };
      [...this.blocks.values()].forEach(review);
      if (left.length > 0) {
        for await (const block of this.ledger.getBlocksInReverse()) {
          this.signal.throwIfAborted();
          review(block);
          if (left.length === 0) {
            break;
          }
        }
      }
      if (unpaid.length > 0) {
        (await this.getBlock(BigInt(this.to.number))).unpaid = unpaid;
      }
    }
    return used;
  }

  /** @throws If the event is of a block that L1 does not have, as if the RPC mixed two chains. */
  private async getBlockOfEvent(blockNumber: bigint, blockHash: Hex): Promise<AccountedBlock> {
    if (!(await this.isInRange({ blockNumber, blockHash }))) {
      throw new Error(
        `The L1 RPC returned an event of block ${blockHash}, which is not the final block ${blockNumber}`,
      );
    }
    return this.getBlock(blockNumber);
  }

  /** Whether a block is one of the final ones that the pass reads. */
  private async isInRange({ blockNumber, blockHash }: { blockNumber: bigint; blockHash: Hex }): Promise<boolean> {
    return (
      blockNumber > this.from.number &&
      blockNumber <= this.to.number &&
      (await this.getBlockId(blockNumber)).hash === blockHash
    );
  }

  private async getBlock(number: bigint): Promise<AccountedBlock> {
    const id = await this.getBlockId(number);
    const block = this.blocks.get(id.number) ?? {
      ...id,
      earned: {},
      collected: { aztec: 0n, wei: 0n },
      transactions: [],
      unpaid: [],
    };
    this.blocks.set(id.number, block);
    return block;
  }

  private async getBlockId(number: bigint): Promise<AccountedBlockId> {
    if (number === BigInt(this.to.number)) {
      return this.to;
    }
    const id =
      this.blockIds.get(number) ??
      toBlockId(await this.deps.client.getBlock({ blockNumber: number, includeTransactions: false }));
    this.blockIds.set(number, id);
    return id;
  }

  /**
   * Reads something that L1 has to have. Returns undefined if the RPC does not have it, and then the whole pass is tried
   * again later, until the RPC has said so for a long time.
   * @throws If the RPC does not answer.
   */
  private async tryRead<T>(key: string, read: () => Promise<T | undefined>): Promise<T | undefined> {
    const now = this.deps.dateProvider.now();
    let reason = 'the L1 RPC does not have it';
    try {
      const value = await read();
      if (value !== undefined) {
        this.missingSince.delete(key);
        return value;
      }
    } catch (err) {
      if (isTransientL1RpcError(err)) {
        throw err;
      }
      reason = describeError(err);
    }
    const since = this.missingSince.get(key) ?? now;
    this.missingSince.set(key, since);
    if (now - since < GIVE_UP_AFTER_MS) {
      this.unanswered ??= new Error(`Could not read ${key}: ${reason}`);
    }
    return undefined;
  }

  private addGap(message: string, context: object): void {
    this.gaps.push({ message, context });
  }
}

function toBlockId({ number, hash, timestamp }: { number: bigint; hash: Hex; timestamp: bigint }): AccountedBlockId {
  return { number: Number(number), hash, timestamp };
}

function isSameNonce(a: AccountNonce, b: AccountNonce): boolean {
  return a.sender.equals(b.sender) && a.nonce === b.nonce;
}

function uniqueAddresses(addresses: EthAddress[]): Hex[] {
  return unique(addresses.map(address => address.toString()));
}

/** Returns the first nonce of an account that was not used in a block. */
function getTransactionCount(
  client: ViemPublicClient,
  account: EthAddress,
  { number }: AccountedBlockId,
): Promise<number> {
  return client.getTransactionCount({ address: account.toString(), blockNumber: BigInt(number) });
}
