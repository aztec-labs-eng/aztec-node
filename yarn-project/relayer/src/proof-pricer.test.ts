import { CheckpointNumber } from '@aztec-labs/foundation/branded-types';
import { times } from '@aztec-labs/foundation/collection';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { ETH_PER_FEE_ASSET_PRECISION } from '@aztec-labs/stdlib/gas';
import type { ProofSubmissionCost } from '@aztec-labs/stdlib/interfaces/server';

import type { LatencyTip } from './latency-tips.js';
import { type ProofOffer, ProofPricer, type ProofPricingState, projectProvenTip } from './proof-pricer.js';
import { VAULT_GAS } from './vault-costs.js';

const GWEI = 10n ** 9n;
/** AZTEC and ETH are worth the same here, and the protocol takes a tenth of each tip. */
const TIP = 10n ** 18n;
const NET_TIP = 9n * 10n ** 17n;

describe('ProofPricer', () => {
  const proverId = EthAddress.random();
  const submission: ProofSubmissionCost = { gasLimit: 3_000_000n, maxFeePerGas: 5n * GWEI, recordsProof: true };
  let vaultFunds: bigint;
  let owedToProver: bigint;
  let baseFee: bigint;
  /** The base fee that settlements wait for, if it is known. */
  let lowBaseFee: bigint | undefined;

  beforeEach(() => {
    vaultFunds = 10n ** 24n;
    owedToProver = 0n;
    baseFee = 2n * GWEI;
    lowBaseFee = undefined;
  });

  const price = (
    tips: [checkpoint: number, amount: bigint, isExecuted?: boolean][],
    { provenTip = 2, cost = submission } = {},
  ) => {
    const pricer = new ProofPricer({
      proverId,
      maxGasPrice: 10n * GWEI,
      pool: {
        getFeeMarket: () =>
          Promise.resolve({ fees: { maxFeePerGas: 9n * GWEI, maxPriorityFeePerGas: GWEI }, maxFeePerGas: 100n * GWEI }),
      },
      baseFees: { peekLowBaseFee: () => lowBaseFee },
    });
    const state: ProofPricingState = {
      nextBlock: { number: 1n, timestamp: 1n, baseFee },
      ethPerFeeAsset: ETH_PER_FEE_ASSET_PRECISION,
      getVaultFunds: () => Promise.resolve(vaultFunds),
      getClaimable: who => Promise.resolve(who.equals(proverId) ? owedToProver : 0n),
      getTipFeeBps: () => Promise.resolve(1000),
    };
    const open = tips.map(
      ([checkpoint, amount, isExecuted = false]): LatencyTip => ({
        checkpoint: CheckpointNumber(checkpoint),
        amount,
        deadline: 100n,
        isExecuted,
      }),
    );
    return pricer.price(open, CheckpointNumber(provenTip), cost, state);
  };
  const summarize = (offers: ProofOffer[]) =>
    offers.map(({ toCheckpoint, income, tips }) => ({ toCheckpoint, income, tips: tips.length }));

  it('adds up the tips of each prefix after the proven tip, without the share of the protocol', async () => {
    const { offers, getOffer } = await price([
      [1, TIP],
      [2, TIP],
      [3, TIP],
      [3, 2n * TIP],
      [5, TIP],
    ]);
    expect(summarize(offers)).toEqual([
      { toCheckpoint: 3, income: 3n * NET_TIP, tips: 2 },
      { toCheckpoint: 5, income: 4n * NET_TIP, tips: 3 },
    ]);
    expect(getOffer(CheckpointNumber(4)).income).toBe(3n * NET_TIP);
    expect(getOffer(CheckpointNumber(2))).toMatchObject({ income: 0n, tips: [] });
  });

  it('counts the proof and the collection once, and the settlement once per tip', async () => {
    const { offers } = await price([
      [3, TIP],
      [4, TIP],
    ]);
    const proof = 3_000_000n * 5n * GWEI;
    const perGas = 3n * GWEI;
    const costs = [1n, 2n].map(count => proof + (VAULT_GAS.collect.most + count * VAULT_GAS.settle.marginal) * perGas);
    expect(offers.map(({ cost }) => cost)).toEqual(costs);
    expect(offers.map(({ profit }) => profit)).toEqual([NET_TIP - costs[0], 2n * NET_TIP - costs[1]]);
  });

  it('does not count the settlement of what the relayer executed, which had to pay for it already', async () => {
    const [other] = (await price([[3, TIP]])).offers;
    const [executed] = (await price([[3, TIP, true]])).offers;
    expect(other.cost - executed.cost).toBe(VAULT_GAS.settle.marginal * 3n * GWEI);
    expect(executed.income).toBe(other.income);
    expect(summarize((await price([[3, 10n, true]])).offers)).toEqual([{ toCheckpoint: 3, income: 9n, tips: 1 }]);
  });

  it('counts nothing if the transaction with the proof does not record it', async () => {
    const cost = { ...submission, recordsProof: false };
    const { offers, getOffer } = await price([[3, TIP]], { cost });
    expect(offers).toEqual([]);
    expect(getOffer(CheckpointNumber(3))).toMatchObject({ income: 0n, tips: [] });
    expect((await price([[3, TIP]])).offers).toHaveLength(1);
  });

  it('settles at the highest price that the relayer accepts if gas costs more now', async () => {
    baseFee = 50n * GWEI;
    const [{ cost }] = (await price([[3, TIP]])).offers;
    expect(cost).toBe(15_000_000n * GWEI + (VAULT_GAS.collect.most + VAULT_GAS.settle.marginal) * 10n * GWEI);
  });

  it.each([
    ['more than now', 4n * GWEI, 5n],
    ['less than now', GWEI / 2n, undefined],
    ['more than the relayer accepts', 30n * GWEI, 10n],
  ])('settles with the base fee that it waits for, if that is %s', async (_, low, expected) => {
    lowBaseFee = low;
    const gasPrice = expected ? expected * GWEI : low + GWEI;
    const [{ cost }] = (await price([[3, TIP]])).offers;
    // The transaction with the proof does not wait.
    expect(cost).toBe(15_000_000n * GWEI + (VAULT_GAS.collect.most + VAULT_GAS.settle.marginal) * gasPrice);
  });

  it('ignores the tips that are worth less than their settlement', async () => {
    const settlement = VAULT_GAS.settle.marginal * 3n * GWEI;
    const { offers } = await price([
      [3, settlement],
      // Only without the share of the protocol.
      [4, settlement + 1n],
      [5, settlement * 2n],
    ]);
    expect(summarize(offers)).toEqual([{ toCheckpoint: 5, income: (settlement * 18n) / 10n, tips: 1 }]);
  });

  it('only counts what the vault has the funds for, after what it owes to the prover', async () => {
    owedToProver = 5n * TIP;
    vaultFunds = 5n * TIP + NET_TIP;
    const tips: [number, bigint][] = [
      [3, TIP],
      [4, TIP],
    ];
    expect(summarize((await price(tips)).offers)).toEqual([{ toCheckpoint: 3, income: NET_TIP, tips: 1 }]);
    vaultFunds = 4n * TIP;
    expect((await price(tips)).offers).toEqual([]);
  });

  describe('says how many checkpoints a proof has to add', () => {
    const cost = { ...submission, maxFeePerGas: 0n };
    /** The tips are worth 1, 2 and 4 ETH in checkpoints 3, 5 and 6, with next to no costs. */
    const tips: [number, bigint][] = [
      [3, TIP],
      [5, 2n * TIP],
      [6, 4n * TIP],
    ];
    const getMinimumNew = async (toCheckpoint: number, minProfit: bigint, provenTip = 2) =>
      (await price(tips, { provenTip, cost })).getMinimumNew(CheckpointNumber(toCheckpoint), minProfit);

    it.each([
      { minProfit: 3n * NET_TIP, minimumNew: 1 },
      { minProfit: 5n * NET_TIP, minimumNew: 2 },
      { minProfit: 6n * NET_TIP, minimumNew: 4 },
      { minProfit: 7n * NET_TIP, minimumNew: undefined },
    ])('$minimumNew for a profit of $minProfit', async ({ minProfit, minimumNew }) => {
      await expect(getMinimumNew(6, minProfit)).resolves.toEqual(minimumNew);
    });

    it('up to the last tip that pays, if the proof goes further', async () => {
      await expect(getMinimumNew(8, 3n * NET_TIP)).resolves.toEqual(3);
      await expect(getMinimumNew(8, 5n * NET_TIP)).resolves.toEqual(4);
    });

    it('without the tips that others win, or that the proof does not reach', async () => {
      await expect(getMinimumNew(6, 5n * NET_TIP, 4)).resolves.toEqual(2);
      await expect(getMinimumNew(6, 5n * NET_TIP, 5)).resolves.toBeUndefined();
      await expect(getMinimumNew(5, 3n * NET_TIP)).resolves.toBeUndefined();
      await expect(getMinimumNew(5, 2n * NET_TIP)).resolves.toEqual(3);
    });

    it('with what the proof costs now', async () => {
      const expensive = { ...submission, maxFeePerGas: 500n * GWEI };
      const { getMinimumNew } = await price(tips, { cost: expensive });
      expect(getMinimumNew(CheckpointNumber(6), 3n * NET_TIP)).toEqual(2);
      expect(getMinimumNew(CheckpointNumber(6), 5n * NET_TIP)).toEqual(4);
      expect(getMinimumNew(CheckpointNumber(6), 6n * NET_TIP)).toBeUndefined();
    });
  });

  it('counts the highest tips if there are too many', async () => {
    const small = times(1000, (): [number, bigint] => [3, TIP]);
    const { offers } = await price([...small, [4, 100n * TIP]]);
    expect(offers.at(-1)!.tips.length).toBeLessThan(1000);
    expect(offers.at(-1)!.income - offers[0].income).toBe(100n * NET_TIP);
  });
});

describe('projectProvenTip', () => {
  const project = (proven: number, ...ranges: [number, number][]) =>
    projectProvenTip(
      CheckpointNumber(proven),
      ranges.map(([from, to]) => ({ fromCheckpoint: CheckpointNumber(from), toCheckpoint: CheckpointNumber(to) })),
    );

  it('advances with the proofs that follow from each other', () => {
    expect(project(2)).toBe(2);
    expect(project(2, [3, 4], [3, 6], [7, 9])).toBe(9);
  });

  it('does not advance past a gap, nor go back', () => {
    expect(project(2, [5, 8])).toBe(2);
    expect(project(4, [1, 3])).toBe(4);
  });
});
