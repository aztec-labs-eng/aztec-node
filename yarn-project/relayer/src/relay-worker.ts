import { minBigint } from '@aztec-labs/foundation/bigint';
import type { BlockNumber } from '@aztec-labs/foundation/branded-types';
import { compactArray } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type Logger, createLogger } from '@aztec-labs/foundation/log';
import { backoffGenerator } from '@aztec-labs/foundation/retry';
import { RunningPromise } from '@aztec-labs/foundation/running-promise';
import { DateProvider } from '@aztec-labs/foundation/timer';
import { RelayCodecError, type RelayExecutionMode, RelayFlag, hasFlag, unpackRelayTerms } from '@aztec-labs/relay-lib';
import type { L2BlockId, L2BlockSource, L2Tips } from '@aztec-labs/stdlib/block';
import type { RelayerTimingConfig } from '@aztec-labs/stdlib/interfaces/server';
import type { TxHash } from '@aztec-labs/stdlib/tx';
import { type TelemetryClient, getTelemetryClient } from '@aztec-labs/telemetry-client';

import type { ArgsLookup } from './args-handler.js';
import type { ArgsLookups } from './args-lookups.js';
import type { AssembleCallOptions, AssembledRelayCall, RelayCallAssembler } from './call-assembler.js';
import { checkRequestPayment } from './call-price.js';
import type { RelayCallSimulator } from './call-simulator.js';
import { describeError } from './errors.js';
import type { ExecutionPolicy } from './execution-policy.js';
import type { CanonicalL1State } from './l1-state.js';
import type { MessageWitnessFinder } from './message-witnesses.js';
import { RelayWorkerMetrics } from './metrics.js';
import { PendingRequestIds } from './pending-request-ids.js';
import type { PendingRequests } from './pending-requests.js';
import { RelayRejectedError, type RelayRejection, type RelayResult, toRelayResult } from './rejection.js';
import type { RelaySendQuote, RelaySendResult, RelaySendSlot, RelaySender } from './relay-sender.js';
import type { RelayerComponent, RelayerComponentHealth } from './relayer-service.js';
import type { ExecutionHistory, RequestReservation, RequestReservations } from './request-reservations.js';
import type { CapturedPendingRequest, RelayRequestChanges, RelayRequestStore } from './request-store.js';
import {
  type AnyRelayCandidate,
  type IncludedRelayRequest,
  type RelayCandidate,
  isIncluded,
  isIncludedInChain,
  isMarkedRequestExecutable,
  needsProofOfOwnBlock,
  readCurrentCandidate,
} from './request.js';
import { type L2View, type ProofWaitingItem, type WorkItem, WorkQueue } from './work-queue.js';
import type { RelayWorkerConfig } from './worker-config.js';

const DEFAULT_POLL_INTERVAL_MS = 1000;
/** Most requests to look at in a poll, including those that turn out to wait for a proof. */
const MAX_REQUESTS_PER_POLL = 32;
/** Most calls to simulate and send at once, however many accounts there are. */
const MAX_EXECUTIONS = 4;
/** How long a request waits if there are too many lookups of arguments. */
const LOOKUP_WAIT_MS = 1000;
/** How long to trust that an L1 block is the last one. */
const L1_HEAD_MAX_AGE_MS = 1000;

export type RelayWorkerDeps = {
  /** Has the store of requests that is open at each moment. */
  tracker: { readonly requests: RelayRequestStore };
  reservations: RequestReservations;
  /** Says which requests the relayer executes. The others never get in the queue, which others read too. */
  policy: ExecutionPolicy;
  assembler: Pick<RelayCallAssembler, 'assemble' | 'prepareLookup'> & Partial<Pick<RelayCallAssembler, 'canUseAtomic'>>;
  /** Finds the payment witness of included requests to detect atomic settlement or refund independently of local mode. */
  witnessFinder?: Pick<MessageWitnessFinder, 'findPaymentWitness'>;
  /** Finds the arguments of the requests that leave some to the relayer. */
  lookups: ArgsLookups;
  simulator: Pick<RelayCallSimulator, 'check' | 'simulate'>;
  /** Finds the requests that no block has yet. Unset if the relayer does not execute them. */
  pending?: Pick<PendingRequests, 'getRequests' | 'getRequest' | 'resetTiming'>;
  sender: RelaySender;
  /** The L2 chain of the node. */
  blockSource: Pick<L2BlockSource, 'getL2Tips' | 'getBlockData'>;
  /** Takes the state of the last L1 block. */
  getL1State: () => Promise<CanonicalL1State>;
  config: RelayWorkerConfig;
  telemetry?: TelemetryClient;
  dateProvider?: DateProvider;
  log?: Logger;
  pollIntervalMs?: number;
};

/**
 * Executes the requests in the store: chooses which ones to try on each L1 block, prepares their calls and hands them to
 * a {@link RelaySender}. If a request cannot be executed, decides when to try it again.
 *
 * It never relies on what the sender says to know if a request can be tried again. That is up to the journal of L1
 * attempts, and to the receipts of the executor on L1.
 *
 * Requests are assembled one at a time, only while there is a free account, and up to a limit per L1 block. So the reads
 * from the node and from L1 do not depend on how many requests there are.
 *
 * A request that leaves arguments to the relayer is prepared twice: once to look them up in the background, and again to
 * assemble its call with them, if they are still for the same inputs. What is simulated then is what is sent.
 */
export class RelayWorker implements RelayerComponent {
  public readonly name = 'worker';

  private readonly dateProvider: DateProvider;
  private readonly log: Logger;
  private readonly metrics: RelayWorkerMetrics;

  private queue: WorkQueue;
  /** Requests that changed in the store since the queue was updated. */
  private readonly changed = new PendingRequestIds();
  private isLoaded = false;
  private running: RunningPromise | undefined;
  private stopping = new AbortController();
  /** Calls that are being simulated or sent. These promises never reject. */
  private readonly executions = new Set<Promise<void>>();
  /** Lookups of arguments. They have no account and no reservation. These promises never reject. */
  private readonly pendingLookups = new Set<Promise<void>>();

  private l1: { state: CanonicalL1State; checkedAt: number } | undefined;
  private lastL2Block: L2BlockId | undefined;
  /** What the last look at the L2 chain found. */
  private l2: Pick<L2View, 'provenBlock' | 'checkpointedBlock'> | undefined;
  /** Work done since an L1 block with this number was first seen. */
  private work = { blockNumber: -1n, done: 0 };

  private failure: { retryAt: number } | undefined;
  private backoff: Generator<number> = backoffGenerator();
  /** What the check of the L1 RPC found. No request is tried before it works. */
  private support: { status: 'unknown' | 'ok' } | { status: 'failed'; retryAt: number } = { status: 'unknown' };
  private supportBackoff: Generator<number> = backoffGenerator();
  /** Whether the L1 RPC could not simulate the last call. */
  private cannotSimulate = false;
  /** The last request whose call could not be screened, if no other has been since. */
  private unscreenedId: string | undefined;
  private lastError: RelayerComponentHealth['lastError'];

  constructor(private readonly deps: RelayWorkerDeps) {
    this.dateProvider = deps.dateProvider ?? new DateProvider();
    this.log = deps.log ?? createLogger('relayer:worker');
    this.queue = new WorkQueue(deps.config, deps.policy);
    this.metrics = new RelayWorkerMetrics(deps.telemetry ?? getTelemetryClient(), () => this.queue.size);
  }

  public getConfig(): RelayerTimingConfig {
    return this.deps.policy.getConfig();
  }

  /** Check a timing change before the node applies any part of an admin update. */
  public validateConfig(config: Partial<RelayerTimingConfig>): void {
    this.deps.policy.validateConfig(config, !!this.deps.pending);
  }

  /** Apply the new timing to queued requests and recheck the mempool under the new policy. */
  public updateConfig(config: Partial<RelayerTimingConfig>): void {
    const { pending, policy } = this.deps;
    policy.updateConfig(config, !!pending);
    pending?.resetTiming();
    this.log.info('Updated relay execution timing', policy.getConfig());
  }

  public start(): Promise<void> {
    this.queue = new WorkQueue(this.deps.config, this.deps.policy);
    this.changed.clear();
    this.isLoaded = false;
    this.l1 = undefined;
    this.lastL2Block = undefined;
    this.l2 = undefined;
    this.failure = undefined;
    this.backoff = backoffGenerator();
    this.support = { status: 'unknown' };
    this.supportBackoff = backoffGenerator();
    this.cannotSimulate = false;
    this.unscreenedId = undefined;
    this.stopping = new AbortController();
    this.running = new RunningPromise(
      () => this.runPass(),
      this.log,
      this.deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
    );
    this.running.start();
    return Promise.resolve();
  }

  /** Waits for the calls that are being sent, since the journal of L1 attempts closes after this. Stops the lookups. */
  public async stop(): Promise<void> {
    this.stopping.abort();
    await this.running?.stop();
    await Promise.all([...this.executions, ...this.pendingLookups]);
  }

  public getHealth(): RelayerComponentHealth {
    const now = BigInt(Math.floor(this.dateProvider.now() / 1000));
    const cannotScreen = this.unscreenedId !== undefined && this.queue.canRetry(this.unscreenedId, now);
    const cannotSimulate = this.cannotSimulate || this.support.status === 'failed';
    const isWorking = this.failure === undefined && !cannotSimulate && !cannotScreen;
    return { isWorking, lastError: this.lastError };
  }

  /**
   * Returns whether a request could use an account in the block after an L1 state, or if that is not known yet. What is
   * already being sent has its account. Once the work of the block is done, no other request can use one in it.
   */
  public isWaitingForAccount({ block, nextBlock }: Pick<CanonicalL1State, 'block' | 'nextBlock'>): boolean {
    if (this.support.status === 'failed') {
      return false;
    }
    if (!this.isLoaded || !this.l2 || this.changed.size > 0 || this.failure) {
      return true;
    }
    if (this.isWorkDone(block)) {
      return false;
    }
    return this.queue.isAnyDue(this.getTriable(this.l2, this.deps.sender.getFreeAccounts()), {
      blockNumber: block.number,
      nextTimestamp: nextBlock.timestamp,
      nextBaseFee: nextBlock.baseFee,
    });
  }

  /** Whether nothing else can be tried on an L1 block. */
  private isWorkDone({ number }: CanonicalL1State['block']): boolean {
    return this.work.blockNumber >= number && this.work.done >= this.deps.config.maxWorkPerL1Block;
  }

  /**
   * Returns the accounts whose next nonce has a transaction for a request that missed its block. The request can only be
   * tried again with that account and nonce, so using them for anything else would delay it until that is final.
   * @param opts.onlyForNextBlock - Leaves out the accounts of requests that cannot be executed in the next L1 block, as
   *   far as it is known. They would keep the account for as long as their authors want. Also those of requests that are
   *   tried again at once after each miss, which would never leave it.
   */
  public getHeldAccounts(
    state: Pick<CanonicalL1State, 'block' | 'nextBlock'>,
    { onlyForNextBlock = false } = {},
  ): EthAddress[] {
    const histories = [...this.deps.reservations.getHistories()];
    return compactArray(
      histories.map(([id, { account }]) =>
        account &&
        // The queue does not know yet what changed.
        (!this.isLoaded || this.changed.has(id) || this.queue.canRetry(id, state.nextBlock.timestamp)) &&
        (!onlyForNextBlock || (!this.queue.hasMissed(id) && this.canTryForNextBlock(id, state)))
          ? account
          : undefined,
      ),
    );
  }

  /** Whether a request may be executed in the block after an L1 state. If it is not known yet, it may. */
  private canTryForNextBlock(id: string, { block, nextBlock }: Pick<CanonicalL1State, 'block' | 'nextBlock'>): boolean {
    const nowMs = Number(nextBlock.timestamp) * 1000;
    if (this.support.status === 'failed' || (this.failure && this.failure.retryAt > nowMs)) {
      return false;
    }
    if (!this.isLoaded || !this.l2 || this.changed.has(id) || this.deps.reservations.isReserved(Fr.fromHexString(id))) {
      return true;
    }
    return (
      !this.isWorkDone(block) &&
      this.queue.canTry(id, {
        ...this.l2,
        nowMs,
        blockNumber: block.number,
        nextTimestamp: nextBlock.timestamp,
        nextBaseFee: nextBlock.baseFee,
      })
    );
  }

  /**
   * Returns the requests that will be tried once there is a proof on L1 that the relayer has not seen yet.
   * @param opts.withNextCheckpoint - Whether to add those that also wait for their checkpoint to be on L1. Some of them may
   *   not need a proof.
   */
  public getWaitingForProof({ withNextCheckpoint = false } = {}): ProofWaitingItem[] {
    if (!this.l2) {
      return [];
    }
    const histories = this.deps.reservations.getHistories();
    return this.queue
      .getWaitingForProof({ nowMs: this.dateProvider.now(), ...this.l2 }, { withNextCheckpoint })
      .filter(item => this.hasRoomFor(item, histories));
  }

  /** Has to be called after each change to the store of requests. */
  public onRequestsChanged(changes: RelayRequestChanges): void {
    this.changed.mark(changes);
  }

  /** Does the work that is due now, without waiting for the next poll, and waits until its calls are sent. */
  public async sync(): Promise<void> {
    await this.running?.trigger();
    await Promise.all(this.executions);
  }

  private get isStopping(): boolean {
    return this.stopping.signal.aborted;
  }

  private async runPass(): Promise<void> {
    const { failure } = this;
    if (failure && this.dateProvider.now() < failure.retryAt) {
      return;
    }
    try {
      await this.readChanges();
      this.readPending();
      const tips = await this.followL2();
      if (await this.checkSupport()) {
        await this.tryRequests(tips);
      }
      // A call that is being sent can fail in the meantime.
      if (failure && this.failure === failure) {
        this.failure = undefined;
        this.backoff = backoffGenerator();
        this.log.info('Executing relay requests again after an error');
      }
    } catch (err) {
      this.recordFailure(err);
    }
  }

  /** Stops trying requests for a while, because of something that does not depend on them. */
  private recordFailure(err: unknown): void {
    if (this.isStopping) {
      return;
    }
    const timestamp = this.dateProvider.now();
    const message = `Cannot execute relay requests: ${describeError(err)}`;
    if (!this.failure || this.lastError?.message !== message) {
      this.log.error(`Will keep trying. ${message}`);
    }
    this.failure = { retryAt: timestamp + this.backoff.next().value * 1000 };
    this.lastError = { message, timestamp };
  }

  /**
   * Returns whether the L1 RPC can simulate and screen calls, which it checks until it can. Nothing else waits for that.
   * Throws if L1 does not work at all.
   */
  private async checkSupport(): Promise<boolean> {
    if (this.support.status === 'ok') {
      return true;
    } else if (this.support.status === 'failed' && this.dateProvider.now() < this.support.retryAt) {
      return false;
    }
    const state = await this.getL1State();
    const result = await this.deps.simulator.check(state, this.stopping.signal);
    if (this.isStopping) {
      return false;
    }
    if (result.status === 'ok') {
      if (this.support.status === 'failed') {
        this.log.info('The L1 RPC can now simulate and screen relay calls');
      }
      this.support = { status: 'ok' };
      this.supportBackoff = backoffGenerator();
      return true;
    }
    const { code, message } = result.rejection;
    if (code === 'stale') {
      return false;
    }
    await state.isLatest();
    const timestamp = this.dateProvider.now();
    this.support = { status: 'failed', retryAt: timestamp + this.supportBackoff.next().value * 1000 };
    const reason = `Cannot execute relay requests: ${message}`;
    if (this.lastError?.message !== reason) {
      this.log.error(`Will keep trying. ${reason}`);
    }
    this.lastError = { message: reason, timestamp };
    return false;
  }

  /** Updates the queue with what changed in the store, or with all of it the first time. */
  private async readChanges(): Promise<void> {
    const { requests } = this.deps.tracker;
    if (!this.isLoaded) {
      const histories = this.deps.reservations.getHistories();
      for await (const request of requests.getRequests('executable')) {
        if (this.isStopping) {
          return;
        }
        await this.addToQueue(request, histories);
      }
      this.isLoaded = true;
    }
    if (this.changed.size === 0) {
      return;
    }
    const histories = this.deps.reservations.getHistories();
    await this.changed.drain(async id => {
      this.stopping.signal.throwIfAborted();
      const request = await requests.get(id);
      if (request && isIncluded(request) && request.payload.status === 'available') {
        await this.addToQueue(request, histories);
      } else {
        this.queue.deleteIncluded(id);
      }
    });
  }

  /** Updates the queue with the requests that are in the mempool now. */
  private readPending(): void {
    const { pending, reservations } = this.deps;
    if (pending && !this.isStopping) {
      const histories = reservations.getHistories();
      const requests = pending.getRequests().map(({ request }) => request);
      this.queue.setPending(requests, id => histories.get(id.toString())?.publicAttempts);
    }
  }

  private async addToQueue(request: IncludedRelayRequest, histories: Map<string, ExecutionHistory>): Promise<void> {
    const { executionAuthorityId } = unpackRelayTerms(request.core);
    if (this.deps.config.executionAuthorityIds.includes(executionAuthorityId) && (await this.isAllowed(request))) {
      this.queue.put(request, histories.get(request.id.toString())?.publicAttempts);
    }
  }

  /**
   * Returns whether the operator executes a request. Nothing keeps the answer, so a restart with other rules asks again.
   * If its payload is not there, the store reports it when it is.
   * @throws If the store cannot be read, which says nothing about the request.
   */
  private async isAllowed({ id }: IncludedRelayRequest): Promise<boolean> {
    const { tracker, policy } = this.deps;
    const result = await toRelayResult(async () => {
      const candidate = await tracker.requests.getExecutable(id);
      if (candidate) {
        policy.assertAllows({ app: candidate.request.core.app, payload: candidate.payload });
      }
      return candidate !== undefined;
    });
    if (result.status === 'ok') {
      return result.value;
    }
    const { code, message } = result.rejection;
    if (code === 'unavailable') {
      throw new Error(`Cannot read relay request ${id}: ${message}`);
    }
    this.log.verbose(`Relay request ${id} is not for this relayer: ${message}`, { id, code });
    this.metrics.recordRejected(code);
    return false;
  }

  /** Reads the tips of the L2 chain, and notices if it lost blocks since the last time. */
  private async followL2(): Promise<L2Tips> {
    const { blockSource } = this.deps;
    const tips = await blockSource.getL2Tips();
    const last = this.lastL2Block;
    if (last && last.number > 0 && last.hash !== tips.proposed.hash) {
      const block = await blockSource.getBlockData({ number: last.number });
      if (block?.blockHash.toString() !== last.hash) {
        this.queue.recheckProofs();
      }
    }
    this.lastL2Block = tips.proposed;
    return tips;
  }

  /** Tries some of the requests that are due, while there are free accounts and work left for this L1 block. */
  private async tryRequests(tips: L2Tips): Promise<void> {
    const { sender, config } = this.deps;
    const provenBlock = tips.proven.block.number;
    this.l2 = { provenBlock, checkpointedBlock: tips.checkpointed.block.number };
    const accounts = sender.getFreeAccounts();
    if (accounts.length === 0 || this.executions.size >= MAX_EXECUTIONS || this.isStopping) {
      return;
    }

    const canStartNew = sender.canUseAnyAccount();
    const ready = this.getTriable(this.l2, accounts, account =>
      account ? sender.canUseAccount(account) : canStartNew,
    );
    if (ready.length === 0) {
      return;
    }

    const { block, nextBlock } = await this.getL1State();
    const due = this.queue.getDue(ready, {
      blockNumber: block.number,
      nextTimestamp: nextBlock.timestamp,
      nextBaseFee: nextBlock.baseFee,
    });
    // Checked before each one, since the last may have used the account or the work that was left.
    const canGoOn = () =>
      !this.isStopping &&
      this.work.done < config.maxWorkPerL1Block &&
      this.executions.size < MAX_EXECUTIONS &&
      sender.getFreeAccounts().length > 0;
    if (!canGoOn()) {
      return;
    }
    for (const item of this.queue.take(due, MAX_REQUESTS_PER_POLL)) {
      await this.tryRequest(item, await this.getL1State(), provenBlock);
      if (!canGoOn()) {
        return;
      }
    }
  }

  /**
   * Returns the requests that L2 does not hold back and that one of some accounts can execute.
   * @param canUse - Whether those that give way can use an account, or any of them for those that no account tried yet.
   */
  private getTriable(
    l2: Pick<L2View, 'provenBlock' | 'checkpointedBlock'>,
    accounts: EthAddress[],
    canUse: (account?: EthAddress) => boolean = () => true,
  ): WorkItem[] {
    const { reservations } = this.deps;
    const histories = reservations.getHistories();
    return this.queue.getReady({ nowMs: this.dateProvider.now(), ...l2 }).filter(item => {
      const { id, misses } = item;
      const { isPending = false, account } = histories.get(id.toString()) ?? {};
      const hasAccount = account
        ? accounts.some(free => free.equals(account)) && (misses === 0 || canUse(account))
        : canUse();
      return !isPending && hasAccount && !reservations.isReserved(id) && this.hasRoomFor(item, histories);
    });
  }

  /** Whether the store can keep a request until it is settled, which it has to do before the request is executed. */
  private hasRoomFor(item: WorkItem, histories: Map<string, ExecutionHistory>): boolean {
    return histories.has(item.id.toString()) || this.deps.tracker.requests.hasRoomToExecute(item);
  }

  /** Returns the state of the last L1 block, which is the same object until there is another one. */
  private async getL1State(): Promise<CanonicalL1State> {
    const now = this.dateProvider.now();
    if (this.l1 && now < this.l1.checkedAt + L1_HEAD_MAX_AGE_MS) {
      return this.l1.state;
    }
    if (await this.l1?.state.isLatest()) {
      this.l1!.checkedAt = now;
      return this.l1!.state;
    }
    const state = await this.deps.getL1State();
    this.l1 = { state, checkedAt: now };
    // Only for a higher block, since an RPC with several servers can go back and forth between two.
    if (state.block.number > this.work.blockNumber) {
      this.work = { blockNumber: state.block.number, done: 0 };
    }
    return state;
  }

  /** Prepares the call of a request. If there is one, simulates and sends it in the background. */
  private async tryRequest(item: WorkItem, state: CanonicalL1State, provenBlock: BlockNumber): Promise<void> {
    const reservation = this.deps.reservations.tryReserve(item.id);
    if (!reservation) {
      return;
    }
    let execution: Promise<void> | undefined;
    try {
      // Read again, since another part of the relayer may have executed it before the reservation.
      const history = reservation.getHistory();
      if (history?.isPending) {
        return;
      }
      const prepared = await this.prepare(item, state, provenBlock, history);
      if (prepared) {
        execution = this.execute(item, prepared, reservation).finally(() => this.executions.delete(execution!));
        this.executions.add(execution);
      }
    } finally {
      if (!execution) {
        await reservation.end();
      }
    }
  }

  /** Checks a request, assembles its call and reserves an account for it. If it cannot, says when to try again. */
  private async prepare(
    item: WorkItem,
    state: CanonicalL1State,
    provenBlock: BlockNumber,
    history: ExecutionHistory | undefined,
    options: AssembleCallOptions = {},
  ): Promise<{ call: AssembledRelayCall; slot: RelaySendSlot } | undefined> {
    const { queue } = this;
    const { tracker, assembler, lookups } = this.deps;
    if (item.pendingTx) {
      return this.preparePending(item, item.pendingTx, state, history);
    }
    const candidate = await readCurrentCandidate(tracker.requests, item.id, item.inclusionKey);
    if (!candidate) {
      // The store has reported a change that is not in the queue yet.
      queue.delete(item.id);
      return undefined;
    }

    const { request, payload } = candidate;
    const { blockNumber } = request.inclusion;
    const { payloadType } = payload;
    const needsLookup = hasFlag(payload.flags, RelayFlag.RESOLVED_ARGS);
    // Most exits wait here, so this does not read L1 and does not count as work.
    if (blockNumber > provenBlock && needsProofOfOwnBlock(payload)) {
      queue.waitForProof(item, blockNumber);
      return undefined;
    }

    if (needsLookup && lookups.isBusyFor(item.id, payloadType)) {
      queue.waitUntil(item, this.dateProvider.now() + LOOKUP_WAIT_MS);
      return undefined;
    }

    if (!(await isIncludedInChain(request, this.deps.blockSource))) {
      queue.waitForL1Block(item, state.block.number, { isUnlucky: true });
      return undefined;
    }
    if (!(await this.checkBeforeAssembly(item, candidate, request.attempted, history, state, options))) {
      return undefined;
    }
    const reserved = needsLookup
      ? await this.prepareWithLookup(item, candidate, state, history, options)
      : await this.reserveSlot(item, await assembler.assemble(candidate, state, undefined, options), state, history);
    if (reserved === 'fallback-legacy' && options.allowAtomic !== false && !this.isStopping) {
      const freshState = await this.getL1State();
      return this.prepare(item, freshState, provenBlock, history, { allowAtomic: false });
    }
    return reserved === 'fallback-legacy' ? undefined : reserved;
  }

  private async prepareWithLookup(
    item: WorkItem,
    candidate: RelayCandidate,
    state: CanonicalL1State,
    history: ExecutionHistory | undefined,
    options: AssembleCallOptions,
  ): Promise<{ call: AssembledRelayCall; slot: RelaySendSlot } | 'fallback-legacy' | undefined> {
    const result = await this.assembleWithLookup(item, candidate, state, options);
    return result && this.reserveSlot(item, result.assembled, state, history, result.argsEndAtMs);
  }

  /** Does the same for a request whose transaction is in the mempool. */
  private async preparePending(
    item: WorkItem,
    txHash: TxHash,
    state: CanonicalL1State,
    history: ExecutionHistory | undefined,
  ): Promise<{ call: AssembledRelayCall; slot: RelaySendSlot } | undefined> {
    const { queue } = this;
    const { tracker, assembler, pending } = this.deps;
    const candidate = pending?.getRequest(item.id, txHash);
    const stored = await tracker.requests.get(item.id);
    if (!candidate || (stored && isIncluded(stored))) {
      // A block has it, or the mempool does not.
      queue.delete(item.id);
      return undefined;
    }
    const { flags } = candidate.payload;
    const isClosed = stored?.payload.status === 'unavailable' && stored.payload.reason === 'closed';
    if (isClosed || needsProofOfOwnBlock(candidate.payload) || hasFlag(flags, RelayFlag.RESOLVED_ARGS)) {
      queue.stop(item);
      return undefined;
    }
    if (!(await this.checkBeforeAssembly(item, candidate, stored?.attempted ?? false, history, state))) {
      return undefined;
    }
    const reserved = await this.reserveSlot(item, await assembler.assemble(candidate, state), state, history);
    return reserved === 'fallback-legacy' ? undefined : reserved;
  }

  /** Checks what does not need the call of a request. If it cannot be executed, says when to try again. */
  private async checkBeforeAssembly(
    item: WorkItem,
    { request, payload }: AnyRelayCandidate,
    isAttempted: boolean,
    history: ExecutionHistory | undefined,
    state: CanonicalL1State,
    options: AssembleCallOptions = {},
  ): Promise<boolean> {
    if (isAttempted || history) {
      this.work.done++;
      if (!(await this.canRetry(item, request, history, state))) {
        return false;
      }
    }
    const terms = unpackRelayTerms(request.core);
    const mode: RelayExecutionMode = (await this.deps.assembler.canUseAtomic?.(terms, payload, state, options))
      ? 'execute-and-settle'
      : 'execute';
    const payment = await checkRequestPayment(this.deps.sender, terms, state, {
      account: history?.account,
      mode,
      onBeforeFeeRead: () => this.work.done++,
    });
    if (payment.status === 'rejected') {
      await this.handleRejection(item, payment.rejection, state);
      return false;
    }
    this.work.done += payload.messages.length + (hasFlag(payload.flags, RelayFlag.REQUIRE_PROVEN) ? 1 : 0);
    return true;
  }

  /**
   * Reserves an account for the call of a request.
   * @param argsEndAtMs - When the arguments that the relayer looked up get too old, if it has any.
   */
  private async reserveSlot(
    item: WorkItem,
    assembled: RelayResult<AssembledRelayCall>,
    state: CanonicalL1State,
    history: ExecutionHistory | undefined,
    argsEndAtMs?: number,
  ): Promise<{ call: AssembledRelayCall; slot: RelaySendSlot } | 'fallback-legacy' | undefined> {
    const { queue } = this;
    if (assembled.status === 'rejected') {
      await this.handleRejection(item, assembled.rejection, state);
      return undefined;
    }
    if (this.isStopping) {
      return undefined;
    }

    const call = assembled.value;
    const argsEnd = argsEndAtMs === undefined ? item.endsAt : BigInt(Math.floor(argsEndAtMs / 1000));
    const reserved = await this.deps.sender.tryReserve(call, {
      account: history?.account,
      endsAt: minBigint(item.endsAt, argsEnd),
      givesWay: item.misses > 0,
    });
    if (reserved.status === 'busy') {
      if (call.mode === 'execute-and-settle') {
        return 'fallback-legacy';
      }
      queue.waitForL1Block(item, state.block.number, { isUnlucky: true });
      return undefined;
    } else if (reserved.status === 'rejected') {
      if (call.mode === 'execute-and-settle' && isAtomicFallbackEligible(reserved.rejection)) {
        return 'fallback-legacy';
      }
      await this.handleRejection(item, reserved.rejection, state);
      return undefined;
    }
    return { call, slot: reserved.value };
  }

  /**
   * Assembles the call of a request that leaves arguments to the relayer, if they were found. If not, looks them up in
   * the background, so that a slow server only delays its own request, which is tried again when they are there.
   */
  private async assembleWithLookup(
    item: WorkItem,
    candidate: RelayCandidate,
    state: CanonicalL1State,
    options?: AssembleCallOptions,
  ): Promise<{ assembled: RelayResult<AssembledRelayCall>; argsEndAtMs?: number } | undefined> {
    const { assembler, lookups } = this.deps;
    const prepared = await assembler.prepareLookup(candidate, state, options);
    if (prepared.status === 'rejected') {
      return { assembled: prepared };
    }
    const { inputs, assemble } = prepared.value;
    const status = lookups.getEarlyStatus(item.id, inputs);
    const args = await lookups.getArgs(item.id, inputs, state);
    if (item.waitedForProof && lookups.getEarlyTiming(inputs.payload.payloadType)) {
      const hasArgs = args.status === 'ok' && args.value !== undefined;
      this.metrics.recordLookupAtProof(status === 'ready' && !hasArgs ? 'missing' : status);
    }
    item.waitedForProof = false;
    if (args.status === 'rejected') {
      return { assembled: args };
    }
    if (args.value) {
      const { endsAtMs } = args.value;
      const assembled = await assemble(args.value.args);
      // The reads of L1 can take a while. If they got too old, they are looked up again.
      if (assembled.status === 'rejected' || this.dateProvider.now() < endsAtMs) {
        return { assembled, argsEndAtMs: endsAtMs };
      }
    }
    if (!lookups.canRun(item.id, inputs)) {
      this.queue.waitUntil(item, this.dateProvider.now() + LOOKUP_WAIT_MS);
      return undefined;
    }
    if (!this.isStopping) {
      this.work.done++;
      this.queue.waitForLookup(item);
      const { signal } = this.stopping;
      const lookup = this.lookUp(item, { request: candidate.request, inputs, state, signal }).finally(() =>
        this.pendingLookups.delete(lookup),
      );
      this.pendingLookups.add(lookup);
    }
    return undefined;
  }

  /** Looks up the arguments of a request, and decides when to try it again. Never throws. */
  private async lookUp(item: WorkItem, lookup: Omit<ArgsLookup, 'early'>): Promise<void> {
    const result = await this.deps.lookups.run(lookup);
    if (this.isStopping) {
      return;
    }
    if (result.status === 'ok') {
      this.queue.endLookup(item);
      return;
    }
    try {
      // The lookup can last for more than a block.
      await this.handleRejection(item, result.rejection, this.l1?.state ?? lookup.state);
    } catch (err) {
      // It is still waiting for the lookup, and L1 is to blame for the failure.
      this.queue.waitUntil(item, this.dateProvider.now());
      this.recordFailure(err);
    }
  }

  /** Simulates a call and gives it to the sender. Never throws. */
  private async execute(
    item: WorkItem,
    { call, slot }: { call: AssembledRelayCall; slot: RelaySendSlot },
    reservation: RequestReservation,
  ): Promise<void> {
    let wasRecorded = false;
    try {
      let currentCall = call;
      let currentSlot = slot;
      const attempts = reservation.getHistory()?.attempts ?? 0;
      // Capture the view that admitted this attempt, before a later poll can advance it.
      const executionStage =
        item.blockNumber === undefined
          ? 'mempool'
          : item.blockNumber <= this.l2!.checkpointedBlock
            ? 'l1-checkpoint'
            : 'l2-block';
      let outcomeResult: { result: RelaySendResult | undefined; didSend: boolean };
      try {
        outcomeResult = await this.simulateAndSend(item, currentCall, currentSlot, reservation);
      } finally {
        currentSlot[Symbol.dispose]();
      }
      // Only fall back to legacy execute after a pre-sign atomic rejection; never on an ambiguous send.
      if (
        !outcomeResult.didSend &&
        !this.isStopping &&
        currentCall.mode === 'execute-and-settle' &&
        outcomeResult.result?.status === 'rejected' &&
        isAtomicFallbackEligible(outcomeResult.result.rejection)
      ) {
        const freshState = await this.getL1State();
        const fallback = await this.prepare(item, freshState, this.l2!.provenBlock, reservation.getHistory(), {
          allowAtomic: false,
        });
        if (!fallback) {
          return;
        }
        currentCall = fallback.call;
        currentSlot = fallback.slot;
        try {
          outcomeResult = await this.simulateAndSend(item, currentCall, currentSlot, reservation);
        } finally {
          currentSlot[Symbol.dispose]();
        }
      }
      const { result } = outcomeResult;
      wasRecorded = result?.status === 'recorded';
      if (result?.status === 'rejected') {
        await this.handleRejection(item, result.rejection, currentCall.state);
      } else if (result && (reservation.getHistory()?.attempts ?? 0) <= attempts) {
        this.log.error(`Relay request ${item.id} was sent without a record, so it is not tried again`, undefined, {
          id: item.id,
        });
        this.queue.stop(item);
      } else if (result) {
        const { outcome, lastBlock } = result;
        this.log.info(`Signed an L1 transaction for relay request ${item.id}`, {
          id: item.id,
          account: currentSlot.account,
          mode: currentCall.mode,
          executionStage,
          outcome,
          lastBlock,
        });
        if (outcome === 'accepted-privately') {
          this.queue.waitForEndOfWindow(item, lastBlock);
        } else {
          // Nothing else can be signed for it before that block, so the delay starts there.
          this.queue.waitForL1Block(item, lastBlock - 1n);
        }
      }
    } catch (err) {
      this.recordFailure(err);
    } finally {
      await reservation.end({ wasRecorded }).catch(err => this.recordFailure(err));
    }
  }

  /** Returns undefined result if the relayer is stopping. `didSend` is true once mark/send begins. */
  private async simulateAndSend(
    item: WorkItem,
    call: AssembledRelayCall,
    slot: RelaySendSlot,
    reservation: RequestReservation,
  ): Promise<{ result: RelaySendResult | undefined; didSend: boolean }> {
    const { signal } = this.stopping;
    if (signal.aborted) {
      return { result: undefined, didSend: false };
    }
    const simulate = (quote: RelaySendQuote) =>
      this.deps.simulator.simulate(call, slot.account, quote.fees, {
        checkPrice: price => quote.checkPrice(price),
        signal,
      });
    let quote = slot.quote;
    let simulated = await simulate(quote);
    // Each shorter quote has fewer blocks than the last, so it ends.
    while (simulated.status === 'reprice' && !signal.aborted) {
      this.work.done++;
      quote = simulated.quote;
      simulated = await simulate(quote);
    }
    if (signal.aborted || simulated.status === 'reprice') {
      return { result: undefined, didSend: false };
    }
    if (simulated.status === 'ok' || simulated.rejection.retry !== 'after-error') {
      this.cannotSimulate = false;
    }
    if (simulated.status === 'ok' || simulated.rejection.code === 'screened-out') {
      this.unscreenedId = undefined;
    }
    if (simulated.status === 'rejected') {
      return { result: simulated, didSend: false };
    }

    const pending = item.pendingTx && this.getCaptured(item.id, item.pendingTx);
    const request = item.pendingTx && !pending ? undefined : await reservation.mark(pending);
    if (!(await isMarkedRequestExecutable(request, item.inclusionKey, this.deps.blockSource))) {
      const message = 'The request changed during its simulation, or it is already being executed';
      return {
        result: { status: 'rejected', rejection: { code: 'stale', retry: 'new-state', message } },
        didSend: false,
      };
    }
    if (signal.aborted) {
      return { result: undefined, didSend: false };
    }
    try {
      return { result: await quote.send(simulated.value, signal), didSend: true };
    } catch (err) {
      // It may have been sent or not. The journal knows, and the request is not tried while it could be mined.
      this.log.warn(`Error sending the execution of relay request ${item.id}`, {
        id: item.id,
        reason: describeError(err),
      });
      return {
        result: {
          status: 'rejected',
          rejection: { code: 'unavailable', retry: 'after-error', message: describeError(err) },
        },
        didSend: true,
      };
    }
  }

  /** Returns a request of the mempool as the store keeps it, or undefined if it is not there any more. */
  private getCaptured(id: Fr, txHash: TxHash): CapturedPendingRequest | undefined {
    const found = this.deps.pending?.getRequest(id, txHash);
    if (!found) {
      return undefined;
    }
    const { core, messageHash, anchorTimestamp } = found.request;
    return { id, core, messageHash, txHash, anchorTimestamp, payload: found.captured };
  }

  /**
   * Looks at a request that the relayer may have executed before, according to its mark in the store. Takes the mark away
   * if the relayer stopped before it signed anything.
   * @returns False if there is no point in trying it, because it was executed or an earlier transaction failed for good.
   */
  private async canRetry(
    item: WorkItem,
    request: AnyRelayCandidate['request'],
    history: ExecutionHistory | undefined,
    state: CanonicalL1State,
  ): Promise<boolean> {
    const executor = await state.getExecutor(unpackRelayTerms(request.core).executionAuthorityId);
    const execution = executor ? await state.getExecution(executor, item.id) : 'none';
    if (execution === 'final') {
      await this.deps.tracker.requests.closeExecution([item.id]);
      this.queue.stop(item);
      return false;
    }
    if (execution === 'reversible') {
      this.queue.waitForL1Block(item, state.block.number);
      return false;
    }
    const consumed = await this.checkPaymentConsumed(request, state);
    if (consumed === 'final') {
      await this.deps.tracker.requests.closeExecution([item.id]);
      this.queue.stop(item);
      return false;
    }
    if (consumed === 'reversible') {
      // Keep pending across potential reorgs rather than closing or replaying.
      this.queue.waitForL1Block(item, state.block.number);
      return false;
    }
    if (history?.wasMined) {
      // Only the follower can attribute a mined transaction if the payment witness is unavailable.
      this.log.verbose(`Relay request ${item.id} has a mined attempt and will not be retried`, { id: item.id });
      this.queue.stop(item);
      return false;
    }
    if (!history) {
      await this.deps.tracker.requests.release(item.id);
    }
    return true;
  }

  /** Checks Outbox payment consumption for an included request independently of whether atomic sending is enabled. */
  private async checkPaymentConsumed(
    request: AnyRelayCandidate['request'],
    state: CanonicalL1State,
  ): Promise<'none' | 'reversible' | 'final'> {
    if (!isIncluded(request) || !this.deps.witnessFinder) {
      return 'none';
    }
    try {
      const witness = await this.deps.witnessFinder.findPaymentWitness(request, state);
      if (!(await state.isConsumed(witness))) {
        return 'none';
      }
      return (await state.isConsumedFinalized(witness)) ? 'final' : 'reversible';
    } catch (err) {
      if (err instanceof RelayRejectedError || err instanceof RelayCodecError) {
        return 'none';
      }
      throw err;
    }
  }

  /** Decides when to try again a request that cannot be executed now. Throws if it is L1 that does not work. */
  private async handleRejection(item: WorkItem, rejection: RelayRejection, state: CanonicalL1State): Promise<void> {
    const { code, retry, message, awaitedBlock, maxBaseFee, retryAfterMs, exceedsWholeLimit } = rejection;
    this.log.verbose(`Cannot execute relay request ${item.id} now: ${message}`, { id: item.id, code, retry });
    this.metrics.recordRejected(code);
    if (exceedsWholeLimit && !item.warnedOfLimit) {
      item.warnedOfLimit = true;
      this.log.warn(`Relay request ${item.id} is not executed at the current prices: ${message}`, { id: item.id });
    }
    switch (retry) {
      case 'never':
        if (code === 'already-executed') {
          await this.deps.tracker.requests.closeExecution([item.id]);
        }
        return this.queue.stop(item);
      case 'when-proven':
        return this.waitForProof(item, awaitedBlock ?? item.blockNumber);
      case 'new-state':
        return this.queue.waitForL1Block(item, state.block.number, { isUnlucky: code === 'stale', maxBaseFee });
      case 'after-error':
        if (code === 'simulation-unsupported' || code === 'screening-failed') {
          // Other requests go on, since a target can make the screening of its own call fail.
          if (code === 'screening-failed') {
            this.unscreenedId = item.id.toString();
          } else {
            this.cannotSimulate = true;
          }
          this.lastError = { message: `Cannot execute relay requests: ${message}`, timestamp: this.dateProvider.now() };
        } else if (code !== 'lookup-failed') {
          await state.isLatest();
        }
        return this.queue.waitAfterError(item, this.dateProvider.now(), retryAfterMs);
      default: {
        const _: never = retry;
        return;
      }
    }
  }

  private waitForProof(item: WorkItem, blockNumber: BlockNumber | undefined): void {
    if (blockNumber === undefined) {
      // It needs the proof of a block that does not exist yet.
      this.queue.stop(item);
    } else {
      this.queue.waitForProof(item, blockNumber);
    }
  }
}

/** Returns whether a pre-sign atomic rejection may still succeed on legacy `execute`. */
function isAtomicFallbackEligible({ code }: RelayRejection): boolean {
  switch (code) {
    case 'unprofitable':
    case 'insufficient-funds':
    case 'spend-limit':
    case 'fee-cap-too-low':
      return true;
    default:
      return false;
  }
}
