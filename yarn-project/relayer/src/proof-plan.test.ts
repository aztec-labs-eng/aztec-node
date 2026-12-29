import { CheckpointNumber } from '@aztec-labs/foundation/branded-types';
import { times } from '@aztec-labs/foundation/collection';

import {
  type CollectibleTip,
  type OptionalProof,
  type PlannedProof,
  type ProofSchedule,
  type TipMarket,
  chooseProof,
  getEarlier,
  priceProof,
  reviewProofs,
} from './proof-plan.js';

const MIN_PROFIT = 10n;
const MARGIN = 5n;
/** What each proof costs, unless the test says something else. */
const COST = 20n;
/** Enough for the minimum and the margin of a proof. */
const PAYS = 40n;

/** Each epoch has 16 checkpoints, from checkpoint 1. A tip is worth the same in wei as in AZTEC, and costs 1 to settle. */
describe('proof plan', () => {
  let proven: number;
  let funds: bigint;
  let tips: CollectibleTip[];

  beforeEach(() => {
    [proven, funds, tips] = [5, 1_000_000n, []];
  });

  const addTip = (checkpoint: number, income: bigint, deadline = 1000n) => {
    const tip: CollectibleTip = {
      id: `${tips.length}`,
      checkpoint: CheckpointNumber(checkpoint),
      deadline,
      netAmount: income,
      income,
      settlementCost: 1n,
    };
    tips.push(tip);
    return tip;
  };
  const getMarket = (): TipMarket => ({ proven: CheckpointNumber(proven), tips, funds });
  const proofTo = (toCheckpoint: number, landsAt = 100n, cost = COST): PlannedProof => ({
    key: `to-${toCheckpoint}`,
    fromCheckpoint: CheckpointNumber(Math.floor((toCheckpoint - 1) / 16) * 16 + 1),
    toCheckpoint: CheckpointNumber(toCheckpoint),
    landsAt,
    cost,
  });
  const madeAnyway = (toCheckpoint: number) => proofTo(toCheckpoint, 0n, 0n);
  const making = (toCheckpoint: number, overrides: Partial<OptionalProof> = {}): OptionalProof => ({
    ...proofTo(toCheckpoint),
    isReady: false,
    ...overrides,
  });
  const ready = (toCheckpoint: number, overrides: Partial<OptionalProof> = {}) =>
    making(toCheckpoint, { isReady: true, landsAt: 50n, ...overrides });
  const schedule = (overrides: Partial<ProofSchedule> = {}): ProofSchedule => ({
    first: [],
    mandatory: [],
    optional: [],
    ...overrides,
  });

  const review = (...args: Parameters<typeof schedule>) =>
    Object.fromEntries(
      [...reviewProofs(schedule(...args), getMarket(), MIN_PROFIT)].map(([key, { verdict, offer }]) => [
        key,
        [verdict, offer.income],
      ]),
    );
  const choose = (candidates: number[], ...args: Parameters<typeof schedule>) =>
    chooseProof(
      schedule(...args),
      candidates.map(to => proofTo(to)),
      getMarket(),
      MIN_PROFIT,
      MARGIN,
    )?.candidate.toCheckpoint;
  const price = (proof: PlannedProof, earlier: PlannedProof[] = []) => {
    const result = priceProof(proof, earlier, getMarket(), MIN_PROFIT);
    return result && { income: result.offer.income, minimumNew: result.minimumNew };
  };

  describe('with a proof up to checkpoint 7 on its way', () => {
    beforeEach(() => {
      addTip(6, 50n);
      addTip(7, 50n);
    });

    it('starts a longer one if the tips after the first one pay for it', () => {
      addTip(9, PAYS);
      expect(choose([9, 10], { optional: [making(7)] })).toBe(9);
      expect(review({ optional: [making(7), making(9)] })).toEqual({ 'to-7': ['keep', 100n], 'to-9': ['keep', PAYS] });
    });

    it('does not start one that only pays with the tips of the first one', () => {
      addTip(9, PAYS - 10n);
      expect(choose([9, 10], { optional: [making(7)] })).toBeUndefined();
      expect(choose([7, 9, 10])).toBe(9);
    });

    it('gives a longer one its own tips again if the first one ends', () => {
      addTip(9, PAYS);
      expect(review({ optional: [making(9)] })).toEqual({ 'to-9': ['keep', 100n + PAYS] });
    });

    it('goes on after someone else proves part of it', () => {
      proven = 6;
      addTip(9, PAYS);
      expect(review({ optional: [making(7), making(9)] })).toEqual({ 'to-7': ['keep', 50n], 'to-9': ['keep', PAYS] });
      expect(review({ optional: [making(9)] })).toEqual({ 'to-9': ['keep', 50n + PAYS] });
    });

    it('has no use for the first one, and only that, if someone else proves all of it', () => {
      proven = 7;
      addTip(9, PAYS);
      expect(review({ optional: [making(7), making(9)] })).toEqual({
        'to-7': ['obsolete', 0n],
        'to-9': ['keep', PAYS],
      });
    });

    it('earns too little with the longer one if its own tips are gone', () => {
      expect(review({ optional: [making(7), making(9)] })).toEqual({
        'to-7': ['keep', 100n],
        'to-9': ['unprofitable', 0n],
      });
    });

    it('lets the longer one go first if both are ready, and keeps the first one in case that one is not sent', () => {
      addTip(9, PAYS);
      expect(review({ optional: [ready(7), ready(9)] })).toEqual({
        'to-7': ['wait', 100n],
        'to-9': ['keep', 100n + PAYS],
      });
      expect(review({ optional: [making(7), ready(9)] })).toMatchObject({ 'to-7': ['wait', 100n] });
    });

    it('lets the one of an earlier epoch go first if both are ready, although the other one is longer', () => {
      [proven, tips] = [15, []];
      addTip(16, PAYS);
      addTip(18, 2n * PAYS);
      const both = { 'to-16': ['keep', PAYS], 'to-18': ['keep', 2n * PAYS] };
      expect(review({ optional: [ready(18), ready(16)] })).toEqual(both);
      expect(review({ optional: [ready(18), making(16)] })).toEqual(both);
      addTip(17, PAYS);
      expect(review({ optional: [ready(17), ready(18), ready(16)] })).toEqual({
        'to-16': ['keep', PAYS],
        'to-17': ['wait', PAYS],
        'to-18': ['keep', 3n * PAYS],
      });
    });

    it('counts what a mandatory one wins once the one of the epoch before it is proven', () => {
      [proven, tips] = [15, []];
      addTip(18, PAYS);
      addTip(20, PAYS);
      const others = { first: [madeAnyway(18)], mandatory: [madeAnyway(16)] };
      expect(review({ ...others, optional: [making(20)] })).toEqual({ 'to-20': ['keep', PAYS] });
      expect(price(proofTo(20), getEarlier(schedule(others), proofTo(20)))).toEqual({ income: PAYS, minimumNew: 1 });
    });

    it('sends the shorter one if the longer one costs too much now', () => {
      addTip(9, PAYS);
      const expensive = ready(9, { cost: 1000n });
      expect(review({ optional: [ready(7), expensive] })).toEqual({
        'to-7': ['keep', 100n],
        'to-9': ['unprofitable', 100n + PAYS],
      });
    });

    it('gives the tips of one that costs too much now to the longer one', () => {
      addTip(9, 5n);
      const expensive = making(7, { cost: 1000n });
      expect(review({ optional: [expensive, making(9)] })).toEqual({
        'to-7': ['unprofitable', 100n],
        'to-9': ['keep', 105n],
      });
    });
  });

  describe('starts', () => {
    it('the one that earns the most, and then the ones that still add enough', () => {
      addTip(6, PAYS);
      addTip(8, PAYS);
      expect(choose([6, 8])).toBe(8);
      expect(choose([6, 9], { optional: [making(8)] })).toBeUndefined();
    });

    it('nothing below the minimum and the margin', () => {
      addTip(6, COST + 1n + MIN_PROFIT + MARGIN - 1n);
      expect(choose([6])).toBeUndefined();
      addTip(6, 2n);
      expect(choose([6])).toBe(6);
    });

    it('a shorter one only for the tips that the longer one would miss', () => {
      addTip(7, 100n);
      const late = making(10, { landsAt: 500n });
      addTip(10, PAYS);
      expect(choose([7], { optional: [late] })).toBeUndefined();
      addTip(6, PAYS, 300n);
      expect(choose([7], { optional: [late] })).toBe(7);
    });

    it('none that would keep another one from paying', () => {
      addTip(7, 100n);
      addTip(6, 100n, 300n);
      const late = making(10, { landsAt: 500n });
      expect(choose([7], { optional: [late] })).toBeUndefined();
    });

    it('a proof of the next epoch once the last one of this epoch is on its way', () => {
      addTip(16, PAYS);
      addTip(18, PAYS);
      expect(choose([18])).toBeUndefined();
      expect(choose([18], { optional: [making(16)] })).toBe(18);
    });

    it('none that only pays because of what it opens', () => {
      addTip(18, 1000n);
      const next = making(18);
      expect(choose([16], { optional: [next] })).toBeUndefined();
      addTip(16, PAYS);
      expect(choose([16], { optional: [next] })).toBe(16);
    });

    it('nothing for what the prover does in any case', () => {
      addTip(6, 100n);
      expect(choose([6, 7], { mandatory: [madeAnyway(8)] })).toBeUndefined();
      expect(choose([6, 7], { first: [madeAnyway(6)] })).toBeUndefined();
      addTip(9, PAYS);
      expect(choose([6, 9], { mandatory: [madeAnyway(8)] })).toBe(9);
    });

    it('nothing for tips that expire before the proof lands', () => {
      addTip(6, PAYS, 99n);
      expect(choose([6])).toBeUndefined();
      addTip(6, PAYS, 100n);
      expect(choose([6])).toBe(6);
    });
  });

  describe('counts', () => {
    it('the highest tips of each proof, even if those of another one are higher', () => {
      times(60, () => addTip(9, 1000n));
      addTip(7, PAYS);
      expect(review({ optional: [making(7), making(9)] })).toEqual({
        'to-7': ['keep', PAYS],
        'to-9': ['keep', 50_000n],
      });
    });

    it('what the vault can pay once for all the proofs', () => {
      addTip(6, 100n);
      addTip(9, 100n);
      funds = 199n;
      expect(review({ optional: [making(7), making(9)] })).toEqual({
        'to-7': ['keep', 100n],
        'to-9': ['unprofitable', 0n],
      });
      expect(review({ first: [madeAnyway(6)], optional: [making(9)] })).toEqual({ 'to-9': ['unprofitable', 0n] });
    });

    it('each tip at most once, and never less in total after a start', () => {
      let seed = 1;
      const random = (max: number) => (seed = (seed * 48271) % 2147483647) % max;
      for (let round = 0; round < 200; round++) {
        tips = [];
        proven = random(6);
        funds = BigInt(500 + random(3000));
        times(20, () => addTip(1 + random(20), BigInt(2 + random(120)), BigInt(random(1000))));
        const optional: OptionalProof[] = [];
        for (;;) {
          const first = random(2) ? [madeAnyway(3)] : [];
          const candidates = times(20, i => proofTo(i + 1, BigInt(random(600)))).filter(
            ({ key }) => !optional.some(proof => proof.key === key),
          );
          const chosen = chooseProof(schedule({ first, optional }), candidates, getMarket(), MIN_PROFIT, MARGIN);
          if (!chosen) {
            break;
          }
          const getKept = () =>
            [...reviewProofs(schedule({ first, optional }), getMarket(), MIN_PROFIT).values()]
              .filter(({ verdict }) => verdict === 'keep')
              .map(({ offer }) => offer);
          const before = getKept();
          optional.push({ ...chosen.candidate, isReady: false });
          const after = getKept();
          expect(after).toHaveLength(before.length + 1);
          const counted = after.flatMap(offer => offer.tips.map(({ id }) => id));
          expect(new Set(counted).size).toBe(counted.length);
        }
      }
    });
  });

  describe('before a signature', () => {
    beforeEach(() => {
      addTip(6, 50n);
      addTip(9, 50n);
    });

    it('says how many checkpoints have to be new for the proof to pay', () => {
      expect(price(proofTo(9))).toEqual({ income: 100n, minimumNew: 1 });
      expect(price(proofTo(10))).toEqual({ income: 100n, minimumNew: 2 });
      expect(price(proofTo(10, 50n, 60n))).toEqual({ income: 100n, minimumNew: 5 });
      expect(price(proofTo(10, 50n, 100n))).toBeUndefined();
    });

    it('leaves out the tips of what can still land before', () => {
      expect(price(proofTo(9), [proofTo(7)])).toEqual({ income: 50n, minimumNew: 1 });
      expect(price(proofTo(9, 50n, 60n), [proofTo(7)])).toBeUndefined();
      expect(price(proofTo(9), [proofTo(9)])).toBeUndefined();
    });

    it('counts nothing for a proof that does not follow from what is proven', () => {
      addTip(18, 100n);
      expect(price(proofTo(18))).toBeUndefined();
      expect(price(proofTo(18), [proofTo(16)])).toEqual({ income: 100n, minimumNew: 1 });
    });
  });
});
