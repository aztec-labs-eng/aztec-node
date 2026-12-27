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

  beforeEach(() => {
    vaultFunds = 10n ** 24n;
    owedToProver = 0n;
    baseFee = 2n * GWEI;
  });

  const price = (
    tips: [checkpoint: number, amount: bigint, isExecuted?: boolean][],
    { provenTip = 2, recordProofs = false, cost = submission, maxFeePerGas = 100n * GWEI } = {},
  ) => {
    const pricer = new ProofPricer({
      proverId,
      recordProofs,
      maxGasPrice: 10n * GWEI,
      pool: {
        getFeeMarket: () =>
          Promise.resolve({ fees: { maxFeePerGas: 9n * GWEI, maxPriorityFeePerGas: GWEI }, maxFeePerGas }),
      },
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

  it('counts the record if the transaction with the proof does not make it', async () => {
    const [recorded] = (await price([[3, TIP]], { recordProofs: true })).offers;
    const cost = { ...submission, recordsProof: false };
    const [apart] = (await price([[3, TIP]], { recordProofs: true, cost })).offers;
    expect(apart.cost - recorded.cost).toBe(VAULT_GAS.record.most * 3n * GWEI);
  });

  it('counts nothing if nobody records the proof', async () => {
    const cost = { ...submission, recordsProof: false };
    expect((await price([[3, TIP]], { cost })).offers).toEqual([]);
    // The relayer does not record proofs at this price, and a record cannot wait.
    baseFee = 10n * GWEI;
    expect((await price([[3, TIP]], { cost, recordProofs: true })).offers).toEqual([]);
    expect((await price([[3, TIP]])).offers).toHaveLength(1);
  });

  it('counts nothing if a record would cost more per gas than any transaction can', async () => {
    const cost = { ...submission, recordsProof: false };
    const limits = { cost, recordProofs: true };
    expect((await price([[3, TIP]], { ...limits, maxFeePerGas: 3n * GWEI })).offers).toHaveLength(1);
    expect((await price([[3, TIP]], { ...limits, maxFeePerGas: 2n * GWEI })).offers).toEqual([]);
  });

  it('settles at the highest price that the relayer accepts if gas costs more now', async () => {
    baseFee = 50n * GWEI;
    const [{ cost }] = (await price([[3, TIP]])).offers;
    expect(cost).toBe(15_000_000n * GWEI + (VAULT_GAS.collect.most + VAULT_GAS.settle.marginal) * 10n * GWEI);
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
