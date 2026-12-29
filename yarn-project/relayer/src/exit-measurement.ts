import type { BaseFeeHistory } from '@aztec-labs/ethereum/base-fee-history';
import { MAX_BUNDLE_EXITS } from '@aztec-labs/ethereum/private-bundles';
import { sumBigint } from '@aztec-labs/foundation/bigint';
import type { CheckpointNumber, EpochNumber } from '@aztec-labs/foundation/branded-types';
import { compactArray, maxBy } from '@aztec-labs/foundation/collection';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type Logger, createLogger } from '@aztec-labs/foundation/log';
import { RelayFlag, type RelayTerms, hasFlag, unpackRelayTerms } from '@aztec-labs/relay-lib';
import type { L2BlockSource } from '@aztec-labs/stdlib/block';
import { getTimestampRangeForEpoch } from '@aztec-labs/stdlib/epoch-helpers';
import type { DiscretionaryProofSource, ProofSubmissionCost } from '@aztec-labs/stdlib/interfaces/server';

import { computeGasLimit, subtractTipFee } from './call-assembler.js';
import { computeProfit, estimateRelayPrice } from './call-price.js';
import { describeError } from './errors.js';
import type { L1Fees } from './l1-state.js';
import { DEFAULT_EXECUTION_AUTHORITY_ID } from './latency-tips.js';
import { EXIT_SCOPES, type ExitScope, type MeasuredExitOutcome, type ProofExitMetrics } from './metrics.js';
import type { PartialProofsConfig } from './partial-proofs-config.js';
import { type EpochPrefix, type ProofOutlook, getMarket, getStartMargin } from './partial-proofs.js';
import { type PlannedProof, type ProofOffer, type TipMarket, landAfter, sortByEnd } from './proof-plan.js';
import type { RelayPublisherPool } from './publisher-pool.js';
import { toRelayResult } from './rejection.js';
import { computeRelayFees } from './relay-fees.js';
import type { RelayWorker } from './relay-worker.js';
import type { RelayerComponent } from './relayer-service.js';
import type { RequestReservations } from './request-reservations.js';
import type { RelayRequestStore } from './request-store.js';
import { isIncluded } from './request.js';
import { estimateSettlementCost } from './vault-costs.js';
import { type WorkItem, getInclusionKey } from './work-queue.js';

/** Most exits to follow until something becomes of them. The others wait for one of these to end. */
const MAX_FOLLOWED = 1000;

export type ExitMeasurementDeps = {
  /** Has the store of requests that is open at each moment. */
  tracker: { readonly requests: Pick<RelayRequestStore, 'get' | 'getExecutable'> };
  /** Knows which requests wait for a proof. */
  worker: Pick<RelayWorker, 'getWaitingForProof'>;
  reservations: Pick<RequestReservations, 'isReserved' | 'getHistories'>;
  inFlight: { wasFromMempool(id: Fr): boolean };
  prover: Pick<DiscretionaryProofSource, 'estimateDiscretionaryProofCost'>;
  pool: Pick<RelayPublisherPool, 'getFeeMarket'>;
  baseFees: Pick<BaseFeeHistory, 'peekLowBaseFee'>;
  /** Most that the relayer pays per gas to settle, in wei. */
  maxSettlementGasPrice: bigint;
  /** Whether what the vault pays to an address is for the operator. */
  isOurs: (address: EthAddress) => boolean;
  blockSource: Pick<L2BlockSource, 'getL1Constants'>;
  config: Pick<PartialProofsConfig, 'minProfitWei' | 'provingTimeS'>;
  metrics: Pick<ProofExitMetrics, 'recordFound' | 'recordEnded' | 'recordProof'>;
  log?: Logger;
};

/** What a request says about its execution, which never changes. */
type ExitTerms = { id: Fr; terms: RelayTerms; gasLimit: bigint };

/** A request that waits for a proof of its own block. */
type WaitingExit = ExitTerms & { checkpoint: CheckpointNumber };

/** One that does not lose money, in wei. */
type PricedExit = WaitingExit & {
  /** What the execution earns before its settlement. */
  earnings: bigint;
  /** The same after the settlement, unless a latency tip of the request pays for that already. */
  value: bigint;
};

/** One that a proof could have unlocked, until something becomes of it. */
type FollowedExit = PricedExit & { wouldExpire: boolean };

type Candidate = EpochPrefix & PlannedProof;

/** A proof that does not pay with latency tips alone, and the exits that it would make possible. */
type UnlockingProof = { proof: Candidate; offer: ProofOffer; exits: PricedExit[] };

/**
 * Measures what would change if the exits that a proof makes possible could also pay for it. It only counts, and nothing
 * else in the relayer looks at it: it signs, reserves and asks for nothing, and whoever tells it about a block does not wait.
 *
 * On each L1 block, it first leaves out the proofs that are coming and those that latency tips alone pay for. Then it looks
 * for the exits that another proof would unlock, whether or not anything could guarantee today that they are paid. Each
 * exit is counted once, and followed until L1 shows what became of it without that proof.
 */
export class ExitMeasurement implements RelayerComponent {
  public readonly name = 'exit-measurement';

  private readonly log: Logger;
  private readonly followed = new Map<string, FollowedExit>();
  /** The exits that waited for a proof on the last block, by their ID and block. Unset for those that do not count. */
  private known = new Map<string, WaitingExit | undefined>();
  /** The last proof that would have started for the exits of each scope, until L1 has another one in its place. */
  private readonly imagined = new Map<ExitScope, Candidate>();
  private lastSubmission: ProofSubmissionCost | undefined;
  private measuring: Promise<void> | undefined;
  private isStopped = true;
  private hasWarnedFull = false;

  constructor(private readonly deps: ExitMeasurementDeps) {
    this.log = deps.log ?? createLogger('relayer:exit-measurement');
  }

  public start(): Promise<void> {
    this.isStopped = false;
    return Promise.resolve();
  }

  public async stop(): Promise<void> {
    this.isStopped = true;
    await this.measuring;
  }

  /** Measures a block in the background. Skips it if the last one is not done. Never throws. */
  public observe(outlook: ProofOutlook): void {
    if (this.isStopped || this.measuring) {
      return;
    }
    this.measuring = this.measure(outlook)
      .catch(err => this.log.verbose(`Cannot measure the exits of an L1 block: ${describeError(err)}`))
      .finally(() => (this.measuring = undefined));
  }

  /** Waits until the last block is measured. */
  public async sync(): Promise<void> {
    await this.measuring;
  }

  private async measure(outlook: ProofOutlook): Promise<void> {
    const { state, prices } = outlook;
    const { pool, baseFees, maxSettlementGasPrice, prover } = this.deps;
    const feeMarket = await pool.getFeeMarket();
    const { baseFee } = state.nextBlock;
    const fees = computeRelayFees(feeMarket, baseFee, []);
    await this.checkFollowed(outlook, fees);

    this.lastSubmission = outlook.submission ?? (await prover.estimateDiscretionaryProofCost()) ?? this.lastSubmission;
    const market = this.lastSubmission ? getMarket(prices, this.lastSubmission) : prices;
    const low = baseFees.peekLowBaseFee();
    const settlement = estimateSettlementCost(feeMarket, { next: baseFee, low }, maxSettlementGasPrice);
    const exits = await this.findExits(outlook, market, fees, settlement.cost);
    const { proofs, coming } = await this.findProofs(outlook, market, exits);
    const expiring = await this.findExpiring(proofs);
    this.follow(proofs, expiring);
    this.imagineProofs(proofs, coming, market, expiring);
  }

  /** Returns the exits that do not lose money and that a proof that starts now would be in time for. */
  private async findExits(
    { state, landsAt }: ProofOutlook,
    market: TipMarket,
    fees: L1Fees,
    settlementCost: bigint,
  ): Promise<PricedExit[]> {
    const { worker, reservations, inFlight } = this.deps;
    const histories = reservations.getHistories();
    const items = worker.getWaitingForProof().filter(({ id }) => {
      const history = histories.get(id.toString());
      return !reservations.isReserved(id) && !inFlight.wasFromMempool(id) && !history?.isPending && !history?.wasMined;
    });
    const known = new Map<string, WaitingExit | undefined>();
    for (const item of items) {
      if (this.isStopped) {
        return [];
      }
      const key = `${item.id}:${item.inclusionKey}`;
      known.set(key, this.known.has(key) ? this.known.get(key) : await this.readExit(item));
    }
    this.known = known;

    const exits = compactArray([...known.values()]).filter(({ terms }) => terms.deadline >= landsAt);
    const tipFees = await state.getTipFeesBps(exits.map(({ terms }) => terms.deadline));
    const settledTips = new Set(market.tips.filter(({ deadline }) => deadline >= landsAt).map(({ id }) => id));
    return exits
      .map(exit => {
        const earnings = getEarnings(exit, tipFees.get(exit.terms.deadline)!, state, fees);
        const value = settledTips.has(exit.id.toString()) ? earnings : earnings - settlementCost;
        return { ...exit, earnings, value };
      })
      .filter(({ value }) => value >= 0n);
  }

  /** Reads a request that waits for a proof. Returns undefined if it can be executed without it, or not at all. */
  private async readExit({ id, inclusionKey }: Readonly<WorkItem>): Promise<WaitingExit | undefined> {
    const candidate = await this.deps.tracker.requests.getExecutable(id);
    if (
      !candidate ||
      getInclusionKey(candidate.request) !== inclusionKey ||
      !hasFlag(candidate.payload.flags, RelayFlag.REQUIRE_PROVEN)
    ) {
      return undefined;
    }
    const { core, inclusion } = candidate.request;
    const terms = unpackRelayTerms(core);
    const gasLimit = await toRelayResult(() => Promise.resolve(computeGasLimit(terms, candidate.payload)));
    return gasLimit.status === 'ok' && terms.executionAuthorityId === DEFAULT_EXECUTION_AUTHORITY_ID
      ? { id, terms, gasLimit: gasLimit.value, checkpoint: inclusion.checkpointNumber }
      : undefined;
  }

  /** Returns the proofs that need exits to pay, and those that land without them. */
  private async findProofs(
    { prices, coming, landsAt, findPrefixes }: ProofOutlook,
    market: TipMarket,
    exits: PricedExit[],
  ): Promise<{ proofs: UnlockingProof[]; coming: PlannedProof[] }> {
    const cost = this.lastSubmission ? prices.getFixedCost(this.lastSubmission) : 0n;
    const ends = [...exits, ...market.tips].map(({ checkpoint }) => checkpoint);
    const imagined = [...this.imagined.values()].map(({ toCheckpoint }) => toCheckpoint);
    const prefixes = await findPrefixes([...ends, ...imagined]);
    for (const [scope, { key, toCheckpoint }] of this.imagined) {
      if (toCheckpoint <= prices.proven || !prefixes.has(key)) {
        this.imagined.delete(scope);
      }
    }
    const candidates = [...prefixes.values()].map((prefix): Candidate => ({ ...prefix, landsAt, cost }));
    const target = this.getTarget();
    const paysAlone = (proof: Candidate) => {
      const landing = landAfter(proof, getShorter(coming, proof), market);
      return target !== undefined && landing !== undefined && landing.offer.profit >= target;
    };
    const all = [...coming, ...candidates.filter(paysAlone)];
    return { coming: all, proofs: findUnlocking(candidates, all, market, exits) };
  }

  /** Returns the IDs of the exits whose deadline is before the time at which the proof of their epoch is expected. */
  private async findExpiring(proofs: UnlockingProof[]): Promise<ReadonlySet<string>> {
    const constants = await this.deps.blockSource.getL1Constants();
    const provingTime = BigInt(Math.ceil(this.deps.config.provingTimeS));
    const getProofTime = (epoch: EpochNumber) => getTimestampRangeForEpoch(epoch, constants)[1] + provingTime;
    return new Set(
      proofs.flatMap(({ proof, exits }) =>
        exits.filter(({ terms }) => terms.deadline < getProofTime(proof.epoch)).map(({ id }) => id.toString()),
      ),
    );
  }

  private follow(proofs: UnlockingProof[], expiring: ReadonlySet<string>): void {
    for (const exit of proofs.flatMap(({ exits }) => exits)) {
      const key = exit.id.toString();
      if (this.followed.has(key)) {
        continue;
      }
      if (this.followed.size >= MAX_FOLLOWED) {
        this.warnFull();
        return;
      }
      const wouldExpire = expiring.has(key);
      this.followed.set(key, { ...exit, wouldExpire });
      this.deps.metrics.recordFound(wouldExpire);
      this.log.info(`A proof up to checkpoint ${exit.checkpoint} would make relay request ${key} possible`, {
        id: key,
        checkpoint: exit.checkpoint,
        deadline: exit.terms.deadline,
        value: exit.value,
        wouldExpire,
      });
    }
  }

  /** Counts the proofs that would start if exits could pay for them, as if the ones before had started. */
  private imagineProofs(
    proofs: UnlockingProof[],
    coming: PlannedProof[],
    market: TipMarket,
    expiring: ReadonlySet<string>,
  ): void {
    const target = this.getTarget();
    if (target === undefined) {
      return;
    }
    const candidates = proofs.map(({ proof }) => proof);
    const exits = proofs.flatMap(proof => proof.exits);
    for (const scope of EXIT_SCOPES) {
      const counted = new Map(exits.map(exit => [exit.id.toString(), exit]));
      const inScope = [...counted].filter(([id]) => scope === 'all' || expiring.has(id)).map(([, exit]) => exit);
      const others = [...coming, ...compactArray([this.imagined.get(scope)])];
      const best = maxBy(
        findUnlocking(candidates, others, market, inScope).map(({ proof, offer, exits }) => {
          const highest = exits.toSorted((a, b) => Number(b.value - a.value)).slice(0, MAX_BUNDLE_EXITS);
          const income = sumBigint(highest.map(({ value }) => value));
          return { proof, offer, income, count: highest.length, profit: offer.profit + income };
        }),
        ({ profit }) => profit,
      );
      if (!best || best.profit < target) {
        continue;
      }
      const { proof, offer, income, count } = best;
      this.imagined.set(scope, proof);
      this.deps.metrics.recordProof(scope);
      const { epoch, toCheckpoint } = proof;
      this.log.info(`A proof of epoch ${epoch} up to checkpoint ${toCheckpoint} would pay with ${count} exits`, {
        epoch,
        toCheckpoint,
        scope,
        // What the exits have to add, without what it would cost to make sure that they are paid.
        needed: target - offer.profit,
        income,
        count,
        maxFeePerGas: this.lastSubmission!.maxFeePerGas,
      });
    }
  }

  /** Finds out what became of the exits that a proof could have unlocked. */
  private async checkFollowed({ state, prices: { proven } }: ProofOutlook, fees: L1Fees): Promise<void> {
    const { tracker, isOurs, metrics } = this.deps;
    const executor = await state.getExecutor(DEFAULT_EXECUTION_AUTHORITY_ID);
    const isOver = ({ terms }: WaitingExit) => state.nextBlock.timestamp > terms.deadline;
    const due = [...this.followed].filter(([, exit]) => exit.checkpoint <= proven || isOver(exit));
    if (!executor || due.length === 0) {
      return;
    }
    const tipFees = await state.getTipFeesBps(due.map(([, { terms }]) => terms.deadline));
    for (const [key, exit] of due) {
      if (this.isStopped) {
        return;
      }
      const receipt = await state.getReceipt(executor, exit.id);
      if (!receipt && !isOver(exit)) {
        continue;
      }
      const earnings = getEarnings(exit, tipFees.get(exit.terms.deadline)!, state, fees);
      const getOutcome = async (): Promise<MeasuredExitOutcome> => {
        if (receipt) {
          return !isOurs(receipt.payee) ? 'others' : earnings >= exit.earnings ? 'earned' : 'earned_less';
        }
        const request = await tracker.requests.get(exit.id);
        return request && !isIncluded(request) ? 'dropped' : 'expired';
      };
      const outcome = await getOutcome();
      this.followed.delete(key);
      this.hasWarnedFull = false;
      metrics.recordEnded(outcome, exit.wouldExpire, exit.value);
      const { checkpoint, value, wouldExpire } = exit;
      const change = receipt ? earnings - exit.earnings : undefined;
      this.log.info(`Without another proof, relay request ${key} ended as ${outcome}`, {
        ...{ id: key, checkpoint, outcome, wouldExpire, value, change },
      });
    }
  }

  /** Returns what a proof has to earn to start, in wei, or undefined if nobody knows yet what one costs. */
  private getTarget(): bigint | undefined {
    return this.lastSubmission && this.deps.config.minProfitWei + getStartMargin(this.lastSubmission);
  }

  private warnFull(): void {
    if (!this.hasWarnedFull) {
      this.hasWarnedFull = true;
      this.log.warn(`Already following ${MAX_FOLLOWED} exits that a proof could make possible. Leaving out the others`);
    }
  }
}

/** Returns the proofs that can land and are not part of others, with the exits that they are the first to make possible. */
function findUnlocking(
  candidates: Candidate[],
  others: readonly PlannedProof[],
  market: TipMarket,
  exits: PricedExit[],
): UnlockingProof[] {
  return candidates
    .filter(proof => !others.some(other => isPartOf(proof, other)))
    .flatMap(proof => {
      const landing = landAfter(proof, getShorter(others, proof), market);
      const unlocked = ({ checkpoint }: PricedExit) =>
        landing !== undefined && checkpoint > landing.provenBefore && checkpoint <= proof.toCheckpoint;
      return landing ? [{ proof, offer: landing.offer, exits: exits.filter(unlocked) }] : [];
    });
}

function isPartOf({ toCheckpoint }: PlannedProof, other: PlannedProof): boolean {
  return other.fromCheckpoint <= toCheckpoint && toCheckpoint <= other.toCheckpoint;
}

function getShorter(others: readonly PlannedProof[], { toCheckpoint }: PlannedProof): PlannedProof[] {
  return sortByEnd(others.filter(other => other.toCheckpoint < toCheckpoint));
}

/**
 * Returns what an exit earns in the next L1 block before its settlement, in wei, if its transaction uses all the gas that
 * it is signed with. The executor never pays for more than the request says, so with less gas it earns the same or more.
 */
function getEarnings(
  { terms, gasLimit }: ExitTerms,
  tipFeeBps: number,
  state: ProofOutlook['state'],
  fees: L1Fees,
): bigint {
  const netRelayTip = subtractTipFee(terms.relayTip, tipFeeBps);
  const price = estimateRelayPrice({ terms, netRelayTip, state }, fees);
  return computeProfit({ ...price, gasUsed: gasLimit }, { cost: 0n });
}
