import type { BlockNumber } from '@aztec-labs/foundation/branded-types';
import { unique } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { AbortError } from '@aztec-labs/foundation/error';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type Logger, createLogger } from '@aztec-labs/foundation/log';
import { DateProvider } from '@aztec-labs/foundation/timer';
import type { AztecAsyncKVStore } from '@aztec-labs/kv-store';
import { type IssuedRelayRequest, type RelayDeployment, unpackRelayTerms } from '@aztec-labs/relay-lib';
import {
  BlockHash,
  EventDrivenL2BlockStream,
  type L2Block,
  type L2BlockId,
  type L2BlockSource,
  type L2BlockStreamEvent,
  type L2BlockStreamEventHandler,
  type L2BlockStreamLocalDataProvider,
} from '@aztec-labs/stdlib/block';
import type { Tx, TxEffect, TxHash } from '@aztec-labs/stdlib/tx';
import { type TelemetryClient, getTelemetryClient } from '@aztec-labs/telemetry-client';

import { describeError } from './errors.js';
import { RequestTrackerMetrics } from './metrics.js';
import type { RelayerComponent, RelayerComponentHealth } from './relayer-service.js';
import { capturePayloadFields, findRequests, getPayloadWithoutTx, indexTransactionDebits } from './request-capture.js';
import {
  type CapturedPayload,
  type CapturedRequest,
  type RelayRequestChanges,
  type RelayRequestLimits,
  RelayRequestStore,
} from './request-store.js';
import type { IncludedRelayRequest } from './request.js';

/** How many blocks are in memory at a time while it catches up. */
const BLOCK_BATCH_SIZE = 1;
/** Payloads of a block to save together with it, in bytes. The rest are saved right after it, one by one. */
const DEFAULT_MAX_PAYLOAD_BYTES_PER_BLOCK = 8 * 1024 * 1024;
/** Requests whose transaction to look for after each block. The next blocks look for the rest. */
const DEFAULT_MAX_RETRIES_PER_PASS = 2000;
/** Transactions to look for in one query to the pool. */
const POOL_QUERY_SIZE = 200;
const DEFAULT_POLL_INTERVAL_MS = 1000;
const DEFAULT_RETRY_DELAY_MS = 10_000;
/** Each try reads whole blocks, and warns about each one that is not there. */
const EARLIER_TIPS_RETRY_DELAY_MS = 600_000;

/** Where to get full transactions from. They are only there until some time after their block is final. */
export interface FullTxSource {
  /** Returns a transaction if the node has it. */
  getTxByHashFromPool(txHash: TxHash, opts?: { includeProof?: boolean }): Promise<Tx | undefined>;
  /** Returns whether the node has each of the transactions. */
  hasTxsInPool(txHashes: TxHash[]): Promise<boolean[]>;
}

export type RelayRequestTrackerDeps = {
  blockSource: L2BlockSource;
  txSource: FullTxSource;
  /** Stays open when the tracker stops. */
  database: AztecAsyncKVStore;
  limits: RelayRequestLimits;
  /** Who gets what the relayer and the prover of the operator earn. Remembered, since it can change before they do. */
  payee: EthAddress;
  proverIds: EthAddress[];
  /** Called after each change to the requests is saved. */
  onChange?: (changes: RelayRequestChanges) => void;
  telemetry?: TelemetryClient;
  dateProvider?: DateProvider;
  log?: Logger;
  pollIntervalMs?: number;
  /** How long to wait after an error before trying again. */
  retryDelayMs?: number;
  maxPayloadBytesPerBlock?: number;
  maxRetriesPerPass?: number;
};

/** What exists while the tracker runs. */
type OpenTracker = { store: RelayRequestStore; stream: EventDrivenL2BlockStream; deployment: RelayDeployment };

/**
 * Follows the L2 chain and keeps the relay requests that it has in a {@link RelayRequestStore}. It starts at the last final
 * block, and later goes on from the last block that it saved.
 *
 * A request comes from the effects of its transaction in a block, and its payload from the full transaction in the pool of
 * the node. If that is not there yet, it looks for it again after each new block, until the block of the request is final.
 *
 * Everything in a transaction can come from an attacker, so nothing in it is an error here: a request that cannot be read
 * is left out, and one with a bad payload is saved without it. If it cannot save a block, it stays at the one before,
 * reports the error in its health, and tries again later. The rest of the node does not wait for it.
 */
export class RelayRequestTracker implements RelayerComponent, L2BlockStreamEventHandler {
  public readonly name = 'request-tracker';

  private readonly dateProvider: DateProvider;
  private readonly log: Logger;
  private readonly metrics: RequestTrackerMetrics;

  private open: OpenTracker | undefined;
  /** Closes what `start` opened, in reverse. */
  private resources = new AsyncDisposableStack();
  private starting: Promise<void> | undefined;
  private isStopping = false;

  /** Set from an error until a whole pass of the stream works. */
  private failure: { retryAt: number; isRetrying: boolean } | undefined;
  /** Set while the store has no room for new executions. */
  private fullError: RelayerComponentHealth['lastError'];
  private lastError: RelayerComponentHealth['lastError'];
  /** Block at which to continue looking for full transactions. */
  private nextRetryBlock: BlockNumber | undefined;
  /** When to read again the blocks that an earlier version had no room for. */
  private earlierTipsCheckAt = 0;

  constructor(private readonly deps: RelayRequestTrackerDeps) {
    this.dateProvider = deps.dateProvider ?? new DateProvider();
    this.log = deps.log ?? createLogger('relayer:request-tracker');
    this.metrics = new RequestTrackerMetrics(
      deps.telemetry ?? getTelemetryClient(),
      () => this.open?.store.getSize() ?? Promise.resolve(undefined),
    );
  }

  public async start(deployment: RelayDeployment): Promise<void> {
    this.isStopping = false;
    this.failure = undefined;
    this.fullError = undefined;
    this.nextRetryBlock = undefined;
    this.resources = new AsyncDisposableStack();
    this.starting = this.openTracker(deployment);
    await this.starting;
  }

  public async stop(): Promise<void> {
    this.isStopping = true;
    // What it opens has to be closed too.
    await this.starting?.catch(() => {});
    this.open = undefined;
    await this.resources.disposeAsync();
  }

  public getHealth(): RelayerComponentHealth {
    if (this.fullError && !this.failure) {
      return { isWorking: false, lastError: this.fullError };
    }
    return { isWorking: this.failure === undefined, lastError: this.lastError };
  }

  /** The requests found so far. Throws if the tracker is not running. */
  public get requests(): RelayRequestStore {
    return this.getOpen().store;
  }

  /** Goes through what is new in the chain now, without waiting for the next poll. */
  public async sync(): Promise<void> {
    await this.getOpen().stream.sync();
  }

  /** Only for the block stream. */
  public async handleBlockStreamEvent(event: L2BlockStreamEvent): Promise<void> {
    await this.attempt(() => this.handleEvent(event));
  }

  private async openTracker(deployment: RelayDeployment): Promise<void> {
    const { blockSource, database, limits, payee, proverIds, onChange } = this.deps;
    const { pollIntervalMs = DEFAULT_POLL_INTERVAL_MS } = this.deps;
    const store = new RelayRequestStore(database, {
      deployment,
      initialBlockHash: blockSource.getGenesisBlockHash(),
      limits,
      onChange: changes => {
        this.checkRoom(store);
        onChange?.(changes);
      },
      log: this.log.createChild('store'),
    });
    // Before anything is signed for them.
    await store.addPayee(payee);
    for (const proverId of proverIds) {
      await store.addProver(proverId);
    }
    await store.load();
    this.checkRoom(store);
    await this.warnAboutLeftDeployments(store, deployment);

    const [saved, { finalized }] = await Promise.all([store.getL2Tips(), blockSource.getL2Tips()]);
    let startingBlock: BlockNumber | undefined;
    if (saved.proposed.number === 0) {
      startingBlock = await store.getStartBlock();
      if (startingBlock === undefined) {
        startingBlock = finalized.block.number;
        await store.setStartBlock(startingBlock);
      }
      this.log.info(`Looking for relay requests from L2 block ${startingBlock}`, {
        blockNumber: startingBlock,
        finalizedBlockNumber: finalized.block.number,
      });
    } else {
      this.log.info(`Looking for relay requests after L2 block ${saved.proposed.number}`, {
        blockNumber: saved.proposed.number,
        finalizedBlockNumber: finalized.block.number,
      });
    }

    const localData: L2BlockStreamLocalDataProvider = {
      getL2Tips: () => {
        this.startPass();
        return this.attempt(async () => {
          if (this.failure) {
            // The stream does not repeat an event that failed after its block was saved.
            await this.retryMissingPayloads();
          }
          if (this.dateProvider.now() >= this.earlierTipsCheckAt) {
            await this.restoreEarlierTips(store, deployment);
          }
          return store.getL2Tips();
        });
      },
      getL2BlockHash: number => this.attempt(() => store.getL2BlockHash(number)),
    };
    const stream = new EventDrivenL2BlockStream(blockSource, localData, this, this.log.createChild('block-stream'), {
      pollIntervalMS: pollIntervalMs,
      batchSize: BLOCK_BATCH_SIZE,
      startingBlock,
    });
    this.resources.defer(() => stream.stop());
    if (this.isStopping) {
      return;
    }
    this.open = { store, stream, deployment };
    stream.start();
  }

  /**
   * Reads again the L2 blocks whose latency tips an earlier version had no room for, to keep those tips. A block that it
   * cannot read stays in the store, which the relayer reports, and a later pass tries again.
   */
  private async restoreEarlierTips(store: RelayRequestStore, deployment: RelayDeployment): Promise<void> {
    const blockNumbers = await store.getEarlierBlocks();
    this.earlierTipsCheckAt = Infinity;
    for (const blockNumber of blockNumbers) {
      this.throwIfStopping();
      try {
        const block = await this.deps.blockSource.getBlock({ number: blockNumber });
        if (!block) {
          throw new Error('The node does not have it');
        }
        const tips: CapturedRequest[] = [];
        for (const [txIndexInBlock, effects] of block.body.txEffects.entries()) {
          const { requests } = await findRequests(effects, deployment, this.log);
          for (const request of requests.filter(({ core }) => unpackRelayTerms(core).latencyTip > 0n)) {
            tips.push(toCapturedRequest(request, effects, txIndexInBlock, getPayloadWithoutTx(request)));
          }
        }
        await store.restoreEarlierBlock(block, tips);
        this.log.info(`Found again the latency tips of L2 block ${blockNumber}`, { blockNumber, tips: tips.length });
      } catch (err) {
        this.earlierTipsCheckAt = this.dateProvider.now() + EARLIER_TIPS_RETRY_DELAY_MS;
        const reason = describeError(err);
        this.log.warn(`Cannot read again L2 block ${blockNumber}, with latency tips that the operator may have won`, {
          blockNumber,
          reason,
        });
      }
    }
  }

  /** What another vault owes stays there, and nothing else would tell the operator to go back for it. */
  private async warnAboutLeftDeployments(store: RelayRequestStore, current: RelayDeployment): Promise<void> {
    for (const { deployment, requests, blocks, hasBalance } of await store.findLeftDeployments()) {
      const { l1ChainId, rollupVersion, vault } = deployment;
      const isSameRollup = l1ChainId === current.l1ChainId && rollupVersion === current.rollupVersion;
      const where = isSameRollup
        ? ''
        : `, on a node for version ${rollupVersion} of the rollup on L1 chain ${l1ChainId}`;
      this.log.warn(
        `The relay vault at ${vault} may still owe something to this relayer, which now works with the one at ` +
          `${current.vault}. The relayer had ${requests} requests to settle or with latency tips there, ` +
          `${blocks} L2 blocks with more tips, and ${hasBalance ? 'a balance' : 'no balance'} to collect. It keeps ` +
          `them on disk, but does nothing with them. To settle and collect them, set RELAYER_VAULT_ADDRESS to ` +
          `${vault} and RELAYER_MODE to collect${where}.`,
        { vault: current.vault, leftVault: vault, l1ChainId, rollupVersion, requests, blocks, hasBalance },
      );
    }
  }

  private getOpen(): OpenTracker {
    if (!this.open) {
      throw new Error('The relayer is not tracking requests');
    }
    return this.open;
  }

  /** The stream reads the tips at the start of each pass, and nothing tells when one ends. */
  private startPass(): void {
    if (this.failure?.isRetrying) {
      // There was no other error since the last pass started.
      this.failure = undefined;
      this.log.info('Tracking relay requests again after an error');
    } else if (this.failure && this.dateProvider.now() >= this.failure.retryAt) {
      this.failure.isRetrying = true;
    }
  }

  /**
   * Runs a part of the work of the block stream. If it fails, reports it and ends the pass of the stream with an
   * `AbortError`, which the stream does not log. Passes during the delay that follows end right away.
   */
  private async attempt<T>(action: () => Promise<T>): Promise<T> {
    this.throwIfStopping();
    if (this.failure && !this.failure.isRetrying) {
      throw new AbortError();
    }
    try {
      return await action();
    } catch (err) {
      if (!(err instanceof AbortError) && !this.isStopping) {
        this.recordFailure(err);
      }
      throw new AbortError();
    }
  }

  private recordFailure(err: unknown): void {
    const { retryDelayMs = DEFAULT_RETRY_DELAY_MS } = this.deps;
    const timestamp = this.dateProvider.now();
    const message = `Cannot track relay requests: ${describeError(err)}`;
    if (!this.failure || this.lastError?.message !== message) {
      this.log.error('Cannot track relay requests, will keep trying', err);
    }
    this.failure = { retryAt: timestamp + retryDelayMs, isRetrying: false };
    this.lastError = { message, timestamp };
  }

  /** Reports when the store has no room for new executions, and when it has again. */
  private checkRoom(store: RelayRequestStore): void {
    if (store.isFull === (this.fullError !== undefined)) {
      return;
    }
    if (store.isFull) {
      const message =
        'The store of relay requests is full of requests to settle, so no new ones are executed until then';
      this.log.warn(message, this.deps.limits);
      this.fullError = { message, timestamp: this.dateProvider.now() };
      this.lastError = this.fullError;
    } else {
      this.fullError = undefined;
      this.log.info('The store of relay requests has room for new executions again');
    }
  }

  private throwIfStopping(): void {
    if (this.isStopping) {
      throw new AbortError();
    }
  }

  private async handleEvent(event: L2BlockStreamEvent): Promise<void> {
    const { store } = this.getOpen();
    switch (event.type) {
      case 'blocks-added':
        for (const block of event.blocks) {
          await this.addBlock(block);
        }
        break;
      case 'chain-proposed':
        await store.setTip(event);
        await this.retryMissingPayloads();
        break;
      case 'chain-checkpointed':
      case 'chain-proven':
        await store.setTip(event);
        break;
      case 'chain-pruned':
        this.log.verbose(`Undoing relay requests after L2 block ${event.block.number}`, {
          blockNumber: event.block.number,
        });
        await store.prune(event);
        break;
      case 'chain-finalized': {
        const timestamp = await this.getTimestamp(event.block);
        // The pool may delete the transactions of these blocks at any moment.
        const missing = await this.retryMissingPayloads(event.block.number);
        await store.finalize(event, timestamp);
        this.metrics.recordWithoutPayload('not_seen', missing);
        break;
      }
      default: {
        const _: never = event;
        break;
      }
    }
  }

  /** Saves the requests of a block, with the payloads that are already in the pool. */
  private async addBlock(block: L2Block): Promise<void> {
    const { store, deployment } = this.getOpen();
    await this.checkFollowsSavedBlock(block);
    let payloadBytesLeft = this.deps.maxPayloadBytesPerBlock ?? DEFAULT_MAX_PAYLOAD_BYTES_PER_BLOCK;
    const captured: CapturedRequest[] = [];
    const rejectedReasons: string[] = [];

    for (const [txIndexInBlock, effects] of block.body.txEffects.entries()) {
      this.throwIfStopping();
      const found = await findRequests(effects, deployment, this.log);
      rejectedReasons.push(...found.rejectedReasons);
      if (found.requests.length === 0) {
        continue;
      }
      const { txHash } = effects;
      const tx = payloadBytesLeft > 0 ? await this.getTx(txHash) : undefined;
      const debits =
        tx && found.requests.some(({ core }) => !core.payloadHash.isZero())
          ? indexTransactionDebits(tx, effects, deployment, this.log)
          : undefined;
      for (const request of found.requests) {
        const payload = tx
          ? capturePayloadFields(request, debits?.get(request.id.toString())?.payloadFields, txHash, this.log).captured
          : getPayloadWithoutTx(request);
        payloadBytesLeft -= getPayloadBytes(payload);
        captured.push(toCapturedRequest(request, effects, txIndexInBlock, payload, tx));
      }
    }

    await store.addBlock(block, captured);

    if (captured.length > 0) {
      this.log.verbose(`Found ${captured.length} relay requests in L2 block ${block.number}`, {
        blockNumber: block.number,
        requests: captured.length,
        withPayload: captured.filter(({ payload }) => payload.status === 'available').length,
      });
      this.metrics.recordFound(captured.length);
      captured.forEach(({ payload }) => this.recordRejectedPayload(payload));
    }
    if (rejectedReasons.length > 0) {
      const reasons = unique(rejectedReasons);
      this.log.warn(`Ignored events of the relay ledger in L2 block ${block.number}`, {
        blockNumber: block.number,
        events: rejectedReasons.length,
        reasons,
      });
      rejectedReasons.forEach(reason => this.metrics.recordRejected(reason));
    }
  }

  /**
   * The stream reads one block at a time, so a reorg can come between two of them. If the second one was saved on top of
   * a block of the old chain, the stream would only compare the second one from then on, and never fix the first.
   */
  private async checkFollowsSavedBlock(block: L2Block): Promise<void> {
    const { proposed: saved } = await this.getOpen().store.getL2Tips();
    if (saved.number === 0) {
      return;
    }
    const previous = await this.deps.blockSource.getBlockData({ hash: BlockHash.fromString(saved.hash) });
    if (!previous?.archive.root.equals(block.header.lastArchive.root)) {
      this.log.verbose(`L2 block ${block.number} does not follow the last one saved, since the chain changed`, {
        blockNumber: block.number,
        saved,
      });
      throw new AbortError();
    }
  }

  /**
   * Looks again for the full transactions that were not in the pool.
   * @param finalBlock - Looks for all that are up to this block. By default, looks for some of them, and the next call
   * continues with others.
   * @returns How many requests still wait for theirs, of those that it looked for.
   */
  private async retryMissingPayloads(finalBlock?: BlockNumber): Promise<number> {
    const { store } = this.getOpen();
    const { maxRetriesPerPass = DEFAULT_MAX_RETRIES_PER_PASS } = this.deps;
    const from = finalBlock === undefined ? this.nextRetryBlock : undefined;
    let nextRetryBlock: BlockNumber | undefined;
    let batch: IncludedRelayRequest[] = [];
    let count = 0;
    let missing = 0;
    let lastBlock: BlockNumber | undefined;
    for await (const request of store.getRequests('awaiting-payload', { from, to: finalBlock })) {
      const { blockNumber } = request.inclusion;
      if (finalBlock === undefined && count >= maxRetriesPerPass && blockNumber !== lastBlock) {
        nextRetryBlock = blockNumber;
        break;
      }
      lastBlock = blockNumber;
      count++;
      batch.push(request);
      if (batch.length === POOL_QUERY_SIZE) {
        missing += await this.capturePayloads(batch);
        batch = [];
      }
    }
    missing += await this.capturePayloads(batch);
    if (finalBlock === undefined) {
      this.nextRetryBlock = nextRetryBlock;
    }
    return missing;
  }

  /** Saves the payloads of the requests whose full transaction is in the pool. Returns how many are not. */
  private async capturePayloads(requests: IncludedRelayRequest[]): Promise<number> {
    if (requests.length === 0) {
      return 0;
    }
    const { store, deployment } = this.getOpen();
    const requestsByTx = new Map<string, IncludedRelayRequest[]>();
    for (const request of requests) {
      const txHash = request.txHash.toString();
      requestsByTx.set(txHash, [...(requestsByTx.get(txHash) ?? []), request]);
    }

    const groups = [...requestsByTx.values()];
    const areInPool = await this.hasTxs(groups.map(([{ txHash }]) => txHash));
    let missing = 0;
    for (const [i, group] of groups.entries()) {
      this.throwIfStopping();
      const [{ txHash, inclusion }] = group;
      const tx = areInPool[i] ? await this.getTx(txHash) : undefined;
      const effects = tx && (await this.deps.blockSource.getTxEffect(txHash));
      // The chain may have changed since. The next pass of the stream takes care of it.
      if (!tx || effects?.l2BlockHash.toString() !== inclusion.blockHash) {
        missing += group.length;
        continue;
      }
      const debits = indexTransactionDebits(tx, effects.data, deployment, this.log);
      for (const request of group) {
        const payload = capturePayloadFields(
          request,
          debits.get(request.id.toString())?.payloadFields,
          txHash,
          this.log,
        ).captured;
        await store.addPayload(request.id, { txHash, anchorTimestamp: getAnchorTimestamp(tx), payload });
        this.recordRejectedPayload(payload);
      }
    }
    return missing;
  }

  /** Reads a transaction from the pool. One that the pool cannot read is like one that it does not have. */
  private async getTx(txHash: TxHash): Promise<Tx | undefined> {
    try {
      return await this.deps.txSource.getTxByHashFromPool(txHash, { includeProof: false });
    } catch (err) {
      this.log.warn(`Cannot read transaction ${txHash} with relay requests from the pool`, { txHash, err });
      return undefined;
    }
  }

  private async hasTxs(txHashes: TxHash[]): Promise<boolean[]> {
    try {
      return await this.deps.txSource.hasTxsInPool(txHashes);
    } catch (err) {
      this.log.warn('Cannot look for transactions with relay requests in the pool', { err });
      return [];
    }
  }

  private async getTimestamp({ number, hash }: L2BlockId): Promise<bigint> {
    const block = await this.deps.blockSource.getBlockData({ number });
    if (block?.blockHash.toString() !== hash) {
      // What the stream read is out of date, so it has to start another pass.
      throw new AbortError();
    }
    return block.header.globalVariables.timestamp;
  }

  private recordRejectedPayload(payload: CapturedPayload): void {
    if (payload.status === 'unavailable') {
      this.metrics.recordWithoutPayload(payload.detail ?? payload.reason);
    }
  }
}

function toCapturedRequest(
  { id, core, messageHash, messageIndex }: IssuedRelayRequest,
  { txHash }: Pick<TxEffect, 'txHash'>,
  txIndexInBlock: number,
  payload: CapturedPayload,
  tx?: Tx,
): CapturedRequest {
  const anchorTimestamp = tx && getAnchorTimestamp(tx);
  return { id, core, messageHash, txHash, txIndexInBlock, messageIndexInTx: messageIndex, anchorTimestamp, payload };
}

function getAnchorTimestamp(tx: Tx): bigint {
  return tx.data.constants.anchorBlockHeader.globalVariables.timestamp;
}

function getPayloadBytes(payload: CapturedPayload): number {
  return payload.status === 'available' ? payload.fields.length * Fr.SIZE_IN_BYTES : 0;
}
