import { sumBigint } from '@aztec-labs/foundation/bigint';
import { CheckpointNumber, type EpochNumber } from '@aztec-labs/foundation/branded-types';
import { LruMap } from '@aztec-labs/foundation/collection';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import { type Logger, createLogger } from '@aztec-labs/foundation/log';
import { RunningPromise } from '@aztec-labs/foundation/running-promise';
import { DateProvider } from '@aztec-labs/foundation/timer';
import type { CheckpointData } from '@aztec-labs/stdlib/checkpoint';
import {
  type DiscretionaryProofSource,
  type EpochProvingJob,
  type EpochProvingJobSource,
  type EpochProvingJobState,
  type ProofCostApproval,
  type ProofSubmissionCost,
  isEpochProvingJobOver,
} from '@aztec-labs/stdlib/interfaces/server';

import { aztecToWei } from './call-price.js';
import { describeError } from './errors.js';
import { ExpectedProofs } from './expected-proofs.js';
import type { CanonicalL1State } from './l1-state.js';
import { LatencyTips, type LatencyTipsDeps } from './latency-tips.js';
import type { PartialProofMetrics, PartialProofOutcome } from './metrics.js';
import type { PartialProofsConfig } from './partial-proofs-config.js';
import {
  type ProofOffer,
  type ProofPricer,
  type ProofPrices,
  type ProofPricingState,
  projectProvenTip,
} from './proof-pricer.js';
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
/** L1 blocks in a row in which gas costs too much before a proof is given up. Nothing is signed meanwhile. */
const EXPENSIVE_BLOCKS = 5n;
/** How long to wait after a proof that was given up or failed. */
const COOLDOWN_MS = 10 * 60_000;
/** Most proofs to start per epoch, so that tips that come and go cannot keep the prover busy. */
const MAX_STARTS_PER_EPOCH = 3;
/** How long to wait to see on L1 a proof that was sent, before asking for another one of the same checkpoints. */
const MAX_RESULT_WAIT_MS = 10 * 60_000;
/** Epochs and jobs to remember. */
const MAX_RECORDS = 64;

/** The state of L1 that decides which proofs to ask for. */
export type PartialProofsL1State = ProofPricingState &
  Pick<
    CanonicalL1State,
    'block' | 'isLatest' | 'getProvenCheckpoint' | 'getFirstProver' | 'getArchiveRoot' | 'getEpoch'
  >;

/** A proof that the relayer asked for, and still wants. */
type WantedProof = {
  readonly epoch: EpochNumber;
  readonly toCheckpoint: CheckpointNumber;
  readonly endArchiveRoot: Fr;
  readonly startedAtMs: number;
  /** Unset while the prover has not answered. */
  job?: { id: string; release: () => void };
  /** What its transaction can cost, according to the last time that the prover knew. */
  submission: ProofSubmissionCost;
  /** What it paid the last time that it was enough. */
  offer: ProofOffer;
  /** First L1 block since which gas costs too much. */
  expensiveSince?: bigint;
};

export type PartialProofsDeps = {
  /** Has the store of requests that is open at each moment. */
  tracker: { readonly requests: LatencyTipsDeps['tracker']['requests'] & Pick<RelayRequestStore, 'isFull'> };
  executionAuthorityIds: number[];
  /** The jobs of the prover in the same process, and where to ask it for more. */
  provingJobs: EpochProvingJobSource;
  prover: DiscretionaryProofSource;
  pricer: ProofPricer;
  /** The checkpoints of the node that are on L1. */
  blockSource: {
    getCheckpointsData(query: { epoch: EpochNumber }): Promise<Pick<CheckpointData, 'checkpointNumber' | 'archive'>[]>;
  };
  /** Takes the state of the last L1 block. */
  getL1State: () => Promise<PartialProofsL1State>;
  config: PartialProofsConfig;
  metrics: Pick<PartialProofMetrics, 'recordStarted' | 'recordEnded' | 'recordIncome'>;
  dateProvider?: DateProvider;
  log?: Logger;
  pollIntervalMs?: number;
};

/**
 * Asks the prover of the node to prove part of an epoch while the latency tips of relay requests pay for it. Looks again
 * at each L1 block, and gives the proof up once it does not pay. Has one proof at a time, so that a single one can be sent
 * for the same tips, and that the prover never works on more than that for tips that may disappear.
 *
 * The prover also asks this right before it signs each transaction, and signs nothing unless the proof still pays with
 * what the transaction can cost. The proofs that the prover has to make do not depend on anything here.
 */
export class PartialProofs implements RelayerComponent {
  public readonly name = 'partial-proofs';

  private readonly dateProvider: DateProvider;
  private readonly log: Logger;
  private readonly tips: LatencyTips;
  private readonly proofs: ExpectedProofs;
  /** The last status of the jobs that the prover does not have to do. */
  private readonly statuses = new LruMap<string, EpochProvingJobState>(MAX_RECORDS);
  private readonly starts = new LruMap<EpochNumber, number>(MAX_RECORDS);
  /** Proofs that were sent, until L1 shows which tips they won. */
  private published: { offer: ProofOffer; publishedAtMs: number }[] = [];
  private wanted: WantedProof | undefined;
  private running: RunningPromise | undefined;
  private stopping = new AbortController();
  /** The last L1 block that was looked at, unless something changed since. */
  private seen: PartialProofsL1State | undefined;
  private waitUntilMs = 0;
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
    this.release();
    await this.running?.stop();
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
      this.statuses.set(uuid, status);
    }
  }

  private release(): void {
    this.wanted?.job?.release();
    this.wanted = undefined;
  }

  private async runPass(): Promise<void> {
    try {
      if (this.seen && !this.tips.hasChanges && (await this.seen.isLatest())) {
        return;
      }
      await this.tips.update(this.stopping.signal);
      const state = await this.deps.getL1State();
      // Before the rest, so that a job that changes meanwhile is looked at in the next pass.
      this.seen = state;
      const proven = await state.getProvenCheckpoint();
      await this.checkResults(proven, state);
      if (this.wanted) {
        await this.review(this.wanted, proven, state);
      }
      if (!this.wanted && !this.stopping.signal.aborted) {
        await this.startBest(proven, state);
      }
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

  /** Asks for the proof that pays the most, if any pays enough. */
  private async startBest(proven: CheckpointNumber, state: PartialProofsL1State): Promise<void> {
    const { prover, pricer, blockSource, metrics, config } = this.deps;
    const now = this.dateProvider.now();
    // Without room to keep the tips that it wins, a proof can wait.
    if (now < this.waitUntilMs || this.deps.tracker.requests.isFull) {
      return;
    }
    // What the node proves anyway needs no other proof, nor does what it just sent, even if this L1 node is behind.
    const provenTip = projectProvenTip(this.withPublished(proven), this.proofs.getProofs({ isMandatory: true }));
    const open = this.tips
      .getOpen(state.nextBlock.timestamp + BigInt(Math.ceil(config.provingTimeS)) + LANDING_TIME_S)
      .filter(({ checkpoint }) => checkpoint > provenTip);
    const first = CheckpointNumber(provenTip + 1);
    if (open.length === 0 || (await state.getArchiveRoot(first)).isZero()) {
      return;
    }
    const epoch = await state.getEpoch(first);
    const starts = this.starts.get(epoch) ?? 0;
    if (starts >= MAX_STARTS_PER_EPOCH) {
      return;
    }
    const submission = await prover.estimateDiscretionaryProofCost();
    if (!submission) {
      this.warnAccounts();
      return;
    }
    this.hasWarnedAccounts = false;
    if (!submission.recordsProof) {
      this.warnRoute();
      return;
    }
    this.hasWarnedRoute = false;

    const checkpoints = await blockSource.getCheckpointsData({ epoch });
    const last = checkpoints.at(-1)?.checkpointNumber ?? provenTip;
    const inEpoch = open.filter(({ checkpoint }) => checkpoint <= last);
    const { offers } = await pricer.price(inEpoch, provenTip, submission, state);
    const [offer] = offers.sort((a, b) => (a.profit === b.profit ? 0 : a.profit > b.profit ? -1 : 1));
    const margin = (submission.gasLimit * submission.maxFeePerGas * START_COST_MARGIN) / 100n;
    if (!offer || offer.profit < config.minProfitWei + margin) {
      return;
    }
    const { toCheckpoint } = offer;
    const endArchiveRoot = checkpoints.find(c => c.checkpointNumber === toCheckpoint)?.archive.root;
    if (!endArchiveRoot?.equals(await state.getArchiveRoot(toCheckpoint))) {
      return;
    }

    const wanted: WantedProof = { epoch, toCheckpoint, endArchiveRoot, startedAtMs: now, submission, offer };
    this.wanted = wanted;
    const context = { epoch, toCheckpoint, income: offer.income, cost: offer.cost };
    try {
      const result = await prover.requestDiscretionaryProof({
        epochNumber: epoch,
        toCheckpoint,
        endArchiveRoot,
        approveCost: cost => this.approve(wanted, cost),
      });
      if ('refusal' in result) {
        this.wanted = undefined;
        this.log.verbose(`The prover does not prove part of epoch ${epoch} now`, { ...context, ...result });
        return;
      }
      wanted.job = { id: result.jobId, release: result.release };
      if (this.wanted !== wanted) {
        // This stopped before the prover answered.
        result.release();
        return;
      }
    } catch (err) {
      this.wanted = undefined;
      throw err;
    }
    this.starts.set(epoch, starts + 1);
    metrics.recordStarted();
    this.log.info(`Proving epoch ${epoch} up to checkpoint ${toCheckpoint}, since latency tips pay for it`, context);
  }

  /** Gives up a proof that does not pay any more, and forgets one that is over. */
  private async review(wanted: WantedProof, proven: CheckpointNumber, state: PartialProofsL1State): Promise<void> {
    const status = this.getStatus(wanted);
    if (status && isEpochProvingJobOver({ status })) {
      this.finish(wanted, getOutcome(status));
      return;
    }
    // Unknown while its own transaction uses the account.
    wanted.submission = (await this.deps.prover.estimateDiscretionaryProofCost()) ?? wanted.submission;
    const prices = await this.getPrices(wanted, wanted.submission, this.withPublished(proven), state);
    const offer = prices?.getOffer(wanted.toCheckpoint);
    if (this.wanted !== wanted) {
      return;
    }
    if (offer && this.isEnough(offer)) {
      wanted.offer = offer;
      wanted.expensiveSince = undefined;
      return;
    }
    if (!offer || offer.income - wanted.offer.cost < this.deps.config.minProfitWei) {
      this.finish(wanted, offer ? 'tips' : 'replaced');
      return;
    }
    wanted.expensiveSince ??= state.block.number;
    if (state.block.number - wanted.expensiveSince >= EXPENSIVE_BLOCKS) {
      this.finish(wanted, 'gas');
    }
  }

  /** Says on what terms the prover can sign a transaction. It takes an error, or no answer in a few seconds, as a no. */
  private async approve(wanted: WantedProof, submission: ProofSubmissionCost): Promise<ProofCostApproval | undefined> {
    const isWanted = () => this.wanted === wanted && !this.stopping.signal.aborted;
    if (!isWanted()) {
      return undefined;
    }
    await this.tips.update(this.stopping.signal);
    const state = await this.deps.getL1State();
    const proven = this.withPublished(await state.getProvenCheckpoint());
    const prices = await this.getPrices(wanted, submission, proven, state);
    const minimumNew = prices?.getMinimumNew(wanted.toCheckpoint, this.deps.config.minProfitWei);
    if (!prices || minimumNew === undefined || !isWanted()) {
      return undefined;
    }
    wanted.submission = submission;
    wanted.offer = prices.getOffer(wanted.toCheckpoint);
    return { minimumNew };
  }

  private isEnough({ profit }: ProofOffer): boolean {
    return profit >= this.deps.config.minProfitWei;
  }

  /** Returns what proofs pay on an L1 block, or undefined if the checkpoints of one are not in the chain any more. */
  private async getPrices(
    wanted: WantedProof,
    submission: ProofSubmissionCost,
    proven: CheckpointNumber,
    state: PartialProofsL1State,
  ): Promise<ProofPrices | undefined> {
    const { pricer, blockSource, config } = this.deps;
    const { epoch, toCheckpoint, endArchiveRoot, startedAtMs } = wanted;
    const checkpoints = await blockSource.getCheckpointsData({ epoch });
    const root = checkpoints.find(({ checkpointNumber }) => checkpointNumber === toCheckpoint)?.archive.root;
    if (!root?.equals(endArchiveRoot) || !endArchiveRoot.equals(await state.getArchiveRoot(toCheckpoint))) {
      return undefined;
    }
    // Of the proofs that the node makes anyway, one that covers this one and is not ready will be later.
    const earlier = this.proofs
      .getProofs({ isMandatory: true })
      .filter(proof => proof.toCheckpoint < toCheckpoint || proof.isPublishing);
    const elapsedS = Math.floor((this.dateProvider.now() - startedAtMs) / 1000);
    const isProven = this.getStatus(wanted) === 'publishing-proof';
    const provingTimeS = isProven ? 0 : Math.max(0, Math.ceil(config.provingTimeS) - elapsedS);
    const open = this.tips.getOpen(state.nextBlock.timestamp + BigInt(provingTimeS) + LANDING_TIME_S);
    const provenTip = projectProvenTip(proven, earlier);
    // After an L1 reorg takes back the proof of the previous epoch, this one cannot land.
    const canLand = checkpoints[0].checkpointNumber <= provenTip + 1;
    const inRange = canLand ? open.filter(({ checkpoint }) => checkpoint <= toCheckpoint) : [];
    return await pricer.price(inRange, provenTip, submission, state);
  }

  /** Returns the last proven checkpoint once L1 shows the proofs that were sent. */
  private withPublished(proven: CheckpointNumber): CheckpointNumber {
    return CheckpointNumber(Math.max(proven, ...this.published.map(({ offer }) => offer.toCheckpoint)));
  }

  private getStatus({ job }: WantedProof): EpochProvingJobState | undefined {
    return job && this.statuses.get(job.id);
  }

  private finish(wanted: WantedProof, outcome: PartialProofOutcome): void {
    const { epoch, toCheckpoint, offer } = wanted;
    const now = this.dateProvider.now();
    this.release();
    this.deps.metrics.recordEnded(outcome, outcome === 'published' ? offer.income : 0n);
    if (outcome === 'published') {
      this.published.push({ offer, publishedAtMs: now });
    } else if (outcome !== 'superseded' && outcome !== 'replaced') {
      this.waitUntilMs = now + COOLDOWN_MS;
    }
    this.log.info(`The proof of epoch ${epoch} up to checkpoint ${toCheckpoint} is over: ${outcome}`, {
      epoch,
      toCheckpoint,
      outcome,
      income: offer.income,
      cost: offer.cost,
    });
  }

  /** Finds which tips the proofs that were sent won. */
  private async checkResults(proven: CheckpointNumber, state: PartialProofsL1State): Promise<void> {
    const { config, metrics } = this.deps;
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
      const earned = aztecToWei(sumBigint(won.map(({ netAmount }) => netAmount)), state.ethPerFeeAsset);
      metrics.recordIncome(earned);
      this.log.info(`A proof up to checkpoint ${toCheckpoint} won ${won.length} latency tips out of ${tips.length}`, {
        toCheckpoint,
        earned,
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
