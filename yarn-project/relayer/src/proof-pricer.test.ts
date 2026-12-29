import { CheckpointNumber } from '@aztec-labs/foundation/branded-types';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { ETH_PER_FEE_ASSET_PRECISION } from '@aztec-labs/stdlib/gas';

import type { LatencyTip } from './latency-tips.js';
import { ProofPricer, type ProofPricingState } from './proof-pricer.js';
import { VAULT_GAS } from './vault-costs.js';

const GWEI = 10n ** 9n;
/** AZTEC is worth half of ETH here, and the protocol takes a tenth of each tip, or a fifth of the ones after 200. */
const TIP = 10n ** 18n;
const NET_TIP = 9n * 10n ** 17n;
const SETTLEMENT = VAULT_GAS.settle.marginal * 3n * GWEI;

describe('ProofPricer', () => {
  const proverId = EthAddress.random();
  let vaultFunds: bigint;
  let owedToProver: bigint;
  let baseFee: bigint;
  /** The base fee that settlements wait for, if it is known. */
  let lowBaseFee: bigint | undefined;

  beforeEach(() => {
    [vaultFunds, owedToProver, baseFee, lowBaseFee] = [10n ** 24n, 0n, 2n * GWEI, undefined];
  });

  const price = (tips: [checkpoint: number, amount: bigint, overrides?: Partial<LatencyTip>][], proven = 2) => {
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
      ethPerFeeAsset: ETH_PER_FEE_ASSET_PRECISION / 2n,
      getVaultFunds: () => Promise.resolve(vaultFunds),
      getClaimable: who => Promise.resolve(who.equals(proverId) ? owedToProver : 0n),
      getTipFeesBps: deadlines => Promise.resolve(new Map(deadlines.map(d => [d, d > 200n ? 2000 : 1000]))),
    };
    const open = tips.map(
      ([checkpoint, amount, overrides], i): LatencyTip => ({
        id: `${i}`,
        checkpoint: CheckpointNumber(checkpoint),
        amount,
        deadline: 100n,
        isExecuted: false,
        ...overrides,
      }),
    );
    return pricer.price(open, CheckpointNumber(proven), state);
  };

  it('counts the tips that are not won yet, without the share of the protocol', async () => {
    const { proven, tips } = await price([
      [2, TIP],
      [3, TIP],
      [5, TIP, { deadline: 300n }],
    ]);
    expect(proven).toBe(2);
    expect(tips).toEqual([
      { id: '1', checkpoint: 3, deadline: 100n, netAmount: NET_TIP, income: NET_TIP / 2n, settlementCost: SETTLEMENT },
      {
        id: '2',
        checkpoint: 5,
        deadline: 300n,
        netAmount: 8n * 10n ** 17n,
        income: 4n * 10n ** 17n,
        settlementCost: SETTLEMENT,
      },
    ]);
  });

  it('does not count the settlement of what the relayer executed, which had to pay for it already', async () => {
    const { tips } = await price([[3, 10n, { isExecuted: true }]]);
    expect(tips).toMatchObject([{ netAmount: 9n, income: 4n, settlementCost: 0n }]);
  });

  it.each([
    ['more than now', 4n * GWEI, 5n],
    ['less than now', GWEI / 2n, undefined],
    ['more than the relayer accepts', 30n * GWEI, 10n],
  ])('settles with the base fee that it waits for, if that is %s', async (_, low, expected) => {
    lowBaseFee = low;
    const gasPrice = expected ? expected * GWEI : low + GWEI;
    const { tips, getFixedCost } = await price([[3, TIP]]);
    expect(tips[0].settlementCost).toBe(VAULT_GAS.settle.marginal * gasPrice);
    // The transaction with the proof does not wait.
    expect(getFixedCost({ gasLimit: 3_000_000n, maxFeePerGas: 5n * GWEI, recordsProof: true })).toBe(
      15_000_000n * GWEI + VAULT_GAS.collect.most * gasPrice,
    );
  });

  it('ignores the tips that are worth less than their settlement', async () => {
    const { tips } = await price([
      [3, SETTLEMENT * 2n],
      // Only without the share of the protocol.
      [4, SETTLEMENT * 2n + 2n],
      [5, SETTLEMENT * 3n],
    ]);
    expect(tips.map(({ checkpoint }) => checkpoint)).toEqual([5]);
  });

  it('adds the collection to the most that the transaction can cost', async () => {
    const submission = { gasLimit: 3_000_000n, maxFeePerGas: 5n * GWEI, recordsProof: true };
    const { getFixedCost } = await price([[3, TIP]]);
    expect(getFixedCost(submission)).toBe(15_000_000n * GWEI + VAULT_GAS.collect.most * 3n * GWEI);
    expect((await price([])).getFixedCost(submission)).toBe(getFixedCost(submission));
  });

  it('settles and collects at the highest price that the relayer accepts if gas costs more now', async () => {
    baseFee = 50n * GWEI;
    const { tips, getFixedCost } = await price([[3, TIP]]);
    expect(tips[0].settlementCost).toBe(VAULT_GAS.settle.marginal * 10n * GWEI);
    expect(getFixedCost({ gasLimit: 0n, maxFeePerGas: 0n, recordsProof: true })).toBe(
      VAULT_GAS.collect.most * 10n * GWEI,
    );
  });

  it('only has what the vault does not owe to the prover yet', async () => {
    [vaultFunds, owedToProver] = [7n * TIP, 5n * TIP];
    expect((await price([[3, TIP]])).funds).toBe(2n * TIP);
    vaultFunds = 4n * TIP;
    expect((await price([[3, TIP]])).funds).toBe(0n);
  });
});
