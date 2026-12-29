import { sumBigint } from '@aztec-labs/foundation/bigint';
import { CheckpointNumber } from '@aztec-labs/foundation/branded-types';
import { maxBy, unique } from '@aztec-labs/foundation/collection';

/** Most tips to count for each proof. The highest ones go first. */
const MAX_COUNTED_TIPS = 50;

/** A tip that the operator would collect if one of its proofs won it. */
export type CollectibleTip = Readonly<{
  /** ID of its request. */
  id: string;
  checkpoint: CheckpointNumber;
  /** In seconds. */
  deadline: bigint;
  /** What is left of it after the fee of the protocol, in AZTEC base units. */
  netAmount: bigint;
  /** The same in wei. */
  income: bigint;
  /** What it takes to settle its request, in wei. */
  settlementCost: bigint;
}>;

/** What there is to win on an L1 block. */
export type TipMarket = Readonly<{
  /** Last checkpoint that L1 has proven. */
  proven: CheckpointNumber;
  /** The tips that are worth more than their settlement. */
  tips: readonly CollectibleTip[];
  /** What the vault has for tips that are not settled yet, in AZTEC base units. */
  funds: bigint;
}>;

/** A proof that can land on L1. It proves an epoch from its first checkpoint to one of them. */
export type PlannedProof = Readonly<{
  key: string;
  fromCheckpoint: CheckpointNumber;
  toCheckpoint: CheckpointNumber;
  /** First time at which it can be on L1, in seconds. It wins no tip whose deadline is before that. */
  landsAt: bigint;
  /** What its transaction and the collection of its tips cost at most, in wei. Zero if it is made or sent in any case. */
  cost: bigint;
}>;

/** A proof that is only made while it pays. */
export type OptionalProof = PlannedProof &
  Readonly<{
    /** Whether the proof is done, and waits to be sent. */
    isReady: boolean;
    /** What it cost the last time that it paid, in wei. */
    lastCost: bigint;
  }>;

/** The proofs that can land, apart from the candidates to start. */
export type ProofSchedule = Readonly<{
  /** The ones that land before any other, whatever happens: those that were sent, or that the prover sends in any case. */
  first: readonly PlannedProof[];
  /** The ones that the prover is still making in any case. */
  mandatory: readonly PlannedProof[];
  optional: readonly OptionalProof[];
}>;

/** What a proof would pay, in wei. */
export type ProofOffer = Readonly<{
  toCheckpoint: CheckpointNumber;
  /** What the operator gets of the tips. */
  income: bigint;
  /** What the transaction with the proof can cost at most, plus what it takes to collect the tips. */
  cost: bigint;
  profit: bigint;
  tips: readonly CollectibleTip[];
}>;

/**
 * What to do with a proof that is being made:
 * - `keep`: it pays.
 * - `wait`: it would pay, but a longer proof of the operator that is ready is going to win its tips. It counts again if
 *   that one is not sent.
 * - `expensive`: it does not pay only because gas costs more than the last time that it did. It is not sent meanwhile.
 * - `drop`: the tips that are left for it do not pay for it.
 */
export type ProofVerdict = 'keep' | 'wait' | 'expensive' | 'drop';

export type ProofReview = Readonly<{ verdict: ProofVerdict; offer: ProofOffer }>;

/**
 * Decides which of the proofs that are being made go on, by their key. Each tip is counted for the first proof that can
 * win it, in the order in which they are expected to land. Those of an epoch go before those of the next one. Within it,
 * the ones that are ready go first, the longest one before the others, which is how the prover sends them. Then go the
 * ones still being made, the shortest first. A proof that does not pay is not sent, so the others get its tips.
 */
export function reviewProofs(
  schedule: ProofSchedule,
  market: TipMarket,
  minProfit: bigint,
): ReadonlyMap<string, ProofReview> {
  return project(schedule, sortTips(market), minProfit).reviews;
}

/**
 * Returns the candidate that improves the most what the operator earns with all of its proofs, or undefined if none is
 * worth it. Its improvement and its own profit both have to reach the minimum and the margin, so that neither the proofs
 * that it helps to land nor the tips that it takes from others pay for it. None of the others may stop paying.
 * @param margin - What gas could go up before it is sent, in wei.
 */
export function chooseProof(
  schedule: ProofSchedule,
  candidates: readonly PlannedProof[],
  market: TipMarket,
  minProfit: bigint,
  margin: bigint,
): { candidate: PlannedProof; offer: ProofOffer } | undefined {
  const sorted = sortTips(market);
  const before = project(schedule, sorted, minProfit);
  const kept = [...before.reviews].filter(([, { verdict }]) => verdict === 'keep');
  const choices = candidates.flatMap(candidate => {
    const optional = [...schedule.optional, { ...candidate, isReady: false, lastCost: candidate.cost }];
    const { reviews, profit } = project({ ...schedule, optional }, sorted, minProfit);
    const { offer } = reviews.get(candidate.key)!;
    const improvement = profit - before.profit;
    const isWorthIt = improvement >= minProfit + margin && offer.profit >= minProfit + margin;
    return isWorthIt && kept.every(([key]) => reviews.get(key)!.verdict === 'keep')
      ? [{ candidate, offer, improvement }]
      : [];
  });
  return maxBy(choices, ({ improvement }) => improvement);
}

/**
 * Returns what a proof pays if it is sent now, and the fewest checkpoints that it has to add to the proven ones to pay,
 * whoever proves the others first and wins their tips. With any more it pays too. Returns undefined if it does not pay
 * even with all of them.
 * @param earlier - The proofs that can still land before it.
 */
export function priceProof(
  proof: PlannedProof,
  earlier: readonly PlannedProof[],
  market: TipMarket,
  minProfit: bigint,
): { offer: ProofOffer; minimumNew: number } | undefined {
  return priceSorted(proof, earlier, sortTips(market), minProfit);
}

function priceSorted(
  proof: PlannedProof,
  earlier: readonly PlannedProof[],
  market: SortedMarket,
  minProfit: bigint,
): { offer: ProofOffer; minimumNew: number } | undefined {
  const progress = startAt(market);
  earlier.forEach(other => land(other, progress, market));
  const offer = land(proof, progress, market);
  const ends = unique(offer.tips.map(({ checkpoint }) => checkpoint)).sort((a, b) => b - a);
  // Each tip is worth more than its settlement, so the profit only grows with more checkpoints.
  const start = ends.find(end => {
    const tips = offer.tips.filter(({ checkpoint }) => checkpoint >= end);
    return makeOffer(proof, tips).profit >= minProfit;
  });
  return start === undefined ? undefined : { offer, minimumNew: proof.toCheckpoint - start + 1 };
}

/**
 * Returns what a proof pays after others have landed, whether or not that is enough, and the last checkpoint that is
 * proven by then. Returns undefined if it cannot follow them, or if it proves nothing new.
 */
export function landAfter(
  proof: PlannedProof,
  earlier: readonly PlannedProof[],
  market: TipMarket,
): { offer: ProofOffer; provenBefore: CheckpointNumber } | undefined {
  const sorted = sortTips(market);
  const progress = startAt(sorted);
  earlier.forEach(other => land(other, progress, sorted));
  const { provenTip: provenBefore } = progress;
  const offer = land(proof, progress, sorted);
  return progress.provenTip === provenBefore ? undefined : { offer, provenBefore };
}

/**
 * Returns the proofs that land before another one in any case. A shorter one that the prover has to make wins its tips
 * without any other transaction, so they do not count for a longer one, even if that one is done before.
 */
export function getEarlier({ first, mandatory }: ProofSchedule, proof: PlannedProof): PlannedProof[] {
  const shorter = mandatory.filter(({ toCheckpoint }) => toCheckpoint < proof.toCheckpoint);
  return sortByEnd([...first, ...shorter]);
}

/** Returns proofs in an order in which all of them land, if none has to pay. */
export function sortByEnd(proofs: readonly PlannedProof[]): PlannedProof[] {
  return [...proofs].sort((a, b) => a.toCheckpoint - b.toCheckpoint);
}

/** Compares proofs by the order in which they are expected to land. All those of an epoch start at the same checkpoint. */
function compareLanding(a: OptionalProof, b: OptionalProof): number {
  const byEnd = a.toCheckpoint - b.toCheckpoint;
  return a.fromCheckpoint - b.fromCheckpoint || Number(b.isReady) - Number(a.isReady) || (a.isReady ? -byEnd : byEnd);
}

/** The highest tips go first. */
type SortedMarket = TipMarket & { isSorted: true };

function sortTips(market: TipMarket): SortedMarket {
  const tips = [...market.tips].sort((a, b) =>
    a.netAmount === b.netAmount ? a.checkpoint - b.checkpoint : a.netAmount > b.netAmount ? -1 : 1,
  );
  return { ...market, tips, isSorted: true };
}

/** How far the proofs have got, and what is left to pay for their tips. */
type Progress = { provenTip: CheckpointNumber; funds: bigint };

function startAt({ proven, funds }: TipMarket): Progress {
  return { provenTip: proven, funds };
}

/** Lets a proof land if it follows from what is proven and adds something, and returns what it pays. */
function land(proof: PlannedProof, progress: Progress, market: SortedMarket): ProofOffer {
  const { fromCheckpoint, toCheckpoint, landsAt } = proof;
  const { provenTip } = progress;
  if (fromCheckpoint > provenTip + 1 || toCheckpoint <= provenTip) {
    return makeOffer(proof, []);
  }
  const tips = market.tips
    .filter(({ checkpoint, deadline }) => checkpoint > provenTip && checkpoint <= toCheckpoint && deadline >= landsAt)
    .slice(0, MAX_COUNTED_TIPS)
    .filter(({ netAmount }) => {
      const isFunded = netAmount <= progress.funds;
      progress.funds -= isFunded ? netAmount : 0n;
      return isFunded;
    });
  progress.provenTip = toCheckpoint;
  return makeOffer(proof, tips);
}

function makeOffer({ toCheckpoint, cost: ownCost }: PlannedProof, tips: readonly CollectibleTip[]): ProofOffer {
  const income = sumBigint(tips.map(tip => tip.income));
  const cost = ownCost + sumBigint(tips.map(tip => tip.settlementCost));
  return Object.freeze({ toCheckpoint, income, cost, profit: income - cost, tips });
}

/** Lands all the proofs that pay, and returns what they pay together and what happens to each optional one. */
function project(
  schedule: ProofSchedule,
  market: SortedMarket,
  minProfit: bigint,
): { reviews: Map<string, ProofReview>; profit: bigint } {
  const { first, optional } = schedule;
  const reviews = new Map<string, ProofReview>();
  const kept: OptionalProof[] = [];
  let progress = startAt(market);
  let profit = 0n;
  let longestReady: CheckpointNumber | undefined;

  /** Lands some proofs that do not have to pay, and maybe one that does. */
  const tryToLand = (others: readonly PlannedProof[], proof?: OptionalProof): ProofOffer | undefined => {
    const attempt = { ...progress };
    // The ones that landed before win nothing more, and cost nothing.
    const income = sumBigint(others.map(other => land(other, attempt, market).profit));
    const offer = proof && land(proof, attempt, market);
    if (!offer || offer.profit >= minProfit) {
      progress = attempt;
      profit += income + (offer?.profit ?? 0n);
    }
    return offer;
  };

  tryToLand(first);
  for (const proof of [...optional].sort(compareLanding)) {
    const earlier = getEarlier(schedule, proof);
    const offer = tryToLand(earlier, proof)!;
    if (offer.profit >= minProfit) {
      reviews.set(proof.key, { verdict: 'keep', offer });
      kept.push(proof);
      longestReady = proof.isReady ? proof.toCheckpoint : longestReady;
      continue;
    }
    // Without the longer ones of its epoch, but it still needs those of the epochs before.
    const fromEarlierEpochs = kept.filter(({ fromCheckpoint }) => fromCheckpoint < proof.fromCheckpoint);
    const alone = priceSorted(proof, sortByEnd([...fromEarlierEpochs, ...earlier]), market, minProfit);
    if (alone && longestReady !== undefined && proof.toCheckpoint <= longestReady) {
      reviews.set(proof.key, { verdict: 'wait', offer: alone.offer });
    } else {
      reviews.set(proof.key, { verdict: offer.income - proof.lastCost >= minProfit ? 'expensive' : 'drop', offer });
    }
  }
  tryToLand(sortByEnd(schedule.mandatory));
  return { reviews, profit };
}
