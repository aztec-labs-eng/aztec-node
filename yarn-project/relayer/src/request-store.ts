import { asyncMap } from '@aztec-labs/foundation/async-map';
import { BlockNumber, type CheckpointNumber } from '@aztec-labs/foundation/branded-types';
import { chunk, compactArray, times, unique } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { toArray } from '@aztec-labs/foundation/iterable';
import { jsonParseWithSchema, jsonStringify } from '@aztec-labs/foundation/json-rpc';
import { type Logger, type LoggerBindings, createLogger } from '@aztec-labs/foundation/log';
import { type ZodFor, schemas } from '@aztec-labs/foundation/schemas';
import { serializeToBuffer } from '@aztec-labs/foundation/serialize';
import type { AztecAsyncKVStore, AztecAsyncMap, AztecAsyncSingleton, StoreSize } from '@aztec-labs/kv-store';
import { L2TipsKVStore } from '@aztec-labs/kv-store/stores';
import { createDurableStore } from '@aztec-labs/node-lib/factories';
import {
  type RelayDeployment,
  computeRelayDomain,
  decodeRequestPayload,
  unpackRelayTerms,
} from '@aztec-labs/relay-lib';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import type {
  BlockHash,
  L2Block,
  L2BlockStreamEvent,
  L2BlockStreamLocalDataProvider,
  LocalL2Tips,
} from '@aztec-labs/stdlib/block';
import type { CollectionRun } from '@aztec-labs/stdlib/interfaces/server';
import type { DataStoreConfig } from '@aztec-labs/stdlib/kv-store';
import { Buffer } from 'buffer';
import { z } from 'zod';

import {
  type IncludedRelayRequest,
  type MissingPayload,
  type PayloadState,
  type RelayCandidate,
  type RelayRequest,
  type RelayRequestInclusion,
  StoredRelayRequestSchema,
  isIncluded,
  isProtected,
  toStoredRequest,
} from './request.js';

const REQUEST_STORE_NAME = 'relayer-requests';
const REQUEST_STORE_SCHEMA_VERSION = 1;

/** Requests that a transaction changes, or a query reads, at a time. */
const BATCH_SIZE = 200;

/**
 * What the store can hold. Protected requests count, but are never dropped. If they fill one of the limits by themselves,
 * there is no room for other optional work, such as new executions.
 */
export type RelayRequestLimits = {
  maxRequests: number;
  maxPayloadBytes: number;
};

/** What the store has for another deployment, which the relayer worked with before. */
export type LeftDeployment = {
  deployment: RelayDeployment;
  /** Requests that the relayer had to settle, or whose latency tips it had won or had selected. */
  requests: number;
  /** L2 blocks with latency tips that an earlier version had no room for. */
  blocks: number;
  /** Whether the vault had something for one of its addresses. */
  hasBalance: boolean;
};

const RelayDeploymentSchema: ZodFor<RelayDeployment> = z.object({
  l1ChainId: z.number(),
  rollupVersion: z.number(),
  ledger: AztecAddress.schema,
  vault: schemas.EthAddress,
});

/** What a transaction says about the execution of a request. */
export type CapturedPayload = MissingPayload | { status: 'available'; /** As in the debit call. */ fields: Fr[] };

/** A request found in a transaction of a block. */
export type CapturedRequest = Pick<RelayRequest, 'id' | 'core' | 'messageHash' | 'txHash' | 'anchorTimestamp'> &
  Pick<RelayRequestInclusion, 'txIndexInBlock' | 'messageIndexInTx'> & { payload: CapturedPayload };

/** A request found in a transaction of the mempool. */
export type CapturedPendingRequest = Pick<
  RelayRequest,
  'id' | 'core' | 'messageHash' | 'txHash' | 'anchorTimestamp'
> & {
  payload: CapturedPayload;
};

/** What a change to the store did. */
export type RelayRequestChanges = {
  /** IDs of the requests that it added or updated. */
  updated: Fr[];
  /** IDs of the requests that it removed. */
  removed: Fr[];
};

/** Which requests of the L2 chain to read. An `executable` one has its payload in the store. */
export type RelayRequestFilter = 'all' | 'awaiting-payload' | 'executable';

export type RelayRequestStoreOptions = {
  deployment: RelayDeployment;
  initialBlockHash: BlockHash;
  limits: RelayRequestLimits;
  /** Called after each change is saved. */
  onChange?: (changes: RelayRequestChanges) => void;
  log?: Logger;
};

type ChainEvent<T extends L2BlockStreamEvent['type']> = Extract<L2BlockStreamEvent, { type: T }>;

type IndexKey = [rank: number | string, id: string];

/** Orders the requests for which `getRank` returns something. */
type RequestIndex = {
  /** The value repeats the key, since iterating over the keys only returns the first part of each. */
  map: AztecAsyncMap<IndexKey, IndexKey>;
  getRank: (request: RelayRequest) => number | string | undefined;
};

type Totals = {
  requests: number;
  payloadBytes: number;
  /** Requests that cannot be dropped. */
  retainedRequests: number;
  /** Payloads that cannot be dropped, which are only those of attempted executions. */
  retainedPayloadBytes: number;
};

const EMPTY_TOTALS: Totals = {
  requests: 0,
  payloadBytes: 0,
  retainedRequests: 0,
  retainedPayloadBytes: 0,
};

/** The last collection that the operator asked for, with times in milliseconds. */
export type SavedCollectionRun = { startedAt: number; endedAt?: number; state: CollectionRun['state'] };

/** Whether each request that changed was in the store before the change, and whether it is there after it. */
type ChangedIds = Map<string, { before: boolean; after: boolean }>;

/**
 * Opens the database of the requests in the data directory. Throws if there is one that cannot be read, since it has what
 * is needed to collect what the relayer already earned.
 */
export function openRelayRequestDatabase(
  config: Omit<DataStoreConfig, 'rollupAddress'>,
  bindings?: LoggerBindings,
): Promise<AztecAsyncKVStore> {
  return createDurableStore(
    REQUEST_STORE_NAME,
    REQUEST_STORE_SCHEMA_VERSION,
    'The store of relay requests',
    'the relayer would forget the requests of the blocks that are already final',
    config,
    store => store,
    bindings,
  );
}

/** Returns limits that keep the database below about 2 GB, and below the size at which it stops accepting changes. */
export function getRelayRequestLimits({
  dataStoreMapSizeKb,
}: Pick<DataStoreConfig, 'dataStoreMapSizeKb'>): RelayRequestLimits {
  const quarterBytes = dataStoreMapSizeKb * 256;
  return {
    maxPayloadBytes: Math.min(2 ** 30, quarterBytes),
    // With its indexes, a request takes up to about 8 KB without its payload.
    maxRequests: Math.min(100_000, Math.floor(quarterBytes / 8192)),
  };
}

/**
 * The relay requests of a deployment and the L2 block that they are up to date with, which are always saved together. A
 * change that fails, or that a crash interrupts, leaves both as they were.
 *
 * A request is here while it is in the L2 chain, and after its block is pruned only if it has its payload or the relayer
 * may have executed it. Then:
 * - `forget` removes it, once it is settled for good. Nothing else removes a request that was attempted, or one whose
 *   latency tip was selected for a proof, until the operator did not win it.
 * - Its payload goes earlier, when nobody can execute it any more.
 * - If the store is full, it drops first what is past all its deadlines or no longer in the chain. Then go the requests
 *   with the lowest tips that can still be earned, and the payloads with the lowest relay tip for their size. An attacker
 *   can only push a request out by filling the store with others that lock more in tips.
 * - A latency tip that it drops is given up, also if the operator won it or wins it later.
 * - If what it cannot drop is enough to fill it, `isFull` says so, and there is no room for other optional work.
 */
export class RelayRequestStore implements L2BlockStreamLocalDataProvider {
  private readonly domain: string;
  private readonly limits: RelayRequestLimits;
  private readonly onChange: (changes: RelayRequestChanges) => void;
  private readonly log: Logger;

  /** All the deployments that the database has something for. */
  private readonly deployments: AztecAsyncMap<string, string>; // key: domain, value: RelayDeployment as JSON
  private readonly tips: L2TipsKVStore;
  private readonly requests: AztecAsyncMap<string, string>; // key: request ID, value: StoredRelayRequest as JSON
  private readonly payloads: AztecAsyncMap<string, Uint8Array>; // key: request ID, value: fields of the payload
  private readonly lookupAttempts: AztecAsyncMap<string, number>; // key: request ID
  private readonly totals: AztecAsyncSingleton<Totals>;
  private readonly finalTimestamp: AztecAsyncSingleton<string>; // of the last final L2 block, in seconds
  private readonly startBlock: AztecAsyncSingleton<number>; // L2 block after which it looks for requests
  private readonly payees: AztecAsyncMap<string, boolean>; // key: address
  private readonly provers: AztecAsyncMap<string, boolean>; // key: address
  private readonly collectibleSince: AztecAsyncMap<string, string>; // key: address, value: time in seconds
  private readonly collectionRun: AztecAsyncSingleton<SavedCollectionRun>;

  private readonly byBlock: Record<RelayRequestFilter, RequestIndex>;
  private readonly byDeadline: RequestIndex;
  private readonly byValue: RequestIndex;
  private readonly byPayloadValue: RequestIndex;
  private readonly indexes: RequestIndex[];
  /** Set once the one-time conversion of earlier request rows finishes for this deployment. */
  private readonly requestsConverted: AztecAsyncSingleton<boolean>;

  /** Proofs that earlier versions saved before they sent them, whose latency tips the operator may have won. */
  private readonly earlierProofs: AztecAsyncMap<string, [from: number, to: number, prover: string]>;
  /**
   * L2 blocks with latency tips that earlier versions had no room for. The key is the number of the block, and the value
   * its checkpoint, or a list that starts with it.
   */
  private readonly earlierBlocks: AztecAsyncMap<number, number | [checkpoint: number, ...unknown[]]>[];

  private lastTotals = EMPTY_TOTALS;

  constructor(
    private readonly store: AztecAsyncKVStore,
    private readonly options: RelayRequestStoreOptions,
  ) {
    this.limits = options.limits;
    this.onChange = options.onChange ?? (() => {});
    this.log = options.log ?? createLogger('relayer:request-store');

    // Each deployment has its own requests and its own position in the chain.
    const domain = computeRelayDomain(options.deployment).toString();
    this.domain = domain;
    const openIndex = (name: string, getRank: RequestIndex['getRank']): RequestIndex => ({
      map: store.openMap(`${domain}_${name}`),
      getRank,
    });

    this.deployments = store.openMap('deployments');
    this.tips = new L2TipsKVStore(store, domain, options.initialBlockHash);
    this.requests = store.openMap(`${domain}_requests`);
    this.payloads = store.openMap(`${domain}_payloads`);
    this.lookupAttempts = store.openMap(`${domain}_lookup_attempts`);
    this.totals = store.openSingleton(`${domain}_totals`);
    this.finalTimestamp = store.openSingleton(`${domain}_final_timestamp`);
    this.startBlock = store.openSingleton(`${domain}_start_block`);
    this.payees = store.openMap(`${domain}_payees`);
    this.provers = store.openMap(`${domain}_provers`);
    this.collectibleSince = store.openMap(`${domain}_collectible_since`);
    this.collectionRun = store.openSingleton(`${domain}_collection_run`);
    this.byBlock = {
      all: openIndex('by_block', request => request.inclusion?.blockNumber),
      'awaiting-payload': openIndex('awaiting_payload', ({ payload, inclusion }) =>
        payload.status === 'awaiting' ? inclusion?.blockNumber : undefined,
      ),
      executable: openIndex('executable', ({ payload, inclusion }) =>
        payload.status === 'available' ? inclusion?.blockNumber : undefined,
      ),
    };
    this.byDeadline = openIndex('by_deadline', getNextDeadline);
    this.byValue = openIndex('by_value', getRequestRank);
    this.byPayloadValue = openIndex('by_payload_value', getPayloadRank);
    this.indexes = [...Object.values(this.byBlock), this.byDeadline, this.byValue, this.byPayloadValue];

    this.requestsConverted = store.openSingleton(`${domain}_requests_converted`);
    this.earlierProofs = store.openMap(`${domain}_committed_proofs`);
    this.earlierBlocks = ['incomplete', 'deferred', 'missing'].map(kind => store.openMap(`${domain}_${kind}_blocks`));
  }

  /** Has to be called before anything else, for `isFull` to know what is there. */
  public async load(): Promise<void> {
    await this.deployments.set(this.domain, jsonStringify(this.options.deployment));
    this.lastTotals = await this.getTotals();
    await this.convertEarlierRequests();
    await this.keepTipsOfEarlierProofs();
  }

  /**
   * Returns the other deployments whose vaults may still owe something to the relayer, as of when it last worked with
   * each. Nothing here changes what the database has for them.
   */
  public async findLeftDeployments(): Promise<LeftDeployment[]> {
    const left: LeftDeployment[] = [];
    for (const [domain, value] of await toArray(this.deployments.entriesAsync())) {
      if (domain === this.domain) {
        continue;
      }
      const deployment = jsonParseWithSchema(value, RelayDeploymentSchema);
      const owed = await new RelayRequestStore(this.store, { ...this.options, deployment }).getOwed();
      if (owed.requests > 0 || owed.blocks > 0 || owed.hasBalance) {
        left.push({ deployment, ...owed });
      }
    }
    return left;
  }

  private async getOwed(): Promise<Omit<LeftDeployment, 'deployment'>> {
    let requests = 0;
    for await (const request of this.getAll()) {
      requests += isProtected(request) || request.tipProver ? 1 : 0;
    }
    const blocks = (await this.getEarlierBlocks()).length;
    const balances = await toArray(this.collectibleSince.keysAsync({ limit: 1 }));
    return { requests, blocks, hasBalance: balances.length > 0 };
  }

  /** Whether the requests that cannot be dropped leave no room for other optional work, as of the last change. */
  public get isFull(): boolean {
    return this.getRetainedRatio(this.lastTotals) >= 1;
  }

  /** Whether the store can keep a request that is executed, as of the last change. */
  public hasRoomToExecute(request: Pick<RelayRequest, 'attempted' | 'isTipSelected'>): boolean {
    return this.hasRoomFor(request, this.lastTotals);
  }

  // Following the chain

  public getL2Tips(): Promise<LocalL2Tips> {
    return this.tips.getL2Tips();
  }

  public getL2BlockHash(number: number): Promise<string | undefined> {
    return this.tips.getL2BlockHash(BlockNumber(number));
  }

  /** Returns the L2 block from which to look for requests while the store has no block, if that was saved. */
  public async getStartBlock(): Promise<BlockNumber | undefined> {
    const number = await this.startBlock.getAsync();
    return number === undefined ? undefined : BlockNumber(number);
  }

  public async setStartBlock(number: BlockNumber): Promise<void> {
    await this.startBlock.set(number);
  }

  /** Saves the requests of the next block of the chain. Doing it again changes nothing. */
  public async addBlock(block: L2Block, captured: CapturedRequest[]): Promise<void> {
    const blockHash = (await block.hash()).toString();
    await this.commit(async changes => {
      const finalTimestamp = await this.getFinalTimestamp();
      const canEarlierProofWin = await this.getEarlierProofFilter();
      for (const { txIndexInBlock, messageIndexInTx, payload, ...request } of captured) {
        const inclusion = { ...getBlockPosition(block, blockHash), txIndexInBlock, messageIndexInTx };
        await this.update(
          request.id.toString(),
          current => {
            // Another transaction can refer to other messages with the same request, so its payload is another one. But
            // what closes a request does so for all transactions.
            const next = current?.txHash.equals(request.txHash)
              ? { ...addCaptured(current, { ...request, payload }), inclusion }
              : {
                  ...request,
                  inclusion,
                  payload: current && isClosed(current) ? current.payload : getPayloadState(payload),
                  attempted: current?.attempted ?? false,
                  expired: false,
                };
            const isTipSelected = (current?.isTipSelected ?? false) || canEarlierProofWin({ ...next, inclusion });
            return applyDeadlines({ ...next, isTipSelected }, finalTimestamp);
          },
          changes,
          payload,
        );
      }
      await this.enforceLimits(changes);
      await this.tips.handleBlockStreamEvent({ type: 'blocks-added', blocks: [block] });
    });
  }

  /**
   * Saves what the full transaction of a request says, if it arrived after the block. Does nothing if the request no
   * longer waits for that transaction, such as after a prune.
   */
  public async addPayload(
    id: Fr,
    captured: Pick<CapturedRequest, 'txHash' | 'anchorTimestamp' | 'payload'>,
  ): Promise<void> {
    await this.commit(async changes => {
      await this.update(
        id.toString(),
        current =>
          current?.payload.status === 'awaiting' && current.txHash.equals(captured.txHash)
            ? addCaptured(current, captured)
            : current,
        changes,
        captured.payload,
      );
      await this.enforceLimits(changes);
    });
  }

  /** Saves the last block that is proposed, checkpointed or proven. */
  public async setTip(event: ChainEvent<'chain-proposed' | 'chain-checkpointed' | 'chain-proven'>): Promise<void> {
    await this.tips.handleBlockStreamEvent(event);
  }

  /** Undoes the blocks after the one in the event. */
  public async prune(event: ChainEvent<'chain-pruned'>): Promise<void> {
    // Goes back one block with requests at a time, so that the ones left always match the saved tip.
    let isDone = false;
    while (!isDone) {
      isDone = await this.commit(async changes => {
        while (true) {
          const range = { start: [event.block.number + 1] as [number], reverse: true, limit: 1 };
          const [last] = await toArray(this.byBlock.all.map.valuesAsync(range));
          if (!last) {
            await this.tips.handleBlockStreamEvent(event);
            return true;
          }
          const blockNumber = Number(last[0]);
          for (const id of await this.getIds(this.byBlock.all, { start: [blockNumber] })) {
            const outOfChain = { inclusion: undefined, tipProver: undefined };
            await this.update(id, current => current && { ...current, ...outOfChain }, changes);
          }
          const previous = BlockNumber(blockNumber - 1);
          const hash = previous > event.block.number ? await this.tips.getL2BlockHash(previous) : undefined;
          if (hash) {
            // The other tips in the event are of the new chain. With their hashes saved before the prune is complete, the
            // stream would take the old blocks below them for blocks of the new chain, and not prune them any more.
            const { checkpointed, proven } = await this.tips.getL2Tips();
            await this.tips.handleBlockStreamEvent({
              type: 'chain-pruned',
              block: { number: previous, hash },
              checkpointed,
              proven,
            });
            return false;
          }
        }
      });
    }
  }

  /**
   * Saves the last final block, and gives up on the payloads that no longer matter or that will not arrive: the pool
   * deletes the transactions of final blocks. Look for the ones that still wait in the pool before calling this.
   * @param timestamp - The one of the block, in seconds. The L1 block that proposed it is final and not earlier, so
   * nothing can still happen on L1 before this time.
   */
  public async finalize(event: ChainEvent<'chain-finalized'>, timestamp: bigint): Promise<void> {
    // Saved first, so that no request that arrives from now on misses it.
    await this.finalTimestamp.set(timestamp.toString());
    await this.updateUpTo(this.byBlock['awaiting-payload'], event.block.number + 1, current => ({
      ...current,
      payload: { status: 'unavailable', reason: 'not-seen' },
    }));
    await this.updateUpTo(this.byDeadline, Number(timestamp), current => applyDeadlines(current, timestamp));
    // The blocks that these proofs include are saved, with their marks, and cannot change.
    for (const [key, [, to]] of await toArray(this.earlierProofs.entriesAsync())) {
      if (to <= event.checkpoint.number) {
        await this.earlierProofs.delete(key);
      }
    }
    await this.tips.handleBlockStreamEvent(event);
  }

  // Outcomes

  /**
   * Keeps a request until it is forgotten, even if the store is full or its block is pruned. Call it before execution.
   * @param opts.needsRoom - Does nothing if what the store cannot drop leaves no room for it.
   * @returns The request as it is now, or undefined if it is no longer here or there is no room. Do not execute it if it
   * is not included any more, or if its payload is not available.
   */
  public retain(id: Fr, { needsRoom = false } = {}): Promise<RelayRequest | undefined> {
    return this.commit(async changes =>
      needsRoom && !(await this.canRetain(id)) ? undefined : await this.setAttempted(id, true, changes),
    );
  }

  /**
   * Does the same for a request whose transaction is still in the mempool, which is saved as if its block had been
   * pruned. Whoever settles it needs that once a block has it, also after a restart.
   * @returns The request as it is now, or undefined if the store is full of requests like this and it is not one of
   * them yet. Do not execute it if a block has it already, or if its payload is not available.
   */
  public retainPending({ payload, ...request }: CapturedPendingRequest): Promise<RelayRequest | undefined> {
    return this.commit(async changes => {
      if (!(await this.canRetain(request.id))) {
        return undefined;
      }
      const finalTimestamp = await this.getFinalTimestamp();
      const retained = await this.update(
        request.id.toString(),
        current => {
          if (current && (current.inclusion || isClosed(current))) {
            return current;
          }
          const isTipSelected = current?.isTipSelected ?? false;
          const next = {
            ...request,
            payload: getPayloadState(payload),
            attempted: true,
            isTipSelected,
            expired: false,
          };
          return applyDeadlines(next, finalTimestamp);
        },
        changes,
        payload,
      );
      await this.enforceLimits(changes);
      return retained;
    });
  }

  /** Undoes `retain`, once it is certain that the relayer did not execute the request. A selected tip stays. */
  public async release(id: Fr): Promise<void> {
    await this.commit(async changes => {
      await this.setAttempted(id, false, changes);
      await this.enforceLimits(changes);
    });
  }

  /**
   * Keeps some requests because their latency tips justify a proof that the prover does not have to make, until a final L1
   * block says who won them. Call it before anything is spent on the proof. Doing it again changes nothing.
   * @returns The IDs of those that it did not keep for that yet, or undefined if one of them is no longer here or in that
   * checkpoint. Then it changes nothing, and the proof has to be chosen again.
   */
  public selectTips(tips: { id: Fr; checkpoint: CheckpointNumber }[]): Promise<Fr[] | undefined> {
    return this.commit(async changes => {
      const requests = await asyncMap(tips, ({ id }) => this.get(id));
      if (requests.some((request, i) => request?.inclusion?.checkpointNumber !== tips[i].checkpoint)) {
        return undefined;
      }
      const added = compactArray(requests).filter(({ isTipSelected }) => !isTipSelected);
      for (const { id } of added) {
        await this.update(id.toString(), current => current && { ...current, isTipSelected: true }, changes);
      }
      return added.map(({ id }) => id);
    });
  }

  /** Undoes `selectTips` for the requests that it returned, once it is certain that nothing was spent on the proof. */
  public async unselectTips(ids: Fr[]): Promise<void> {
    await this.updateMany(ids, current => ({ ...current, isTipSelected: false }));
  }

  /** Saves who won the latency tips of some requests in a final block: a prover of the operator, or nobody of it. */
  public async setTipProver(ids: Fr[], tipProver: EthAddress | undefined): Promise<void> {
    await this.updateMany(ids, current => ({
      ...current,
      tipProver,
      isTipSelected: tipProver !== undefined && current.isTipSelected,
    }));
  }

  /**
   * Counts one more try to get arguments for a request from a server. Call it before the try, so that a crash cannot give
   * more of them. Only removing the request, or closing its execution, resets the count.
   * @returns The number of tries with this one, or undefined if there were as many as the limit or the request is gone.
   */
  public recordLookupAttempt(id: Fr, limit: number): Promise<number | undefined> {
    const key = id.toString();
    return this.store.transactionAsync(async () => {
      const attempts = (await this.lookupAttempts.getAsync(key)) ?? 0;
      if (attempts >= limit || !(await this.requests.hasAsync(key))) {
        return undefined;
      }
      await this.lookupAttempts.set(key, attempts + 1);
      return attempts + 1;
    });
  }

  /** Drops the payloads of requests that nobody can execute any more, such as those with a final receipt on L1. */
  public async closeExecution(ids: Fr[]): Promise<void> {
    await this.updateMany(ids, current => ({ ...current, payload: closePayload(current.payload) }));
  }

  /** Removes requests. Only for those that are settled in a final L1 block, whether they were paid or returned. */
  public async forget(ids: Fr[]): Promise<void> {
    await this.updateMany(ids, () => undefined);
  }

  // Queries

  public get(id: Fr): Promise<RelayRequest | undefined> {
    return this.read(id.toString());
  }

  /** Returns a request with its payload, or undefined if it cannot be executed or is not in the L2 chain. */
  public getExecutable(id: Fr): Promise<RelayCandidate | undefined> {
    return this.store.readOnlyTransaction(async () => {
      const request = await this.read(id.toString());
      const bytes = request && (await this.payloads.getAsync(id.toString()));
      if (!bytes || !isIncluded(request)) {
        return undefined;
      }
      const payload = decodeRequestPayload(request.core, bytesToFields(bytes));
      return payload && { request, payload };
    });
  }

  /**
   * Iterates over the requests of the L2 chain in the order of their blocks. Reads them in batches, so it can miss what
   * changes in the meantime.
   */
  public async *getRequests(
    filter: RelayRequestFilter = 'all',
    range: { from?: BlockNumber; to?: BlockNumber } = {},
  ): AsyncIterableIterator<IncludedRelayRequest> {
    const { map } = this.byBlock[filter];
    let start: [number] | IndexKey = [range.from ?? 0];
    const end: [number] | undefined = range.to === undefined ? undefined : [range.to + 1];
    while (true) {
      const { last, batch } = await this.store.readOnlyTransaction(async () => {
        const keys = await toArray(map.valuesAsync({ start, end, limit: BATCH_SIZE }));
        const ids = keys.map(([, id]) => id);
        const values = await this.requests.getManyAsync(ids);
        const batch = compactArray(values.map((value, i) => parseRequest(ids[i], value))).filter(isIncluded);
        return { last: keys.length === BATCH_SIZE ? keys.at(-1) : undefined, batch };
      });
      yield* batch;
      if (!last) {
        return;
      }
      // The first key after the last one, since IDs have the same length.
      start = [last[0], `${last[1]}0`];
    }
  }

  /**
   * Iterates over all the requests, in no particular order, including those that the relayer has to settle but are not in
   * the L2 chain now. Reads them in batches, so it can miss what changes in the meantime.
   */
  public async *getAll(): AsyncIterableIterator<RelayRequest> {
    let start: string | undefined;
    while (true) {
      const entries = await toArray(this.requests.entriesAsync({ start, limit: BATCH_SIZE }));
      yield* compactArray(entries.map(([id, value]) => parseRequest(id, value)));
      const last = entries.at(-1);
      if (!last || entries.length < BATCH_SIZE) {
        return;
      }
      // The first key after the last one, since IDs have the same length.
      start = `${last[0]}0`;
    }
  }

  /** Returns how much the store has of this deployment, and the size of the whole database. */
  public async getSize(): Promise<Totals & { retainedRatio: number; database: StoreSize }> {
    const [totals, database] = await Promise.all([this.getTotals(), this.store.estimateSize()]);
    return { ...totals, retainedRatio: this.getRetainedRatio(totals), database };
  }

  /** Returns the time of the last final L2 block, in seconds, or zero if there is none. */
  public async getFinalTimestamp(): Promise<bigint> {
    return BigInt((await this.finalTimestamp.getAsync()) ?? 0);
  }

  // Beneficiaries

  /** Remembers an address that executions of this relayer pay, since it is still owed for them if the operator sets another. */
  public async addPayee(payee: EthAddress): Promise<void> {
    await this.payees.set(payee.toString(), true);
  }

  /** Returns all the addresses that executions of this relayer have paid. */
  public async getPayees(): Promise<EthAddress[]> {
    return (await toArray(this.payees.keysAsync())).map(EthAddress.fromString);
  }

  /** Remembers a prover of the operator, whose tips are still owed to it if the operator changes its provers. */
  public async addProver(prover: EthAddress): Promise<void> {
    await this.provers.set(prover.toString(), true);
  }

  /** Returns all the provers that the operator has had. */
  public async getProvers(): Promise<EthAddress[]> {
    return (await toArray(this.provers.keysAsync())).map(EthAddress.fromString);
  }

  /** Returns since when the vault has something for an address, in seconds, if that was saved. */
  public async getCollectibleSince(beneficiary: EthAddress): Promise<bigint | undefined> {
    const since = await this.collectibleSince.getAsync(beneficiary.toString());
    return since === undefined ? undefined : BigInt(since);
  }

  /** @param since - In seconds, or undefined once the vault has nothing for the address. */
  public async setCollectibleSince(beneficiary: EthAddress, since: bigint | undefined): Promise<void> {
    const key = beneficiary.toString();
    await (since === undefined ? this.collectibleSince.delete(key) : this.collectibleSince.set(key, since.toString()));
  }

  // Collections that the operator asks for

  /** Returns the last one, which may not have ended if the process stopped. */
  public getCollectionRun(): Promise<SavedCollectionRun | undefined> {
    return this.collectionRun.getAsync();
  }

  public async setCollectionRun(run: SavedCollectionRun): Promise<void> {
    await this.collectionRun.set(run);
  }

  // What earlier versions saved

  /**
   * Writes the requests of an earlier version as this one does, with the mark that they get when they are read. Marks
   * the deployment done only after the final batch commits, so an interrupted conversion repeats safely on the next
   * start. Requests written later by an older binary still fall back in {@link StoredRelayRequestSchema} on read.
   */
  private async convertEarlierRequests(): Promise<void> {
    if (await this.requestsConverted.getAsync()) {
      return;
    }
    let start: string | undefined;
    do {
      start = await this.store.transactionAsync(async () => {
        const entries = await toArray(this.requests.entriesAsync({ start, limit: BATCH_SIZE }));
        for (const [id, value] of entries) {
          if (!value.includes('"isTipSelected"')) {
            await this.requests.set(id, serializeRequest(parseRequest(id, value)!));
          }
        }
        if (entries.length < BATCH_SIZE) {
          await this.requestsConverted.set(true);
          return undefined;
        }
        // The first key after the last one, since IDs have the same length.
        return `${entries.at(-1)![0]}0`;
      });
    } while (start);
  }

  /**
   * Keeps the latency tips of the proofs that an earlier version may have sent, which did not save the ones it chose.
   * Those in blocks that are read later get their mark then, so the proofs stay until all of their blocks are final.
   */
  private async keepTipsOfEarlierProofs(): Promise<void> {
    const canWin = await this.getEarlierProofFilter();
    if ((await this.earlierProofs.sizeAsync()) > 0) {
      for await (const request of this.getRequests()) {
        if (canWin(request)) {
          await this.selectTips([{ id: request.id, checkpoint: request.inclusion.checkpointNumber }]);
        }
      }
    }
  }

  /** Returns a function that says whether one of those proofs can win the latency tip of a request. */
  private async getEarlierProofFilter(): Promise<
    (request: Pick<IncludedRelayRequest, 'core' | 'inclusion'>) => boolean
  > {
    const ranges = await toArray(this.earlierProofs.valuesAsync());
    return ({ core, inclusion: { checkpointNumber } }) =>
      ranges.some(([from, to]) => from <= checkpointNumber && checkpointNumber <= to) &&
      unpackRelayTerms(core).latencyTip > 0n;
  }

  /** Returns the L2 blocks with latency tips that an earlier version had no room for, and that are still not read again. */
  public async getEarlierBlocks(): Promise<BlockNumber[]> {
    const numbers = await asyncMap(this.earlierBlocks, map => toArray(map.keysAsync()));
    return unique(numbers.flat())
      .sort((a, b) => a - b)
      .map(number => BlockNumber(number));
  }

  /**
   * Keeps all the latency tips of one of those blocks until a final L1 block says who won them, and forgets the block.
   * @param tips - The requests of the block with a latency tip. Ignored if a reorg replaced the block since.
   */
  public async restoreEarlierBlock(block: L2Block, tips: CapturedRequest[]): Promise<void> {
    const blockHash = (await block.hash()).toString();
    await this.commit(async changes => {
      const finalTimestamp = await this.getFinalTimestamp();
      const saved = compactArray(await asyncMap(this.earlierBlocks, map => map.getAsync(block.number)));
      const [checkpoint] = saved.flat();
      const currentHash = await this.tips.getL2BlockHash(block.number);
      const isSame = checkpoint === block.checkpointNumber && (currentHash ?? blockHash) === blockHash;
      for (const { txIndexInBlock, messageIndexInTx, payload, ...request } of isSame ? tips : []) {
        const found: RelayRequest = {
          ...request,
          inclusion: { ...getBlockPosition(block, blockHash), txIndexInBlock, messageIndexInTx },
          payload: payload.status === 'none' ? payload : { status: 'unavailable', reason: 'dropped' },
          attempted: false,
          isTipSelected: true,
          expired: false,
        };
        await this.update(
          request.id.toString(),
          current => applyDeadlines(current ? { ...current, isTipSelected: true } : found, finalTimestamp),
          changes,
        );
      }
      await this.enforceLimits(changes);
      for (const map of this.earlierBlocks) {
        await map.delete(block.number);
      }
    });
  }

  /** Runs a change in a transaction, and reports it once it is saved. */
  private async commit<T>(change: (changes: ChangedIds) => Promise<T>): Promise<T> {
    const changes: ChangedIds = new Map();
    const [result, totals] = await this.store.transactionAsync(
      async () => [await change(changes), await this.getTotals()] as const,
    );
    this.lastTotals = totals;
    const updated = [...changes].filter(([, { after }]) => after).map(([id]) => Fr.fromString(id));
    const removed = [...changes].filter(([, { before, after }]) => before && !after).map(([id]) => Fr.fromString(id));
    if (updated.length > 0 || removed.length > 0) {
      this.report({ updated, removed });
    }
    return result;
  }

  private report(changes: RelayRequestChanges): void {
    try {
      this.onChange(changes);
    } catch (err) {
      this.log.error('Error handling a change of the relay requests', err);
    }
  }

  /**
   * Replaces a request, and everything that depends on it. All changes to requests go through here.
   * @param change - Returns the new request, undefined to remove it, or the same one to leave it as it is.
   * @param captured - Where to take the payload from if the request did not have one.
   */
  private async update(
    id: string,
    change: (current: RelayRequest | undefined) => RelayRequest | undefined,
    changes: ChangedIds,
    captured?: CapturedPayload,
  ): Promise<RelayRequest | undefined> {
    const current = await this.read(id);
    const changed = change(current);
    if (changed === current) {
      return current;
    }
    const isNeeded = changed && (changed.inclusion || isProtected(changed) || changed.payload.status === 'available');
    const next = isNeeded ? changed : undefined;
    const isSame = next ? current && serializeRequest(current) === serializeRequest(next) : !current;
    if (isSame) {
      return current;
    }

    if (next) {
      await this.requests.set(id, serializeRequest(next));
    } else {
      await this.requests.delete(id);
    }
    if (!next || isClosed(next)) {
      await this.lookupAttempts.delete(id);
    }

    if (next?.payload.status !== 'available') {
      await this.payloads.delete(id);
    } else if (next.payload !== current?.payload && captured?.status === 'available') {
      await this.payloads.set(id, serializeToBuffer(captured.fields));
    }

    for (const { map, getRank } of this.indexes) {
      const [oldRank, newRank] = [current && getRank(current), next && getRank(next)];
      if (oldRank === newRank) {
        continue;
      }
      if (oldRank !== undefined) {
        await map.delete([oldRank, id]);
      }
      if (newRank !== undefined) {
        await map.set([newRank, id], [newRank, id]);
      }
    }

    const totals = await this.getTotals();
    await this.totals.set({
      requests: totals.requests + (next ? 1 : 0) - (current ? 1 : 0),
      payloadBytes: totals.payloadBytes + getPayloadSize(next) - getPayloadSize(current),
      retainedRequests:
        totals.retainedRequests + (next && isProtected(next) ? 1 : 0) - (current && isProtected(current) ? 1 : 0),
      retainedPayloadBytes:
        totals.retainedPayloadBytes +
        (next?.attempted ? getPayloadSize(next) : 0) -
        (current?.attempted ? getPayloadSize(current) : 0),
    });

    changes.set(id, { before: changes.get(id)?.before ?? current !== undefined, after: next !== undefined });
    return next;
  }

  private async updateMany(ids: Fr[], change: (current: RelayRequest) => RelayRequest | undefined): Promise<void> {
    for (const batch of chunk(ids, BATCH_SIZE)) {
      await this.commit(async changes => {
        for (const id of batch) {
          await this.update(id.toString(), current => current && change(current), changes);
        }
        await this.enforceLimits(changes);
      });
    }
  }

  /** Changes all requests with a lower rank, in batches. The change has to take them out of that range. */
  private async updateUpTo(
    index: RequestIndex,
    endRank: number,
    change: (current: RelayRequest) => RelayRequest,
  ): Promise<void> {
    let count: number;
    do {
      count = await this.commit(async changes => {
        const ids = await this.getIds(index, { end: [endRank], limit: BATCH_SIZE });
        for (const id of ids) {
          await this.update(id, current => current && change(current), changes);
        }
        return ids.length;
      });
    } while (count === BATCH_SIZE);
  }

  private setAttempted(id: Fr, attempted: boolean, changes: ChangedIds): Promise<RelayRequest | undefined> {
    return this.update(
      id.toString(),
      current => (!current || current.attempted === attempted ? current : { ...current, attempted }),
      changes,
    );
  }

  /** Drops what the store has no room for. */
  private async enforceLimits(changes: ChangedIds): Promise<void> {
    const { maxPayloadBytes, maxRequests } = this.limits;

    // Requests go first, so that one that does not stay does not push out the payload of another.
    const excess = (await this.getTotals()).requests - maxRequests;
    const ids = excess > 0 ? await this.getIds(this.byValue, { limit: excess }) : [];
    for (const id of ids) {
      await this.update(id, () => undefined, changes);
    }

    const payload: PayloadState = { status: 'unavailable', reason: 'dropped' };
    let payloadCount = 0;
    while ((await this.getTotals()).payloadBytes > maxPayloadBytes) {
      const ids = await this.getIds(this.byPayloadValue, { limit: BATCH_SIZE });
      if (ids.length === 0) {
        break;
      }
      for (const id of ids) {
        if ((await this.getTotals()).payloadBytes <= maxPayloadBytes) {
          break;
        }
        await this.update(id, current => current && { ...current, payload }, changes);
        payloadCount++;
      }
    }

    if (payloadCount > 0 || ids.length > 0) {
      this.log.warn('The store of relay requests is full, so it dropped the least valuable ones', {
        droppedPayloads: payloadCount,
        droppedRequests: ids.length,
        ...this.limits,
      });
    }
  }

  private async getIds(
    { map }: RequestIndex,
    range: { start?: [number]; end?: [number]; limit?: number },
  ): Promise<string[]> {
    return (await toArray(map.valuesAsync(range))).map(([, id]) => id);
  }

  private async read(id: string): Promise<RelayRequest | undefined> {
    return parseRequest(id, await this.requests.getAsync(id));
  }

  private async getTotals(): Promise<Totals> {
    return (await this.totals.getAsync()) ?? EMPTY_TOTALS;
  }

  private async canRetain(id: Fr): Promise<boolean> {
    return this.hasRoomFor((await this.get(id)) ?? { attempted: false, isTipSelected: false }, await this.getTotals());
  }

  /** Whether a request can be retained. A selected one takes no more room than it already does, except for its payload. */
  private hasRoomFor(request: Pick<RelayRequest, 'attempted' | 'isTipSelected'>, totals: Totals): boolean {
    const { maxPayloadBytes } = this.limits;
    return (
      request.attempted ||
      this.getRetainedRatio(totals) < 1 ||
      (request.isTipSelected && totals.retainedPayloadBytes < maxPayloadBytes)
    );
  }

  /** Returns how much of the limit that is closest is taken by what cannot be dropped. From 1 on, there is no room. */
  private getRetainedRatio({ retainedRequests, retainedPayloadBytes }: Totals): number {
    const { maxRequests, maxPayloadBytes } = this.limits;
    return Math.max(retainedRequests / maxRequests, retainedPayloadBytes / maxPayloadBytes);
  }
}

function getBlockPosition(block: L2Block, blockHash: string) {
  return {
    blockNumber: block.number,
    blockHash,
    blockTimestamp: block.timestamp,
    checkpointNumber: block.checkpointNumber,
    indexWithinCheckpoint: block.indexWithinCheckpoint,
  };
}

function parseRequest(id: string, value: string | undefined): RelayRequest | undefined {
  if (value === undefined) {
    return undefined;
  }
  try {
    return { id: Fr.fromString(id), ...jsonParseWithSchema(value, StoredRelayRequestSchema) };
  } catch (err) {
    throw new Error(`Cannot read relay request ${id} from the store`, { cause: err });
  }
}

function serializeRequest(request: RelayRequest): string {
  return jsonStringify(toStoredRequest(request));
}

function bytesToFields(bytes: Uint8Array): Fr[] {
  const buffer = Buffer.from(bytes);
  const size = Fr.SIZE_IN_BYTES;
  return times(buffer.length / size, i => Fr.fromBuffer(buffer.subarray(i * size, (i + 1) * size)));
}

function getPayloadState(payload: CapturedPayload): PayloadState {
  return payload.status === 'available'
    ? { status: 'available', size: payload.fields.length * Fr.SIZE_IN_BYTES }
    : payload;
}

function getPayloadSize(request: RelayRequest | undefined): number {
  return request?.payload.status === 'available' ? request.payload.size : 0;
}

/** Adds what a transaction says about a request to what was known from the same transaction. */
function addCaptured(
  current: RelayRequest,
  { anchorTimestamp, payload }: Pick<CapturedRequest, 'anchorTimestamp' | 'payload'>,
): RelayRequest {
  const canChange =
    current.payload.status === 'awaiting' ||
    (current.payload.status === 'unavailable' && ['not-seen', 'dropped'].includes(current.payload.reason));
  return {
    ...current,
    anchorTimestamp: current.anchorTimestamp ?? anchorTimestamp,
    payload: canChange ? getPayloadState(payload) : current.payload,
  };
}

function isClosed({ payload }: RelayRequest): boolean {
  return payload.status === 'unavailable' && payload.reason === 'closed';
}

function closePayload(payload: PayloadState): PayloadState {
  return payload.status === 'awaiting' || payload.status === 'available'
    ? { status: 'unavailable', reason: 'closed' }
    : payload;
}

/** Closes what can no longer happen on L1 once all its blocks before a time are final. Deadlines are inclusive. */
function applyDeadlines(request: RelayRequest, finalTimestamp: bigint): RelayRequest {
  const { deadline, latencyDeadline } = unpackRelayTerms(request.core);
  return {
    ...request,
    payload: deadline < finalTimestamp ? closePayload(request.payload) : request.payload,
    expired: deadline < finalTimestamp && latencyDeadline < finalTimestamp,
  };
}

/** Returns the next deadline after which something about the request changes. */
function getNextDeadline({ core, payload, expired }: RelayRequest): number | undefined {
  const { deadline, latencyDeadline } = unpackRelayTerms(core);
  if (payload.status === 'awaiting' || payload.status === 'available') {
    return Number(deadline);
  }
  return expired ? undefined : Math.max(Number(deadline), Number(latencyDeadline));
}

/** Orders the requests that can be dropped. The first ones go first. */
function getRequestRank(request: RelayRequest): string | undefined {
  const { core, payload, inclusion, expired, tipProver } = request;
  if (isProtected(request)) {
    return undefined;
  }
  const { relayTip, latencyTip } = unpackRelayTerms(core);
  // The vault still owes a tip that the operator won, whatever its deadline.
  const canPay = inclusion && (!expired || tipProver);
  return `${canPay ? 1 : 0}${toSortable(latencyTip + (isExecutable({ payload }) ? relayTip : 0n))}`;
}

function isExecutable({ payload }: Pick<RelayRequest, 'payload'>): boolean {
  return payload.status === 'available' || payload.status === 'awaiting';
}

/** Orders the payloads that can be dropped. The first ones go first. */
function getPayloadRank({ core, payload, inclusion, attempted }: RelayRequest): string | undefined {
  if (payload.status !== 'available' || attempted) {
    return undefined;
  }
  const tipPerByte = (unpackRelayTerms(core).relayTip << 32n) / BigInt(Math.max(payload.size, 1));
  return `${inclusion ? 1 : 0}${toSortable(tipPerByte)}`;
}

/** Writes a value of up to 128 bits so that its text has the same order. */
function toSortable(value: bigint): string {
  return value.toString(16).padStart(32, '0');
}
