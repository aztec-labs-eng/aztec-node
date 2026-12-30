import { type RelayMarket, quoteExecution, subtractTipFee } from '@aztec-labs/relay-lib';
import { parseGwei } from 'viem';

import { computeProfit, estimateRelayPrice } from './call-price.js';
import { DEFAULT_RELAY_SETTLEMENT_CONFIG, resolveRelaySettlementConfig } from './settlement-config.js';
import { estimateSettlementCost } from './vault-costs.js';

const GWEI = parseGwei('1');
const { maxGasPrice: DEFAULT_MAX_GAS_PRICE } = resolveRelaySettlementConfig({
  relayerSettlementMaxGasPriceGwei: DEFAULT_RELAY_SETTLEMENT_CONFIG.maxGasPriceGwei,
  relayerSettlementMaxAgeS: DEFAULT_RELAY_SETTLEMENT_CONFIG.maxAgeS,
  relayerSettlementAmountWei: 0n,
});

/** What an app offers by default has to be worth it for a relayer that sees the same prices. */
describe('the offer that the SDK suggests', () => {
  const now: RelayMarket = {
    baseFee: 7n * GWEI + 1n,
    priorityFee: GWEI + 3n,
    settlementPriorityFee: GWEI + 3n,
    ethPerFeeAsset: 7_654_321n,
    tipFeeBps: 1_234,
  };
  const low = { ...now, historicalBaseFee: 2n * GWEI + 7n };
  const none = {};

  /** What the relayer estimates for a request with that offer. */
  const price = (
    market: RelayMarket,
    { offer, maxTotalGasLimit }: ReturnType<typeof quoteExecution>,
    maxSettlementGasPrice: bigint,
  ) => {
    const { baseFee, priorityFee, settlementPriorityFee, historicalBaseFee, ethPerFeeAsset, tipFeeBps } = market;
    const fees = { maxFeePerGas: baseFee + priorityFee, maxPriorityFeePerGas: priorityFee };
    const terms = {
      ...offer,
      maxTotalGasLimit,
      maxArgsLen: 0,
      executionAuthorityId: 0,
      deadline: 1n,
      latencyTip: 0n,
      latencyDeadline: 0n,
    };
    const state = {
      block: { number: 1n, hash: '0x01' as const },
      nextBlock: { number: 2n, timestamp: 1000n, baseFee },
      ethPerFeeAsset,
    };
    const execution = estimateRelayPrice(
      { terms, netRelayTip: subtractTipFee(offer.relayTip, tipFeeBps), state },
      fees,
    );
    const settlement = estimateSettlementCost(
      { settlementPriorityFee, maxFeePerGas: parseGwei('1000') },
      { next: baseFee, low: historicalBaseFee },
      maxSettlementGasPrice,
    );
    return { execution, settlement, profit: computeProfit(execution, settlement) };
  };

  it.each([
    ['a low base fee under the one of now', low, none],
    ['a low base fee above the one of now', { ...now, historicalBaseFee: 11n * GWEI }, none],
    ['no history', now, none],
    ['gas above what relayers pay to settle', { ...now, historicalBaseFee: 90n * GWEI }, none],
    ['no fee of the protocol', { ...low, tipFeeBps: 0 }, none],
    ['a low cap of the gas price', low, { maxAztecPerGas: 500_000n * GWEI }],
    ['a low cap of the priority fee', low, { maxPriorityAztecPerGas: 1n }],
    ['only a tip', low, { maxAztecPerGas: 0n }],
    ['a latency tip', low, { latencyTip: 10n ** 18n }],
    [
      'distinct execution P25 tip (2.5M wei) and low RPC settlement tip (2 wei)',
      { ...low, priorityFee: 2_500_000n, settlementPriorityFee: 2n },
      none,
    ],
    [
      'distinct execution P25 tip and zero settlement tip with a low gas cap',
      { ...low, priorityFee: 2_500_000n, settlementPriorityFee: 0n },
      { maxPriorityAztecPerGas: 1n },
    ],
  ])('leaves the relayer the markup and has the costs that it estimates, with %s', (_, market, options) => {
    const quote = quoteExecution(market, { targetGas: 300_000, fixedArgsLength: 64, ...options });
    const { execution, settlement, profit } = price(market, quote, DEFAULT_MAX_GAS_PRICE);
    expect(quote.tipCosts.settlement).toBe(settlement.cost);
    const missing = execution.cost - execution.gasPayment.wei;
    expect(quote.tipCosts.gasShortfall).toBe(missing > 0n ? missing : 0n);
    expect(profit).toBeGreaterThanOrEqual(settlement.cost / 4n);
    // Rounding adds less than what a unit of AZTEC is worth, and a wei.
    expect(profit).toBeLessThanOrEqual(settlement.cost / 4n + 2n);
  });

  it('is the same whatever the settings of the relayers, and worth more to one that waits for cheaper gas', () => {
    const market = { ...now, historicalBaseFee: 15n * GWEI };
    const quote = quoteExecution(market, { targetGas: 300_000, fixedArgsLength: 64 });
    const usual = price(market, quote, DEFAULT_MAX_GAS_PRICE).profit;
    expect(price(market, quote, 5n * GWEI).profit).toBeGreaterThan(usual);
  });
});
