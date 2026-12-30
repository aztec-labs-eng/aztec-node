import { maxBigint, sumBigint } from '@aztec-labs/foundation/bigint';
import { type BlockNumber, CheckpointNumber, type EpochNumber } from '@aztec-labs/foundation/branded-types';
import { LruMap, unique } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { type Logger, createLogger } from '@aztec-labs/foundation/log';
import { SerialQueue } from '@aztec-labs/foundation/queue';
import { RunningPromise } from '@aztec-labs/foundation/running-promise';
import { DateProvider, execWithSignal } from '@aztec-labs/foundation/timer';
import type { BlockData } from '@aztec-labs/stdlib/block';
import {
  type DiscretionaryProofSource,
  type EpochProvingJob,
  type EpochProvingJobSource,
  type EpochProvingJobState,
  type ProofCostApproval,
  type ProofCostApprovalContext,
  type ProofSubmissionCost,
  isEpochProvingJobOver,
} from '@aztec-labs/stdlib/interfaces/server';

import { describeError } from './errors.js';
import { type ExpectedProof, ExpectedProofs } from './expected-proofs.js';
import { type ExitIncome, GUARD_GAS, type GuardedTerms } from './guarded-plan.js';
import type { CanonicalL1State } from './l1-state.js';
import { type LatencyTip, LatencyTips, type LatencyTipsDeps } from './latency-tips.js';
import type { PartialProofMetrics, PartialProofOutcome } from './metrics.js';
import type { PartialProofsConfig } from './partial-proofs-config.js';
import type { ProofExits } from './proof-exits.js';
import {
  type OptionalProof,
  type PlannedProof,
  type ProofOffer,
  type ProofSchedule,
  type TipMarket,
  chooseProof,
  getEarlier,
  priceProof,
  reviewProofs,
  sortByEnd,
} from './proof-plan.js';
import type { ProofPricer, ProofPrices, ProofPricingState } from './proof-pricer.js';
import type { ProvableCheckpoint, ProvableCheckpoints } from './provable-checkpoints.js';
import type { RelayerComponent } from './relayer-service.js';
import type { RelayRequestChanges, RelayRequestStore } from './request-store.js';

/** Short enough to see each L1 block. */
const DEFAULT_POLL_INTERVAL_MS = 4000;
/** Time for a transaction with a proof to land. */
const LANDING_TIME_S = 60n;
/**
 * A proof only starts if it would still pay with a transaction that costs this much more, in hundredths. The base fee can
 * go up by an eighth per block, so a proof does not start only to stop two blocks later.
 */
const START_COST_MARGIN = 25n;
/** L1 blocks in a row in which a proof does not pay before it is given up. Nothing is signed meanwhile. */
const GRACE_BLOCKS = 5n;
/** How long to wait to see on L1 a proof that was sent, before asking for another one of the same checkpoints. */
const MAX_RESULT_WAIT_MS = 10 * 60_000;
/** Jobs and proofs to remember. */
const MAX_RECORDS = 256;

/** The state of L1 that decides which proofs to ask for. */
export type PartialProofsL1State = ProofPricingState &
  Pick<
    CanonicalL1State,
    'block' | 'isLatest' | 'getProvenCheckpoint' | 'getFirstProver' | 'getArchiveRoot' | 'getEpoch'
  > &
  Partial<
    Pick<
      CanonicalL1State,
      'getOutboxRoot' | 'isConsumed' | 'isConsumedFinalized' | 'getCanonicalSettlement' | 'getTransactionCost'
    >
  >;

/** The first checkpoints of an epoch, up to one of them. */
export type EpochPrefix = {
  /** Different for each last checkpoint, also if an L1 reorg changes it. */
  readonly key: string;
  readonly epoch: EpochNumber;
  readonly fromCheckpoint: CheckpointNumber;
  readonly toCheckpoint: CheckpointNumber;
  readonly endArchiveRoot: Fr;
};

type EpochPrefixId = Pick<EpochPrefix, 'epoch' | 'toCheckpoint' | 'endArchiveRoot'>;

/** Terms and route of an attempt that was approved for signing. */
type CommittedProof = {
  offer: ProofOffer;
  cost: ProofSubmissionCost;
  minimumNew: number;
  guardedPlan?: object;
};

/** A proof that the relayer asked for, and still wants. */
type WantedProof = EpochPrefix & {
  readonly startedAtMs: number;
  /** Unset while the prover has not answered. */
  job?: { id: string; release: () => void };
  /** What it paid the last time that it was enough. */
  offer: ProofOffer;
  /** Committed attempts that may still land, by attempt ID. */
  readonly committed: Map<string, CommittedProof>;
  approving?: { attemptId: string };
  /** First L1 block since which it does not pay. */
  unprofitableSince?: bigint;
};

/** The transaction with a proof that needs exits, as the prover would send it without them. */
export type GuardedProof = EpochPrefixId & Pick<ProofSubmissionCost, 'gasLimit' | 'maxFeePerGas'>;

/** What is known about the proofs on an L1 block, once the ones that pay were asked for. */
export type ProofOutlook = {
  readonly state: PartialProofsL1State;
  readonly prices: ProofPrices;
  /** What a transaction with a proof can cost. Unset if there was no reason to know, or if the prover has no account. */
  readonly submission?: ProofSubmissionCost;
  /** The proofs that can land, whether the prover has to make them or they pay. */
  readonly coming: readonly PlannedProof[];
  /** When a proof that starts now can land, in seconds. */
  readonly landsAt: bigint;
  /** Returns the parts of the epochs that end at some checkpoints, without those that cannot be proven. */
  readonly findPrefixes: (ends: CheckpointNumber[]) => Promise<ReadonlyMap<string, EpochPrefix>>;
};

/** How a proof that did not get to L1 ended. */
type Failure = { block: bigint; outcome: PartialProofOutcome };

export type PartialProofsDeps = {
  /** Has the store of requests that is open at each moment. */
  tracker: {
    readonly requests: LatencyTipsDeps['tracker']['requests'] &
      Pick<RelayRequestStore, 'isFull' | 'selectTips' | 'unselectTips'>;
  };
  executionAuthorityIds: number[];
  /** The jobs of the prover in the same process, and where to ask it for more. */
  provingJobs: EpochProvingJobSource;
  prover: DiscretionaryProofSource;
  pricer: ProofPricer;
  /** The chain of the node. */
  blockSource: {
    getBlockData(query: { number: BlockNumber }): Promise<Pick<BlockData, 'blockHash'> | undefined>;
  };
  /** The checkpoints of that chain that the prover takes. */
  checkpoints: Pick<ProvableCheckpoints, 'getNext' | 'getCheckpointsData' | 'getEpoch' | 'isProvable'>;
  /** Takes the state of the last L1 block. */
  getL1State: () => Promise<PartialProofsL1State>;
  config: PartialProofsConfig;
  metrics: Pick<PartialProofMetrics, 'recordStarted' | 'recordEnded'>;
  /** Set if exits can pay for proofs too. */
  exits?: Pick<ProofExits, 'getExits' | 'getTerms' | 'getContribution' | 'discount'>;
  /** Is told about each L1 block. Cannot fail, delay anything or answer. */
  observer?: { observe(outlook: ProofOutlook): void };
  dateProvider?: DateProvider;
  log?: Logger;
  pollIntervalMs?: number;
};

/**
 * Asks the prover of the node to prove part of an epoch while the latency tips of relay requests pay for it. There can be
 * several proofs at once, each up to another checkpoint, as long as each one pays with the tips that the others do not
 * win before. Looks again at each L1 block and proposed checkpoint, and gives up the ones that do not pay.
 *
 * The prover also asks this right before it signs each transaction, and signs nothing unless the proof still pays with
 * what the transaction can cost. The proofs that the prover has to make do not depend on anything here.
 *
 * If exits can pay for proofs, one of these proofs at a time can lack income that exits would add. The prover then only
 * sends it in a bundle with them, and whoever prepares that bundle asks here what they have to pay. A proof that pays with
 * latency tips alone never depends on any exit.
 */
export class PartialProofs implements RelayerComponent {
  public readonly name = 'partial-proofs';

  private readonly dateProvider: DateProvider;
  private readonly log: Logger;
  private readonly tips: LatencyTips;
  private readonly proofs: ExpectedProofs;
  /** The last news of the jobs that the prover does not have to do. */
  private readonly jobs = new LruMap<string, Pick<EpochProvingJob, 'status'>>(MAX_RECORDS);
  /** The proofs that did not get to L1 the last time, by their key. */
  private readonly failures = new LruMap<string, Failure>(MAX_RECORDS);
  /** Proofs that were sent, until L1 shows which tips they won. */
  private published: { offer: ProofOffer; publishedAtMs: number }[] = [];
  private readonly wanted = new Map<string, WantedProof>();
  /** The key of the only one of those that can need exits. */
  private guardedKey: string | undefined;
  /** Tips that a transaction was approved for since the last try to start a proof. */
  private readonly approvedTips = new Set<string>();
  private running: RunningPromise | undefined;
  private approvalQueue: SerialQueue | undefined;
  private stopping = new AbortController();
  /** The last L1 block that was looked at, unless something changed since. */
  private seen: PartialProofsL1State | undefined;
  /** The archive after the checkpoint that was going to be the next one on L1 the last time. */
  private seenNext: string | undefined;
  /** The version of the tips the last time. */
  private seenTips: number | undefined;
  /** What a transaction can cost, according to the last time that the prover knew. */
  private lastSubmission: ProofSubmissionCost | undefined;
  private hasWarnedAccounts = false;
  private hasWarnedRoute = false;
  private lastError: string | undefined;

  constructor(private readonly deps: PartialProofsDeps) {
    const { tracker, executionAuthorityIds, provingJobs, config } = deps;
    this.dateProvider = deps.dateProvider ?? new DateProvider();
    this.log = deps.log ?? createLogger('relayer:partial-proofs');
    this.tips = new LatencyTips({
      tracker,
      executionAuthorityIds,
      allowedApps: config.allowedApps,
      dateProvider: this.dateProvider,
    });
    this.proofs = new ExpectedProofs(provingJobs, job => this.onJobChanged(job));
  }

  public start(): Promise<void> {
    this.stopping = new AbortController();
    this.seen = undefined;
    this.published = [];
    this.tips.reset();
    this.proofs.start();
    this.approvalQueue = new SerialQueue();
    this.approvalQueue.start();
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
    for (const wanted of Array.from(this.wanted.values())) {
      this.release(wanted);
    }
    await this.running?.stop();
    await this.approvalQueue?.end();
    this.approvalQueue = undefined;
    this.proofs.stop();
  }

  /** Has to be called after each change to the store of requests. */
  public onRequestsChanged(changes: RelayRequestChanges): void {
    this.tips.onRequestsChanged(changes);
  }

  /** Looks at the last L1 block now, without waiting for the next poll. */
  public async sync(): Promise<void> {
    await this.running?.trigger();
  }

  private onJobChanged({ uuid, status, isDiscretionary }: Readonly<EpochProvingJob>): void {
    this.seen = undefined;
    if (isDiscretionary) {
      this.jobs.set(uuid, { status });
    }
  }

  private release(wanted: WantedProof): void {
    this.forget(wanted.key);
    wanted.job?.release();
  }

  private forget(key: string): void {
    this.wanted.delete(key);
    this.guardedKey = this.guardedKey === key ? undefined : this.guardedKey;
  }

  private isWanted(wanted: WantedProof): boolean {
    return this.wanted.get(wanted.key) === wanted && !this.stopping.signal.aborted;
  }

  private async runPass(): Promise<void> {
    try {
      const next = (await this.deps.checkpoints.getNext())?.archive.root.toString();
      await this.tips.update(this.stopping.signal);
      const tipsVersion = this.tips.getVersion();
      const isSame = next === this.seenNext && tipsVersion === this.seenTips;
      if (this.seen && isSame && (await this.seen.isLatest())) {
        return;
      }
      this.seenNext = next;
      this.seenTips = tipsVersion;
      const state = await this.deps.getL1State();
      // Before the rest, so that a job that changes meanwhile is looked at in the next pass.
      this.seen = state;
      const proven = await state.getProvenCheckpoint();
      await this.checkResults(proven, state);
      await this.forgetEnded(state);
      const prices = await this.getPrices(proven, state);
      const exits = await this.getExits(state);
      const canPay = prices.tips.length > 0 || exits.length > 0;
      const submission = this.wanted.size > 0 || canPay ? await this.estimateCost() : undefined;
      if (submission) {
        const market = getMarket(prices, submission);
        const cost = prices.getFixedCost(submission);
        this.reviewPublic(prices, cost, state);
        await this.chooseGuarded(prices, submission, state);
        this.review(market, cost, state, await this.getExitIncome(this.guardedKey, prices, submission, state));
        await this.startAll(market, cost, submission, state);
        await this.startWithExits(exits, prices, submission, state);
      }
      this.deps.observer?.observe(this.getOutlook(prices, submission, state));
      this.lastError = undefined;
    } catch (err) {
      this.seen = undefined;
      const message = describeError(err);
      if (!this.stopping.signal.aborted && message !== this.lastError) {
        this.log.warn(`Cannot tell if a proof of part of an epoch pays. Will keep trying: ${message}`);
      }
      this.lastError = message;
    }
  }

  private getOutlook(
    prices: ProofPrices,
    submission: ProofSubmissionCost | undefined,
    state: PartialProofsL1State,
  ): ProofOutlook {
    const { first, mandatory, optional } = this.getSchedule(0n, state);
    return {
      state,
      prices,
      submission,
      coming: [...first, ...mandatory, ...optional],
      landsAt: this.getLandingTime(state) + this.getProvingTime(),
      findPrefixes: ends => this.findPrefixes(ends, state),
    };
  }

  /** Returns what there is to win, with the tips of the proofs that L1 does not show yet. */
  private async getPrices(
    proven: CheckpointNumber,
    state: PartialProofsL1State,
    feeAssetPriceModifier?: bigint,
  ): Promise<ProofPrices> {
    const tips = await this.keepInChain(this.tips.getOpen(this.getLandingTime(state)));
    return await this.deps.pricer.price(tips, proven, state, feeAssetPriceModifier);
  }

  /** Leaves out the tips of blocks that a reorg replaced, which the store of requests can take longer to see. */
  private async keepInChain(tips: LatencyTip[]): Promise<LatencyTip[]> {
    const numbers = unique(tips.map(({ blockNumber }) => blockNumber));
    const blocks = await Promise.all(numbers.map(number => this.deps.blockSource.getBlockData({ number })));
    const hashes = new Set<string | undefined>(blocks.map(block => block?.blockHash.toString()));
    return tips.filter(({ blockHash }) => hashes.has(blockHash));
  }

  /** Returns what a transaction can cost, or undefined if the prover could not send one that wins tips. */
  private async estimateCost(): Promise<ProofSubmissionCost | undefined> {
    const estimate = await this.deps.prover.estimateDiscretionaryProofCost();
    // It is unknown while the transaction of another proof uses the account.
    const submission = estimate ?? (this.wanted.size > 0 ? this.lastSubmission : undefined);
    if (!submission) {
      this.warnAccounts();
      return undefined;
    }
    this.hasWarnedAccounts = false;
    this.lastSubmission = submission;
    if (submission.recordsProof) {
      this.hasWarnedRoute = false;
    } else {
      this.warnRoute();
    }
    return submission;
  }

  /** Asks for the proofs that add enough to the ones on their way, the best one first. */
  private async startAll(
    market: TipMarket,
    cost: bigint,
    submission: ProofSubmissionCost,
    state: PartialProofsL1State,
  ): Promise<void> {
    const { minProfitWei } = this.deps.config;
    const margin = getStartMargin(submission);
    const landsAt = this.getLandingTime(state) + this.getProvingTime();
    const prefixes = await this.findPrefixes(
      market.tips.map(({ checkpoint }) => checkpoint),
      state,
    );
    // Without room to keep the tips that justify it, a proof can wait.
    while (!this.stopping.signal.aborted && !this.deps.tracker.requests.isFull) {
      const candidates = [...prefixes.values()]
        .filter(prefix => !this.wanted.has(prefix.key))
        .filter(({ key }) => this.failures.get(key)?.block !== state.block.number)
        .map((prefix): PlannedProof => ({ ...prefix, landsAt, cost }));
      const chosen = chooseProof(this.getSchedule(cost, state), candidates, market, minProfitWei, margin);
      if (!chosen) {
        return;
      }
      const { key } = chosen.candidate;
      await this.startProof(prefixes.get(key)!, chosen.offer);
      // It is wanted now, or the prover refused it.
      prefixes.delete(key);
    }
  }

  /** Returns the exits that could pay for another proof, or none if there is no use for them now. */
  private async getExits(state: PartialProofsL1State): Promise<ExitIncome[]> {
    const { exits, prover } = this.deps;
    return exits && !this.guardedKey && prover.canNeedExits() ? await exits.getExits(state, false) : [];
  }

  /** Asks for the best proof that pays if exits are added to its latency tips, unless there is another one already. */
  private async startWithExits(
    exits: ExitIncome[],
    prices: ProofPrices,
    submission: ProofSubmissionCost,
    state: PartialProofsL1State,
  ): Promise<void> {
    const { exits: proofExits, config, tracker } = this.deps;
    if (!proofExits || exits.length === 0 || this.guardedKey || tracker.requests.isFull || !submission.recordsProof) {
      return;
    }
    const { maxFeePerGas } = submission;
    const cost = prices.getFixedCost(submission);
    const landsAt = this.getLandingTime(state) + this.getProvingTime();
    const schedule = this.getSchedule(cost, state);
    // The proofs that are being made already make these possible, and started before.
    const isComing = (checkpoint: CheckpointNumber) =>
      schedule.optional.some(other => other.fromCheckpoint <= checkpoint && checkpoint <= other.toCheckpoint);
    const open = exits.filter(({ checkpoint }) => !isComing(checkpoint));
    if (open.length === 0) {
      return;
    }
    const ends = [...open, ...prices.tips].map(({ checkpoint }) => checkpoint);
    const prefixes = await this.findPrefixes(ends, state);
    const candidates: PlannedProof[] = [];
    for (const prefix of prefixes.values()) {
      if (this.wanted.has(prefix.key) || this.failures.get(prefix.key)?.block === state.block.number) {
        continue;
      }
      const proof = { ...prefix, landsAt, cost };
      const terms = await proofExits.getTerms(proof, getEarlier(schedule, proof), prices, state);
      const contribution = terms ? proofExits.getContribution(open, proof, terms, maxFeePerGas) : 0n;
      const counted = proofExits.discount(contribution, maxFeePerGas);
      if (terms && counted > 0n) {
        candidates.push({ ...proof, cost: cost - counted });
      }
    }
    const margin = getStartMargin({ ...submission, gasLimit: submission.gasLimit + GUARD_GAS });
    const chosen = chooseProof(schedule, candidates, prices, config.minProfitWei, margin);
    if (chosen && !this.stopping.signal.aborted) {
      const { key } = chosen.candidate;
      this.guardedKey = key;
      await this.startProof(prefixes.get(key)!, chosen.offer);
    }
  }

  /** Lets one of the proofs that do not pay any more need exits, if it pays with them and no other one does. */
  private async chooseGuarded(prices: ProofPrices, submission: ProofSubmissionCost, state: PartialProofsL1State) {
    const { exits, prover, config } = this.deps;
    if (!exits || this.guardedKey || this.wanted.size === 0 || !prover.canNeedExits()) {
      return;
    }
    const cost = prices.getFixedCost(submission);
    const review = (income?: ReadonlyMap<string, bigint>) =>
      reviewProofs(this.getSchedule(cost, state, income), getMarket(prices, submission), config.minProfitWei);
    for (const [key, { verdict }] of review()) {
      if (verdict === 'keep' || verdict === 'wait') {
        continue;
      }
      const income = await this.getExitIncome(key, prices, submission, state);
      if (review(income).get(key)?.verdict === 'keep') {
        this.guardedKey = key;
        return;
      }
    }
  }

  /** Returns what exits add to a proof, by its key. Those of its own offer count, since that one can miss its block. */
  private async getExitIncome(
    key: string | undefined,
    prices: ProofPrices,
    submission: ProofSubmissionCost,
    state: PartialProofsL1State,
  ): Promise<ReadonlyMap<string, bigint>> {
    const { exits, prover } = this.deps;
    const wanted = key === undefined ? undefined : this.wanted.get(key);
    if (!exits || !wanted || !submission.recordsProof || !prover.canNeedExits()) {
      return new Map();
    }
    const terms = await this.computeTerms(wanted, prices, submission, state);
    if (!terms) {
      return new Map();
    }
    const income = await exits.getExits(state, true);
    const isReady = this.getJob(wanted)?.status === 'publishing-proof';
    const landsAt = this.getLandingTime(state) + (isReady ? 0n : this.getProvingTime(wanted.startedAtMs));
    const proof = { ...wanted, landsAt, cost: 0n };
    const contribution = exits.getContribution(income, proof, terms, submission.maxFeePerGas);
    return new Map([[wanted.key, maxBigint(contribution, 0n)]]);
  }

  /** Works out what exits have to add to a proof, whether or not it pays without them. */
  private async computeTerms(
    wanted: WantedProof,
    prices: ProofPrices,
    submission: ProofSubmissionCost,
    state: PartialProofsL1State,
  ): Promise<GuardedTerms | undefined> {
    const schedule = this.getSchedule(prices.getFixedCost(submission), state);
    const proof = schedule.optional.find(({ key }) => key === wanted.key);
    return (
      proof &&
      (await this.deps.exits?.getTerms(
        { ...proof, landsAt: state.nextBlock.timestamp },
        this.getAllEarlier(schedule, proof),
        prices,
        state,
      ))
    );
  }

  /**
   * Returns what the exits after a proof have to pay for it to be sent, as of the L1 block of a state, or undefined if it
   * should not go with exits. Has to be asked again before each thing that depends on it, since anything can change.
   */
  public async getGuardedTerms(
    { gasLimit, maxFeePerGas, ...proof }: GuardedProof,
    state: PartialProofsL1State,
  ): Promise<GuardedTerms | undefined> {
    const wanted = this.wanted.get(getPrefixKey(proof));
    if (!wanted || wanted.key !== this.guardedKey || !this.deps.prover.canNeedExits()) {
      return undefined;
    }
    const submission = { gasLimit, maxFeePerGas, recordsProof: true };
    if (await this.getTerms(wanted, submission, state)) {
      return undefined;
    }
    const prices = await this.getPrices(await state.getProvenCheckpoint(), state);
    const terms = (await this.isInChain(wanted, state))
      ? await this.computeTerms(wanted, prices, submission, state)
      : undefined;
    // With the proof of another transaction before it, it would not add what its own data says.
    return this.isWanted(wanted) && terms?.provenBefore === prices.proven ? terms : undefined;
  }

  /** Returns the prefixes of the epochs that end at some checkpoints, if L1 has the ones of this node or is about to. */
  private async findPrefixes(ends: CheckpointNumber[], state: PartialProofsL1State): Promise<Map<string, EpochPrefix>> {
    const { checkpoints: source } = this.deps;
    const prefixes = new Map<string, EpochPrefix>();
    const epochs = new Map<EpochNumber, ProvableCheckpoint[]>();
    for (const toCheckpoint of unique(ends)) {
      const epoch = await source.getEpoch(toCheckpoint, state);
      if (epoch === undefined) {
        continue;
      }
      const checkpoints = epochs.get(epoch) ?? (await source.getCheckpointsData({ epoch }));
      epochs.set(epoch, checkpoints);
      const last = checkpoints.find(({ checkpointNumber }) => checkpointNumber === toCheckpoint);
      if (last && (await source.isProvable(last, state))) {
        const endArchiveRoot = last.archive.root;
        const key = getPrefixKey({ epoch, toCheckpoint, endArchiveRoot });
        const fromCheckpoint = checkpoints[0].checkpointNumber;
        prefixes.set(key, { key, epoch, fromCheckpoint, toCheckpoint, endArchiveRoot });
      }
    }
    return prefixes;
  }

  private async startProof(prefix: EpochPrefix, offer: ProofOffer): Promise<void> {
    const {
      prover,
      metrics,
      tracker: { requests },
    } = this.deps;
    const { key, epoch, toCheckpoint, endArchiveRoot } = prefix;
    const wanted: WantedProof = {
      ...prefix,
      startedAtMs: this.dateProvider.now(),
      offer,
      committed: new Map(),
    };
    this.wanted.set(key, wanted);
    const context = { epoch, toCheckpoint, income: offer.income, cost: offer.cost };
    try {
      this.approvedTips.clear();
      const selected = await this.selectTips(offer);
      if (!selected) {
        this.forget(key);
        // The store changed since the offer was made.
        this.seen = undefined;
        return;
      }
      const result = await prover.requestDiscretionaryProof({
        epochNumber: epoch,
        toCheckpoint,
        endArchiveRoot,
        approveCost: (cost, approvalContext) => this.approve(wanted, cost, approvalContext),
        onNotSent: attemptId => this.forgetApproval(wanted, attemptId),
      });
      if ('refusal' in result) {
        this.forget(key);
        // Otherwise, a prover that is busy while the tips change would fill the store with requests that it has to keep.
        await requests.unselectTips(selected.filter(id => !this.isTipInUse(id.toString())));
        if (result.refusal === 'checkpoints-not-ready' && this.seenNext === endArchiveRoot.toString()) {
          // The prover gets a proposed checkpoint a little later than the node, long before the next L1 block.
          this.seen = undefined;
        }
        this.log.verbose(`The prover does not prove part of epoch ${epoch} now`, { ...context, ...result });
        return;
      }
      wanted.job = { id: result.jobId, release: result.release };
      if (!this.isWanted(wanted)) {
        // This stopped before the prover answered.
        result.release();
        return;
      }
    } catch (err) {
      this.forget(key);
      throw err;
    }
    const needsExits = this.guardedKey === key;
    metrics.recordStarted(needsExits);
    const payer = needsExits ? 'exits' : 'latency tips';
    const message = `Proving epoch ${epoch} up to checkpoint ${toCheckpoint}, since ${payer} pay for it`;
    this.log[this.failures.has(key) ? 'verbose' : 'info'](message, context);
  }

  /** Saves which tips justify a proof, before anything is spent on it. Returns nothing if the store has others by now. */
  private selectTips({ tips }: ProofOffer): Promise<Fr[] | undefined> {
    const { requests } = this.deps.tracker;
    return requests.selectTips(tips.map(({ id, checkpoint }) => ({ id: Fr.fromHexString(id), checkpoint })));
  }

  /** Whether a proof that the prover was asked for, or a transaction that it signed since, counts a tip. */
  private isTipInUse(id: string): boolean {
    const counts = (offer: ProofOffer) => offer.tips.some(tip => tip.id === id);
    return (
      this.approvedTips.has(id) ||
      Array.from(this.wanted.values()).some(
        ({ offer, committed }) => counts(offer) || Array.from(committed.values()).some(entry => counts(entry.offer)),
      )
    );
  }

  /** Forgets the proofs that are over, and gives up the ones whose checkpoints are not in the chain any more. */
  private async forgetEnded(state: PartialProofsL1State): Promise<void> {
    for (const wanted of Array.from(this.wanted.values())) {
      const status = this.getJob(wanted)?.status;
      if (status && isEpochProvingJobOver({ status })) {
        this.finish(wanted, getOutcome(status), state);
      } else if (!(await this.isInChain(wanted, state))) {
        this.finish(wanted, 'replaced', state);
      }
    }
  }

  private async isInChain({ epoch, toCheckpoint, endArchiveRoot }: EpochPrefix, state: PartialProofsL1State) {
    const { checkpoints } = this.deps;
    const inEpoch = await checkpoints.getCheckpointsData({ epoch });
    const last = inEpoch.find(({ checkpointNumber }) => checkpointNumber === toCheckpoint);
    return !!last?.archive.root.equals(endArchiveRoot) && (await checkpoints.isProvable(last, state));
  }

  /** Gives up the proofs with a transaction in the public pool that does not pay any more, at the cost it was signed with. */
  private reviewPublic(prices: ProofPrices, cost: bigint, state: PartialProofsL1State): void {
    for (const wanted of Array.from(this.wanted.values())) {
      const { key, committed } = wanted;
      const publicSubmission = Array.from(committed.values()).findLast(({ cost }) => cost.isPublic)?.cost;
      if (!publicSubmission) {
        continue;
      }
      const schedule = this.getSchedule(cost, state);
      const signedCost = prices.getFixedCost(publicSubmission);
      const optional = schedule.optional.map(proof => (proof.key === key ? { ...proof, cost: signedCost } : proof));
      const market = getMarket(prices, publicSubmission);
      const reviews = reviewProofs({ ...schedule, optional }, market, this.deps.config.minProfitWei);
      if (reviews.get(key)?.verdict === 'unprofitable') {
        this.finish(wanted, 'unprofitable', state);
      }
    }
  }

  /**
   * Gives up the proofs that have not paid for some blocks, and those that L1 does not need any more.
   * @param exitIncome - What exits add to them, by their key.
   */
  private review(
    market: TipMarket,
    cost: bigint,
    state: PartialProofsL1State,
    exitIncome: ReadonlyMap<string, bigint>,
  ): void {
    const { minProfitWei } = this.deps.config;
    const schedule = this.getSchedule(cost, state, exitIncome);
    for (const [key, { verdict, offer }] of reviewProofs(schedule, market, minProfitWei)) {
      const wanted = this.wanted.get(key);
      if (!wanted) {
        continue;
      }
      if (verdict === 'obsolete') {
        this.finish(wanted, 'superseded', state);
      } else if (verdict !== 'unprofitable') {
        wanted.offer = offer;
        wanted.unprofitableSince = undefined;
      } else {
        wanted.unprofitableSince ??= state.block.number;
        if (state.block.number - wanted.unprofitableSince >= GRACE_BLOCKS) {
          this.finish(wanted, 'unprofitable', state);
        }
      }
    }
  }

  /** Says on what terms the prover can sign a transaction. It takes an error, or no answer in a few seconds, as a no. */
  private async approve(
    wanted: WantedProof,
    submission: ProofSubmissionCost,
    context: ProofCostApprovalContext,
  ): Promise<ProofCostApproval | undefined> {
    const { phase, signal, minimumNew } = context;
    const queue = this.approvalQueue;
    const isWanted = () => this.isWanted(wanted) && !signal?.aborted;
    if (!queue || !isWanted()) {
      return undefined;
    }
    const ticket = phase === 'quote' ? undefined : { attemptId: context.attemptId };
    if (ticket) {
      wanted.approving = ticket;
    }
    const isCurrent = () => isWanted() && (!ticket || wanted.approving === ticket);
    const check = async (): Promise<ProofCostApproval | undefined> => {
      if (!isCurrent()) {
        return undefined;
      }
      if (phase === 'revalidate') {
        const prior = wanted.committed.get(context.attemptId);
        if (
          !prior ||
          prior.minimumNew !== minimumNew ||
          prior.cost.gasLimit !== submission.gasLimit ||
          prior.cost.maxFeePerGas !== submission.maxFeePerGas ||
          prior.cost.recordsProof !== submission.recordsProof ||
          prior.cost.isPublic !== submission.isPublic ||
          prior.cost.feeAssetPriceModifier !== submission.feeAssetPriceModifier ||
          prior.guardedPlan !== context.guardedPlan
        ) {
          return undefined;
        }
      }
      const state = await this.deps.getL1State();
      const alone = await this.getTerms(wanted, submission, state);
      const guarded =
        !alone &&
        !submission.isPublic &&
        submission.recordsProof &&
        (phase === 'quote' || context.guardedPlan !== undefined)
          ? await this.getGuardedTerms({ ...wanted, ...submission }, state)
          : undefined;
      const terms = alone ?? guarded;
      if (
        !terms ||
        !isCurrent() ||
        (alone && alone.minimumNew > (minimumNew ?? Infinity)) ||
        (phase !== 'quote' && !!guarded !== (context.guardedPlan !== undefined))
      ) {
        return undefined;
      }
      if (phase !== 'quote') {
        // A concurrent prover refusal must not unselect these tips during the store write.
        terms.offer.tips.forEach(({ id }) => this.approvedTips.add(id));
        if (!(await this.selectTips(terms.offer)) || !isCurrent()) {
          return undefined;
        }
        this.lastSubmission = submission;
        if (alone) {
          wanted.offer = alone.offer;
        }
        wanted.committed.set(context.attemptId, {
          offer: terms.offer,
          cost: { ...submission },
          minimumNew: context.minimumNew,
          guardedPlan: context.guardedPlan,
        });
      }
      return alone ? { minimumNew: alone.minimumNew } : { needsExits: true };
    };
    const approve = () => (phase === 'quote' ? check() : queue.put(check));
    // The caller can stop waiting, but the next commit must wait for the store write to finish.
    try {
      return await (signal ? execWithSignal(approve, signal) : approve());
    } catch (err) {
      if (!signal?.aborted) {
        throw err;
      }
      return undefined;
    }
  }

  private forgetApproval(wanted: WantedProof, attemptId: string): void {
    if (wanted.approving?.attemptId === attemptId) {
      wanted.approving = undefined;
    }
    if (wanted.committed.delete(attemptId)) {
      this.seen = undefined;
    }
  }

  /** Returns what a proof pays with latency tips alone, or undefined if that is not enough. */
  private async getTerms(wanted: WantedProof, submission: ProofSubmissionCost, knownState?: PartialProofsL1State) {
    await this.tips.update(this.stopping.signal);
    const state = knownState ?? (await this.deps.getL1State());
    if (!(await this.isInChain(wanted, state))) {
      return undefined;
    }
    const proven = await state.getProvenCheckpoint();
    const prices = await this.getPrices(proven, state, submission.feeAssetPriceModifier);
    const schedule = this.getSchedule(prices.getFixedCost(submission), state);
    const proof = schedule.optional.find(({ key }) => key === wanted.key);
    if (!proof) {
      return undefined;
    }
    const earlier = this.getAllEarlier(schedule, proof);
    return priceProof(proof, earlier, getMarket(prices, submission), this.deps.config.minProfitWei);
  }

  /** Returns the proofs that can land before one that is about to be signed. */
  private getAllEarlier(schedule: ProofSchedule, proof: PlannedProof): PlannedProof[] {
    // A transaction that was signed before can land on its own, while the other proofs still have to be approved.
    const signed = schedule.optional.filter(
      ({ key }) => key !== proof.key && (this.wanted.get(key)?.committed.size ?? 0) > 0,
    );
    return sortByEnd([...signed, ...getEarlier(schedule, proof)]);
  }

  /**
   * Returns all the proofs that can land.
   * @param cost - What each one costs.
   * @param exitIncome - How much less some of them cost since exits pay for them, by their key.
   */
  private getSchedule(
    cost: bigint,
    state: PartialProofsL1State,
    exitIncome: ReadonlyMap<string, bigint> = new Map(),
  ): ProofSchedule {
    const landingTime = this.getLandingTime(state);
    const mandatory = this.proofs.getProofs({ isMandatory: true });
    const published = this.published.map(
      ({ offer: { toCheckpoint } }): PlannedProof => ({
        key: `published:${toCheckpoint}`,
        fromCheckpoint: CheckpointNumber(1),
        toCheckpoint,
        landsAt: 0n,
        cost: 0n,
      }),
    );
    const optional = Array.from(this.wanted.values()).map((wanted): OptionalProof => {
      const { key, fromCheckpoint, toCheckpoint, startedAtMs } = wanted;
      const isReady = this.getJob(wanted)?.status === 'publishing-proof';
      return {
        key,
        fromCheckpoint,
        toCheckpoint,
        landsAt: landingTime + (isReady ? 0n : this.getProvingTime(startedAtMs)),
        cost: cost - (exitIncome.get(key) ?? 0n),
        isReady,
      };
    });
    return {
      first: sortByEnd([
        ...published,
        ...mandatory.filter(({ status }) => status === 'publishing-proof').map(toMandatory),
      ]),
      mandatory: mandatory.filter(({ status }) => status !== 'publishing-proof').map(toMandatory),
      optional,
    };
  }

  /**
   * Returns the first time at which a proof that is ready can be on L1, in seconds. The slot of the next block can be over
   * if L1 missed some.
   */
  private getLandingTime({ nextBlock }: PartialProofsL1State): bigint {
    const now = BigInt(Math.floor(this.dateProvider.now() / 1000));
    return maxBigint(nextBlock.timestamp, now) + LANDING_TIME_S;
  }

  /** Returns the time in seconds that the prover still needs for a proof. */
  private getProvingTime(startedAtMs = this.dateProvider.now()): bigint {
    const elapsedS = Math.floor((this.dateProvider.now() - startedAtMs) / 1000);
    return BigInt(Math.max(0, Math.ceil(this.deps.config.provingTimeS) - elapsedS));
  }

  private getJob({ job }: WantedProof): Pick<EpochProvingJob, 'status'> | undefined {
    return job && this.jobs.get(job.id);
  }

  private finish(wanted: WantedProof, outcome: PartialProofOutcome, state: PartialProofsL1State): void {
    const { key, epoch, toCheckpoint } = wanted;
    const offer = Array.from(wanted.committed.values()).at(-1)?.offer ?? wanted.offer;
    const needsExits = this.guardedKey === key;
    this.release(wanted);
    this.deps.metrics.recordEnded(outcome, needsExits, outcome === 'published' ? offer.income : 0n);
    const isRepeated = this.failures.get(key)?.outcome === outcome;
    if (outcome === 'published') {
      this.published.push({ offer, publishedAtMs: this.dateProvider.now() });
      this.failures.delete(key);
    } else {
      // The same thing can work on the next L1 block, but nothing changes for it on this one.
      this.failures.set(key, { block: state.block.number, outcome });
    }
    const message = `The proof of epoch ${epoch} up to checkpoint ${toCheckpoint} is over: ${outcome}`;
    this.log[isRepeated ? 'verbose' : 'info'](message, {
      epoch,
      toCheckpoint,
      outcome,
      income: offer.income,
      cost: offer.cost,
    });
  }

  /** Finds which tips the proofs that were sent won. */
  private async checkResults(proven: CheckpointNumber, state: PartialProofsL1State): Promise<void> {
    const { config } = this.deps;
    const now = this.dateProvider.now();
    const pending: typeof this.published = [];
    for (const item of this.published) {
      const { offer, publishedAtMs } = item;
      const { toCheckpoint, income, tips } = offer;
      if (proven < toCheckpoint && now < publishedAtMs + MAX_RESULT_WAIT_MS) {
        pending.push(item);
        continue;
      }
      const provers = await Promise.all(tips.map(({ checkpoint }) => state.getFirstProver(checkpoint)));
      const won = tips.filter((_, i) => provers[i]?.equals(config.proverId));
      this.log.info(`A proof up to checkpoint ${toCheckpoint} won ${won.length} latency tips out of ${tips.length}`, {
        toCheckpoint,
        won: sumBigint(won.map(tip => tip.income)),
        expected: income,
      });
    }
    this.published = pending;
  }

  /** Tells the operator that the prover cannot send these proofs, once until it can. */
  private warnAccounts(): void {
    if (!this.hasWarnedAccounts) {
      this.hasWarnedAccounts = true;
      this.log.warn(
        'Latency tips could pay for a proof of part of an epoch, but the prover has no publisher account to spare. It ' +
          'needs another one that is free and has enough ETH for a proof',
      );
    }
  }

  /** Tells the operator that these proofs would not win any tip, once until they would. */
  private warnRoute(): void {
    if (!this.hasWarnedRoute) {
      this.hasWarnedRoute = true;
      this.log.warn(
        'Latency tips could pay for a proof of part of an epoch, but the prover does not send proofs through a proof ' +
          'forwarder that it could check, so the relay vault would not know about them. The log of the prover says why',
      );
    }
  }
}

function getPrefixKey({ epoch, toCheckpoint, endArchiveRoot }: EpochPrefixId): string {
  return `${epoch}:${toCheckpoint}:${endArchiveRoot}`;
}

function getOutcome(status: EpochProvingJobState): PartialProofOutcome {
  switch (status) {
    case 'completed':
      return 'published';
    case 'superseded':
      return 'superseded';
    case 'cancelled':
    case 'stopped':
      return 'replaced';
    default:
      return 'failed';
  }
}

/** Returns what a proof has to earn to start, on top of the minimum of the operator, in wei. */
export function getStartMargin({ gasLimit, maxFeePerGas }: ProofSubmissionCost): bigint {
  return (gasLimit * maxFeePerGas * START_COST_MARGIN) / 100n;
}

/** Returns what there is to win with a transaction. The vault pays nothing for a proof that it does not learn about. */
export function getMarket(prices: ProofPrices, { recordsProof }: ProofSubmissionCost): TipMarket {
  return recordsProof ? prices : { ...prices, tips: [] };
}

/** The prover pays for these in any case, and they win all the tips on their way. */
function toMandatory({ key, fromCheckpoint, toCheckpoint }: ExpectedProof): PlannedProof {
  return { key, fromCheckpoint, toCheckpoint, landsAt: 0n, cost: 0n };
}
