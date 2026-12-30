import { BlockNumber, CheckpointNumber } from '@aztec-labs/foundation/branded-types';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { ETH_PER_FEE_ASSET_PRECISION } from '@aztec-labs/stdlib/gas';

import type { ExecutionReceipt } from './l1-state.js';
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
  /** Who executed each request, and what the vault has to pay for it. */
  let receipts: Map<string, ExecutionReceipt>;
  const payee = EthAddress.random();

  beforeEach(() => {
    [vaultFunds, owedToProver, baseFee, lowBaseFee, receipts] = [10n ** 24n, 0n, 2n * GWEI, undefined, new Map()];
  });

  const price = (
    tips: [checkpoint: number, amount: bigint, overrides?: Partial<LatencyTip>][],
    proven = 2,
    feeAssetPriceModifier?: bigint,
  ) => {
    const pricer = new ProofPricer({
      proverId,
      isOurs: address => address.equals(payee),
      maxGasPrice: 10n * GWEI,
      pool: {
        getFeeMarket: () =>
          Promise.resolve({ executionPriorityFee: 50n * GWEI, settlementPriorityFee: GWEI, maxFeePerGas: 100n * GWEI }),
      },
      baseFees: { peekLowBaseFee: () => lowBaseFee },
    });
    const state: ProofPricingState = {
      nextBlock: { number: 1n, timestamp: 1n, baseFee },
      ethPerFeeAsset: ETH_PER_FEE_ASSET_PRECISION / 2n,
      getVaultFunds: () => Promise.resolve(vaultFunds),
      getClaimable: who => Promise.resolve(who.equals(proverId) ? owedToProver : 0n),
      getTipFeeBps: () => Promise.resolve(1000),
      getExecutor: () => Promise.resolve('0xe0'),
      getReceipt: (_, id) => Promise.resolve(receipts.get(id.toString())),
      getTipFeesBps: deadlines => Promise.resolve(new Map(deadlines.map(d => [d, d > 200n ? 2000 : 1000]))),
    };
    const open = tips.map(
      ([checkpoint, amount, overrides], i): LatencyTip => ({
        id: new Fr(i).toString(),
        checkpoint: CheckpointNumber(checkpoint),
        amount,
        deadline: 100n,
        blockNumber: BlockNumber(checkpoint),
        blockHash: '0x',
        ...overrides,
      }),
    );
    return pricer.price(open, CheckpointNumber(proven), state, feeAssetPriceModifier);
  };

  it('counts the tips that are not won yet, without the share of the protocol', async () => {
    const { proven, tips } = await price([
      [2, TIP],
      [3, TIP],
      [5, TIP, { deadline: 300n }],
    ]);
    expect(proven).toBe(2);
    expect(tips).toEqual([
      {
        id: new Fr(1).toString(),
        checkpoint: 3,
        deadline: 100n,
        netAmount: NET_TIP,
        income: NET_TIP / 2n,
        settlementCost: SETTLEMENT,
      },
      {
        id: new Fr(2).toString(),
        checkpoint: 5,
        deadline: 300n,
        netAmount: 8n * 10n ** 17n,
        income: 4n * 10n ** 17n,
        settlementCost: SETTLEMENT,
      },
    ]);
  });

  describe('for a request that the relayer signed an execution for', () => {
    const execution = { executionAuthorityId: 0, relayTip: 0n, deadline: 100n };
    /** Returns what counts as the settlement of the request. */
    const getSettlementCost = async (terms = execution) =>
      (await price([[3, TIP, { execution: terms }]])).tips[0].settlementCost;
    const execute = (who: EthAddress, gasPayment: bigint) =>
      receipts.set(new Fr(0).toString(), { payee: who, gasPayment });

    it('does not count the settlement if L1 has the execution, and its payment is worth the settlement', async () => {
      execute(payee, SETTLEMENT * 2n + 2n);
      await expect(getSettlementCost()).resolves.toBe(0n);
      const { tips } = await price([[3, 10n, { execution }]]);
      expect(tips).toMatchObject([{ netAmount: 9n, income: 4n, settlementCost: 0n }]);
      execute(payee, 0n);
      await expect(getSettlementCost({ ...execution, relayTip: SETTLEMENT * 3n })).resolves.toBe(0n);
    });

    it('counts it if L1 does not have the execution, because it missed its block or reverted', async () => {
      await expect(getSettlementCost()).resolves.toBe(SETTLEMENT);
    });

    it('counts it if somebody else executed the request', async () => {
      execute(EthAddress.random(), TIP);
      await expect(getSettlementCost()).resolves.toBe(SETTLEMENT);
    });

    it('counts it if the payment for the execution is not worth the settlement now', async () => {
      execute(payee, SETTLEMENT * 2n);
      await expect(getSettlementCost()).resolves.toBe(SETTLEMENT);
    });
  });

  it.each([
    ['higher', 100n, 0n],
    ['lower', -100n, SETTLEMENT],
  ])('counts the tips and the executions at a %s price if a proposal leaves that one', async (_, modifier, cost) => {
    receipts.set(new Fr(0).toString(), { payee, gasPayment: SETTLEMENT * 2n });
    const execution = { executionAuthorityId: 0, relayTip: 0n, deadline: 100n };
    const { tips } = await price([[3, TIP, { execution }]], 2, modifier);
    const income = (NET_TIP * (10_000n + modifier)) / 20_000n;
    expect(tips).toMatchObject([{ netAmount: NET_TIP, income, settlementCost: cost }]);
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
