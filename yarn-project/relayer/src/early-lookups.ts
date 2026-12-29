import { LruMap, compactArray, unique } from '@aztec-labs/foundation/collection';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type Logger, createLogger } from '@aztec-labs/foundation/log';
import { RunningPromise } from '@aztec-labs/foundation/running-promise';
import { DateProvider } from '@aztec-labs/foundation/timer';
import { RelayFlag, type RelayTerms, hasFlag, unpackRelayTerms } from '@aztec-labs/relay-lib';
import type { EpochProvingJobSource } from '@aztec-labs/stdlib/interfaces/server';

import type { ArgsLookup } from './args-handler.js';
import type { ArgsLookups } from './args-lookups.js';
import { type RelayCallAssembler, computeNetRelayTip } from './call-assembler.js';
import { describeError } from './errors.js';
import { type ExpectedProof, ExpectedProofs } from './expected-proofs.js';
import type { CanonicalL1State } from './l1-state.js';
import type { ProjectedWitnessFinder } from './projected-witnesses.js';
import type { CheckpointSource } from './provable-checkpoints.js';
import { type RelayRejection, type RelayResult, toRelayResult } from './rejection.js';
import type { RelaySender } from './relay-sender.js';
import type { RelayWorker } from './relay-worker.js';
import type { RelayerComponent } from './relayer-service.js';
import type { RelayRequestStore } from './request-store.js';
import { type WorkItem, getInclusionKey } from './work-queue.js';

const DEFAULT_POLL_INTERVAL_MS = 1000;
/** Most early lookups for a request in the same L2 block, so that most of its attempts are left for later. */
const MAX_LOOKUPS_PER_REQUEST = 2;
/** Most requests to read from the store in a pass. */
const MAX_REQUESTS_PER_PASS = 32;
/** Most messages to find witnesses for on each L1 block. */
const MAX_WORK_PER_L1_BLOCK = 32;
/** How long to wait for another L1 block, or after an error. */
const RETRY_MS = 12_000;
/** How long a request waits if there are too many lookups. */
const BUSY_RETRY_MS = 1000;
/** Requests to remember. One that is forgotten is looked at again, and the store still limits its attempts. */
const MAX_RECORDS = 4096;

/** What was done in advance for a request. */
type EarlyRecord = {
  /** The transaction and block that the rest is for. */
  inclusionKey: string;
  /** Whether the relayer never looks up anything in advance for it. */
  isExcluded: boolean;
  /** The proofs in progress when it was last looked at. */
  view: string;
  /** When to look at it again if the proofs are the same. */
  retryAt: number;
  /** Whether a lookup has found its arguments. If they get old, there can be another. */
  wasFound: boolean;
  /** Lookups that got to ask for the arguments. */
  lookups: number;
  /** The last lookup that started, which is the one whose result counts. */
  lastLookup?: Omit<ArgsLookup, 'early'>;
  /** Until when the server does not want to be asked again, whatever the proofs do. */
  waitUntil: number;
  lastTurn: number;
};

export type EarlyLookupsDeps = {
  /** Has the store of requests that is open at each moment. */
  tracker: { readonly requests: Pick<RelayRequestStore, 'getExecutable'> };
  /** The jobs of the prover in the same process. */
  provingJobs: EpochProvingJobSource;
  /** Knows which requests wait for a proof. */
  worker: Pick<RelayWorker, 'getWaitingForProof'>;
  assembler: Pick<RelayCallAssembler, 'prepareEarlyLookup'>;
  witnessFinder: Pick<ProjectedWitnessFinder, 'find' | 'load'>;
  /** The ones of the worker, which finds there what was looked up. */
  lookups: ArgsLookups;
  sender: Pick<RelaySender, 'checkPayment'>;
  blockSource: Pick<CheckpointSource, 'getCheckpointNumber'>;
  /** Whether requests can be executed in the same block as their proof, so that they have to be ready before it lands. */
  hasProofBundles: boolean;
  /** Returns whether the relayer never calls a target, so that nobody is asked for its arguments. */
  isRefused?: (target: EthAddress) => boolean;
  /** Takes the state of the last L1 block. */
  getL1State: () => Promise<CanonicalL1State>;
  dateProvider?: DateProvider;
  log?: Logger;
  pollIntervalMs?: number;
};

/**
 * Looks up the arguments of requests while the proof that they wait for is being made, so that they can be executed as
 * soon as it lands, or in the same block. Then it also loads the checkpoints that their witnesses need. Only knows the
 * proofs of a prover in the same process.
 *
 * Nothing that this does decides if a request is executed, nor how. The worker prepares each one again after the proof,
 * and only finds what this looked up if it asks for the same thing. If anything goes wrong here, the worker does the
 * lookup then, as it does without this.
 */
export class EarlyLookups implements RelayerComponent {
  public readonly name = 'early-lookups';

  private readonly dateProvider: DateProvider;
  private readonly log: Logger;
  private readonly proofs: ExpectedProofs;
  private readonly records = new LruMap<string, EarlyRecord>(MAX_RECORDS);
  /** Lookups that are running. These promises never reject. */
  private readonly pending = new Set<Promise<void>>();
  private running: RunningPromise | undefined;
  private stopping = new AbortController();
  /** Work done since an L1 block with this number was first seen. */
  private work = { blockNumber: -1n, done: 0 };
  private retryAt = 0;
  private turn = 0;
  /** The proofs and blocks whose checkpoints were loaded last. */
  private loaded = '';
  private isLoading = false;

  constructor(private readonly deps: EarlyLookupsDeps) {
    this.dateProvider = deps.dateProvider ?? new DateProvider();
    this.log = deps.log ?? createLogger('relayer:early-lookups');
    this.proofs = new ExpectedProofs(deps.provingJobs, () => {
      // It rejects if the relayer stops before the pass.
      this.sync().catch(() => {});
    });
  }

  public start(): Promise<void> {
    this.stopping = new AbortController();
    this.retryAt = 0;
    this.records.clear();
    this.loaded = '';
    this.proofs.start();
    this.running = new RunningPromise(
      () => this.runPass(),
      this.log,
      this.deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
    );
    this.running.start();
    return Promise.resolve();
  }

  public async stop(): Promise<void> {
    this.stopping.abort();
    this.proofs.stop();
    await this.running?.stop();
    this.running = undefined;
    await Promise.all(this.pending);
  }

  /** Starts the lookups that can start now, without waiting for the next poll. */
  public async sync(): Promise<void> {
    await this.running?.trigger();
  }

  private get isStopping(): boolean {
    return this.stopping.signal.aborted;
  }

  private async runPass(): Promise<void> {
    const proofs = this.proofs.getProofs();
    if (proofs.length === 0) {
      return;
    }
    const view = proofs.map(proof => `${proof.key}:${this.getStage(proof)}`).join();
    await this.startLookups(proofs, view);
    if (this.deps.hasProofBundles && !this.isLoading && !this.isStopping) {
      // In the background, since the next lookups cannot wait for it.
      this.isLoading = true;
      const load = this.loadCheckpoints(proofs, view).finally(() => {
        this.isLoading = false;
        this.pending.delete(load);
      });
      this.pending.add(load);
    }
  }

  /**
   * Loads the checkpoints of the requests with the highest tips, which takes long if they have many transactions. Asks
   * nobody else for anything, and decides nothing about the requests. Never throws.
   */
  private async loadCheckpoints(proofs: ExpectedProof[], view: string): Promise<void> {
    const waiting = this.deps.worker
      .getWaitingForProof()
      .toSorted((a, b) => (a.relayTip === b.relayTip ? 0 : a.relayTip > b.relayTip ? -1 : 1));
    const best = waiting.slice(0, MAX_REQUESTS_PER_PASS);
    const blocks = unique(compactArray(best.map(({ blockNumber }) => blockNumber)));
    const wanted = `${view}|${blocks.join()}`;
    if (blocks.length === 0 || wanted === this.loaded) {
      return;
    }
    this.loaded = wanted;
    const result = await toRelayResult(() => this.deps.witnessFinder.load(proofs, blocks, this.stopping.signal));
    if (result.status === 'rejected') {
      this.log.verbose(`Cannot load the checkpoints of the next proofs in advance: ${result.rejection.message}`);
    }
  }

  private async startLookups(proofs: ExpectedProof[], view: string): Promise<void> {
    if (this.dateProvider.now() < this.retryAt) {
      return;
    }
    const due = this.getDue(view);
    if (due.length === 0) {
      return;
    }
    try {
      const state = await this.deps.getL1State();
      if (state.block.number > this.work.blockNumber) {
        this.work = { blockNumber: state.block.number, done: 0 };
      }
      for (const item of due) {
        if (this.isStopping || this.work.done >= MAX_WORK_PER_L1_BLOCK) {
          return;
        }
        await this.tryRequest(item, proofs, view, state);
      }
    } catch (err) {
      this.retryAt = this.dateProvider.now() + RETRY_MS;
      this.log.warn(`Cannot look up arguments in advance: ${describeError(err)}`);
    }
  }

  /**
   * Returns some of the requests that wait for a proof and that there may be something to do for. Takes turns between the
   * highest tip and the longest without a look, so that no kind of request can keep the others waiting.
   */
  private getDue(view: string): Readonly<WorkItem>[] {
    const now = this.dateProvider.now();
    const due = this.deps.worker.getWaitingForProof().filter(item => {
      const record = this.getRecord(item);
      if (!record) {
        return true;
      }
      if (record.isExcluded || record.lookups >= MAX_LOOKUPS_PER_REQUEST || record.waitUntil > now) {
        return false;
      }
      return record.view !== view || (record.wasFound ? !this.deps.lookups.hasEarly(item.id) : record.retryAt <= now);
    });
    const byTip = due.toSorted((a, b) => (a.relayTip === b.relayTip ? 0 : a.relayTip > b.relayTip ? -1 : 1));
    const turns = new Map(due.map(item => [item, this.getRecord(item)?.lastTurn ?? 0]));
    const byTurn = due.toSorted((a, b) => turns.get(a)! - turns.get(b)!);
    const mixed = new Set(byTip.flatMap((item, i) => [item, byTurn[i]]));
    return [...mixed].slice(0, MAX_REQUESTS_PER_PASS);
  }

  /** Returns what was done for a request, if it is still in the same block. */
  private getRecord({ id, inclusionKey }: Readonly<WorkItem>): EarlyRecord | undefined {
    const record = this.records.get(id.toString());
    return record?.inclusionKey === inclusionKey ? record : undefined;
  }

  /** Starts the lookup of a request in the background, if there is a proof in progress that it waits for. */
  private async tryRequest(
    item: Readonly<WorkItem>,
    proofs: ExpectedProof[],
    view: string,
    state: CanonicalL1State,
  ): Promise<void> {
    const { inclusionKey } = item;
    const { lookups, tracker, assembler, witnessFinder } = this.deps;
    // Until the proofs change, unless something below says otherwise.
    const look = { view, retryAt: Infinity, wasFound: false, lastTurn: ++this.turn };
    // The same object for as long as it can, since a lookup that is running writes its result there.
    const record: EarlyRecord = Object.assign(
      this.getRecord(item) ?? { inclusionKey, isExcluded: false, lookups: 0, waitUntil: 0 },
      look,
    );
    this.records.set(item.id.toString(), record);

    const candidate = await tracker.requests.getExecutable(item.id);
    if (!candidate || getInclusionKey(candidate.request) !== inclusionKey) {
      // The worker does not know yet that it changed.
      record.retryAt = this.dateProvider.now() + RETRY_MS;
      return;
    }
    const { request, payload } = candidate;
    const { payloadType, flags, messages } = payload;
    const timing = hasFlag(flags, RelayFlag.RESOLVED_ARGS) ? lookups.getEarlyTiming(payloadType) : undefined;
    if (!timing || this.deps.isRefused?.(payload.target)) {
      record.isExcluded = true;
      return;
    }
    const usable = timing === 'publishing' ? await this.getSoon(record, proofs) : proofs;
    if (usable.length === 0) {
      if (record.lookups === 0 && proofs.some(proof => this.getStage(proof) === 'root')) {
        // Its last checkpoint is not on L1 yet.
        record.retryAt = this.dateProvider.now() + RETRY_MS;
      }
      return;
    }
    if (!lookups.canRunEarly(item.id, payloadType)) {
      record.retryAt = this.dateProvider.now() + BUSY_RETRY_MS;
      return;
    }
    const payment = await this.checkPayment(unpackRelayTerms(request.core), state);
    if (payment.status === 'rejected') {
      this.waitAfter(record, payment.rejection);
      return;
    }
    this.work.done += Math.max(messages.length, 1);
    const prepared = await assembler.prepareEarlyLookup(candidate, state, () =>
      witnessFinder.find(candidate, usable, state),
    );
    if (prepared.status === 'rejected') {
      this.waitAfter(record, prepared.rejection);
      return;
    }
    const { inputs, proof } = prepared.value;
    record.wasFound = lookups.hasEarly(item.id, inputs);
    if (!record.wasFound && !this.isStopping) {
      const { signal } = this.stopping;
      const lookup = this.lookUp(record, { request, inputs, state, signal }, proof).finally(() =>
        this.pending.delete(lookup),
      );
      this.pending.add(lookup);
    }
  }

  /** Returns what matters here of how far a proof is. */
  private getStage({ status }: ExpectedProof): 'proving' | 'root' | 'publishing' {
    if (status === 'publishing-proof') {
      return 'publishing';
    }
    return this.deps.hasProofBundles && status === 'awaiting-root' ? 'root' : 'proving';
  }

  /**
   * Returns the proofs that will land soon enough for arguments that get old. A request that can go in the same block as
   * its proof has no time to look them up once the proof is ready. So the first lookup can be while the last part of the
   * proof is made, if all its checkpoints are on L1, and another one is left for when it is ready.
   */
  private async getSoon({ lookups }: EarlyRecord, proofs: ExpectedProof[]): Promise<ExpectedProof[]> {
    const publishing = proofs.filter(proof => this.getStage(proof) === 'publishing');
    if (lookups >= MAX_LOOKUPS_PER_REQUEST - 1) {
      return publishing;
    }
    const last = await this.deps.blockSource.getCheckpointNumber();
    const next = proofs.filter(proof => this.getStage(proof) === 'root' && proof.toCheckpoint <= last);
    return [...publishing, ...next];
  }

  /** Rejects a request that pays too little, first without reading the fee of the protocol from L1. */
  private async checkPayment(terms: RelayTerms, state: CanonicalL1State): Promise<RelayResult<void>> {
    const { sender } = this.deps;
    const result = await sender.checkPayment({ terms, state, netRelayTip: terms.relayTip });
    if (result.status === 'rejected') {
      return result;
    }
    this.work.done++;
    const netRelayTip = await toRelayResult(() => computeNetRelayTip(terms, state));
    return netRelayTip.status === 'ok'
      ? sender.checkPayment({ terms, state, netRelayTip: netRelayTip.value })
      : netRelayTip;
  }

  /** Never throws. */
  private async lookUp(record: EarlyRecord, lookup: Omit<ArgsLookup, 'early'>, proof: ExpectedProof): Promise<void> {
    record.lookups++;
    record.lastLookup = lookup;
    const result = await this.deps.lookups.runEarly(lookup, proof);
    if (result.status === 'rejected' && result.rejection.isBusy) {
      record.lookups--;
    }
    if (record.lastLookup !== lookup) {
      return;
    }
    record.lastLookup = undefined;
    record.wasFound = result.status === 'ok';
    if (result.status === 'rejected') {
      this.waitAfter(record, result.rejection);
    }
  }

  private waitAfter(record: EarlyRecord, { code, retry, message, retryAfterMs = 0, isBusy }: RelayRejection): void {
    this.log.verbose(`Cannot look up arguments in advance: ${message}`, { code, retry });
    const now = this.dateProvider.now();
    record.waitUntil = now + retryAfterMs;
    if (isBusy) {
      record.retryAt = now + Math.max(retryAfterMs, BUSY_RETRY_MS);
    } else if (retry === 'new-state' || retry === 'after-error') {
      record.retryAt = now + Math.max(retryAfterMs, RETRY_MS);
    } else {
      record.retryAt = Infinity;
    }
  }
}
