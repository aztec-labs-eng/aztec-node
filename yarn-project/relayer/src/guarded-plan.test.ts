import { CheckpointNumber } from '@aztec-labs/foundation/branded-types';
import { times } from '@aztec-labs/foundation/collection';
import { MIN_ETH_PER_FEE_ASSET } from '@aztec-labs/stdlib/gas';

import {
  type ExitIncome,
  type GuardedTerms,
  computeLowestPrice,
  computeNeeded,
  fitExits,
  sumWeights,
  weighExits,
} from './guarded-plan.js';
import type { CollectibleTip } from './proof-plan.js';

/** With this price, AZTEC and ETH are worth the same. */
const PRICE = 10n ** 12n;
const DEADLINE = 1000n;
/** All that a proof costs, with what the operator wants to earn. */
const GAS = { proof: 6n, check: 2n, maxFeePerGas: 1n };

describe('what exits have to add for a proof to pay', () => {
  const makeTip = (overrides: Partial<CollectibleTip> = {}): CollectibleTip => ({
    id: 'tip',
    checkpoint: CheckpointNumber(1),
    deadline: DEADLINE,
    netAmount: 7n,
    income: 7n,
    settlementCost: 1n,
    ...overrides,
  });

  const makeOffer = (...tips: CollectibleTip[]) => ({
    toCheckpoint: CheckpointNumber(2),
    income: tips.reduce((total, { income }) => total + income, 0n),
    cost: 0n,
    profit: 0n,
    tips,
  });

  /** A proof that costs 10 with its profit, and whose latency tips are worth 6. */
  const makeTerms = (overrides: Partial<GuardedTerms> = {}): GuardedTerms => ({
    provenBefore: CheckpointNumber(0),
    ethPerFeeAsset: PRICE,
    offer: makeOffer(makeTip()),
    funds: 1000n,
    collectionCost: 1n,
    settlementCost: 0n,
    minProfit: 1n,
    minExitProfit: 0n,
    lastDeadline: 10n * DEADLINE,
    getOtherProofTime: () => DEADLINE + 1n,
    ...overrides,
  });

  const makeExit = (weight: bigint, overrides: Partial<ExitIncome> = {}): ExitIncome => ({
    id: `exit-${weight}`,
    checkpoint: CheckpointNumber(1),
    deadline: DEADLINE,
    owed: 10n,
    minGasPayment: 5n,
    netRelayTip: 5n,
    maxCost: 10n - weight,
    ...overrides,
  });

  const getWeights = (exits: ExitIncome[], terms: GuardedTerms) => weighExits(exits, terms).map(({ weight }) => weight);

  it.each([
    [1, [4], true],
    [1, [3, 1], true],
    [1, [3], false],
    [1, [1], false],
    [2, [4], false],
    [2, [3, 1], false],
    [2, [4, 1], true],
  ])('pays with a profit of %i and exits of %j: %s', async (minProfit, weights, expected) => {
    const terms = makeTerms({ minProfit: BigInt(minProfit) });
    const exits = weighExits(
      weights.map(weight => makeExit(BigInt(weight))),
      terms,
    );
    const fitted = await fitExits(exits, computeNeeded(terms, GAS), () => Promise.resolve(true));
    expect(fitted !== undefined).toBe(expected);
  });

  it('is all of the cost and the profit without latency tips', () => {
    expect(computeNeeded(makeTerms({ offer: makeOffer() }), GAS)).toEqual(10n);
  });

  it('counts what the operator wants from each exit neither for the proof nor twice', () => {
    const exits = [4n, 3n, 2n].map(weight => makeExit(weight));
    // The last one only earns what the operator wants from it.
    expect(getWeights(exits, makeTerms({ minExitProfit: 2n }))).toEqual([2n, 1n]);
    expect(computeNeeded(makeTerms({ minExitProfit: 2n }), GAS)).toEqual(4n);
  });

  it('counts the settlement of a request with both tips once', () => {
    const exit = makeExit(4n, { id: 'tip' });
    expect(getWeights([exit], makeTerms({ settlementCost: 1n }))).toEqual([4n]);
    expect(getWeights([{ ...exit, id: 'other' }], makeTerms({ settlementCost: 1n }))).toEqual([3n]);
  });

  describe('for exits that would not be lost', () => {
    it.each([
      ['that another proof is in time for', { getOtherProofTime: () => DEADLINE }],
      ['that are proven already', { provenBefore: CheckpointNumber(1) }],
      ['whose fee can still change', { lastDeadline: DEADLINE - 1n }],
    ])('does not count those %s', (_, overrides) => {
      expect(getWeights([makeExit(4n)], makeTerms(overrides))).toEqual([]);
    });

    it('does not count those that the proof does not have', () => {
      expect(getWeights([makeExit(4n, { checkpoint: CheckpointNumber(3) })], makeTerms())).toEqual([]);
    });

    it('looks at the checkpoint of each one', () => {
      const exits = [makeExit(4n), makeExit(3n, { checkpoint: CheckpointNumber(2) })];
      const getOtherProofTime = (checkpoint: number) => (checkpoint === 1 ? DEADLINE : DEADLINE + 1n);
      expect(getWeights(exits, makeTerms({ getOtherProofTime }))).toEqual([3n]);
    });
  });

  it('leaves out what the vault cannot pay, those that earn less first', () => {
    const exits = [makeExit(1n), makeExit(4n, { owed: 15n }), makeExit(3n)];
    expect(getWeights(exits, makeTerms({ funds: 20n }))).toEqual([4n]);
    expect(getWeights(exits, makeTerms({ funds: 25n }))).toEqual([4n, 3n]);
  });

  it('has no more exits than a bundle can', () => {
    const exits = times(12, i => makeExit(BigInt(i + 1)));
    expect(getWeights(exits, makeTerms())).toEqual([12n, 11n, 10n, 9n, 8n, 7n, 6n, 5n]);
  });

  it('leaves out the exits that earn the least until the rest fit, if the proof does not need them', async () => {
    const exits = weighExits([makeExit(4n), makeExit(3n), makeExit(1n)], makeTerms());
    const fit = (needed: bigint, limit: number) =>
      fitExits(exits, needed, all => Promise.resolve(all.length <= limit || undefined));
    const getFitted = async (needed: bigint, limit: number) =>
      (await fit(needed, limit))?.exits.map(({ weight }) => weight);
    await expect(getFitted(4n, 3)).resolves.toEqual([4n, 3n, 1n]);
    await expect(getFitted(4n, 2)).resolves.toEqual([4n, 3n]);
    await expect(getFitted(4n, 1)).resolves.toEqual([4n]);
    await expect(getFitted(5n, 1)).resolves.toBeUndefined();
    expect(sumWeights(exits)).toEqual(8n);
  });

  it('prices with what the next proposal can lower the price to, rounded as the rollup does', () => {
    expect(computeLowestPrice(1_000_000n)).toEqual(990_000n);
    expect(computeLowestPrice(1_000_001n)).toEqual(990_000n);
    expect(computeLowestPrice(MIN_ETH_PER_FEE_ASSET)).toEqual(MIN_ETH_PER_FEE_ASSET);
  });
});
