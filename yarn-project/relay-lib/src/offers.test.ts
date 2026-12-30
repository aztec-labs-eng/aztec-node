import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { encodeFunctionData, parseAbi } from 'viem';

import { buildProofRequest, buildResolverRequest, buildVanillaRequest, getOverheadParams } from './builders.js';
import type { RelayErrorReason } from './errors.js';
import { computeGasPayment, computeMaxOverheadGas } from './gas.js';
import {
  RelayBudgetError,
  type RelayMarket,
  computeRequestCosts,
  convertToWei,
  findExceededLimits,
  quoteExecution,
  suggestOffer,
} from './offers.js';

const GWEI = 10n ** 9n;
const AZTEC = 10n ** 18n;
const NOW = 1_900_000_000n;
const MAX_BPS = 10_000n;

const expectReason = (fn: () => unknown, reason: RelayErrorReason) =>
  expect(fn).toThrow(expect.objectContaining({ name: 'RelayCodecError', reason }));

describe('offers', () => {
  // A price that no fee divides, so that what is rounded down shows.
  const market: RelayMarket = {
    baseFee: 3_000_000_001n,
    priorityFee: 1_000_000_003n,
    settlementPriorityFee: 1_000_000_003n,
    ethPerFeeAsset: 7_000_003n,
    tipFeeBps: 1_234,
  };
  const context = {
    deployment: {
      l1ChainId: 1,
      rollupVersion: 6,
      ledger: AztecAddress.fromNumberUnsafe(2),
      vault: EthAddress.fromNumber(3),
    },
    app: AztecAddress.fromNumberUnsafe(4),
    salt: new Fr(5),
    anchorTimestamp: NOW,
  };
  const call = { target: EthAddress.fromNumber(8), calldata: '0x12345678' } as const;
  const build = (offer: ReturnType<typeof suggestOffer>, targetGas = 300_000) =>
    buildVanillaRequest(context, call, { targetGas, deadline: NOW + 3600n, ...offer });

  /** What gas costs in AZTEC to a request without caps, as the executor charges it. */
  const priceOf = (reimbursableGas: number, { baseFee, priorityFee, ethPerFeeAsset }: RelayMarket) =>
    computeGasPayment({
      reimbursableGas,
      gasPrice: baseFee + priorityFee,
      baseFee,
      ethPerFeeAsset,
      maxAztecPerGas: 2n ** 60n,
      maxPriorityAztecPerGas: 2n ** 60n,
    });

  it('can pay the current prices in full, and the same after the base fee goes up by half', () => {
    const request = build(suggestOffer(market));
    const gas = computeMaxOverheadGas(getOverheadParams(request.payload!, request.terms.maxArgsLen)) + 300_000;
    expect(computeRequestCosts(request, market).expected.gasPayment).toEqual(priceOf(gas, market));
    const busier = { ...market, baseFee: (market.baseFee * 3n) / 2n };
    expect(computeRequestCosts(request, busier).expected.gasPayment).toEqual(priceOf(gas, busier));
  });

  /** What a relayer gets from a tip, in wei. */
  const getIncome = (relayTip: bigint, { tipFeeBps, ethPerFeeAsset }: RelayMarket) =>
    convertToWei(relayTip - (relayTip * BigInt(tipFeeBps)) / MAX_BPS, { ethPerFeeAsset });

  describe('suggest a tip', () => {
    /** 0.001 ETH per AZTEC, and no fee. */
    const simple = {
      baseFee: 9n * GWEI,
      priorityFee: GWEI,
      settlementPriorityFee: GWEI,
      ethPerFeeAsset: 10n ** 9n,
      tipFeeBps: 0,
    };

    it('of the estimated settlement and a quarter more', () => {
      // 230,000 gas at 3 gwei are 0.00069 ETH.
      expect(suggestOffer({ ...simple, historicalBaseFee: 2n * GWEI }).relayTip).toBe((AZTEC * 8625n) / 10_000n);
    });

    it.each([
      ['the low base fee that relayers wait for', { historicalBaseFee: 2n * GWEI }, 3n],
      ['the low base fee also if gas is cheaper now', { historicalBaseFee: 12n * GWEI }, 13n],
      ['the base fee of now if no other is known', {}, 10n],
      ['at most what relayers pay to settle', { historicalBaseFee: 50n * GWEI }, 20n],
      ['at most that too if only the base fee of now is known', { baseFee: 50n * GWEI }, 20n],
    ])('for %s', (_, prices, gwei) => {
      const relayTip = (230_000n * gwei * GWEI * 5n * 1000n) / 4n;
      expect(suggestOffer({ ...simple, ...prices }).relayTip).toBe(relayTip);
    });

    it('with another markup', () => {
      const known = { ...simple, historicalBaseFee: 2n * GWEI };
      expect(suggestOffer(known, { tipMarkupBps: 0 }).relayTip).toBe((AZTEC * 69n) / 100n);
      expect(suggestOffer(known, { tipMarkupBps: 10_000 }).relayTip).toBe((AZTEC * 138n) / 100n);
      expectReason(() => suggestOffer(known, { tipMarkupBps: -1 }), 'value_out_of_range');
    });

    it('that never leaves less than that after the fee and the rounding', () => {
      for (const [fee, ethPerFeeAsset] of [
        [0, 7_000_003n],
        [1_234, 7_000_003n],
        [9_999, 10n ** 12n],
        [3_333, 1n],
        [1, 3n * 10n ** 12n + 1n],
      ] as const) {
        const odd = { ...market, historicalBaseFee: 1_000_000_007n, tipFeeBps: fee, ethPerFeeAsset };
        const settlement = 230_000n * (1_000_000_007n + market.settlementPriorityFee);
        const income = getIncome(suggestOffer(odd, { maxAztecPerGas: 0n, maxPriorityAztecPerGas: 0n }).relayTip, odd);
        expect(income).toBeGreaterThanOrEqual((settlement * 5n) / 4n);
        // And not more than what rounding adds: a wei, and twice what a unit of AZTEC is worth.
        expect(income).toBeLessThanOrEqual((settlement * 5n) / 4n + (2n * ethPerFeeAsset) / 10n ** 12n + 2n);
      }
    });

    it.each([
      ['the cap of the gas price', { maxAztecPerGas: 4_000n * GWEI }, 6n],
      ['the cap of the priority fee', { maxPriorityAztecPerGas: 250n * GWEI }, 0n],
      ['no gas payment', { maxAztecPerGas: 0n }, 10n],
    ])('that also pays for the gas that is above %s', (_, caps, missingGwei) => {
      const known = { ...simple, historicalBaseFee: 2n * GWEI };
      const missing = missingGwei === 0n ? (GWEI * 3n) / 4n : missingGwei * GWEI;
      const { relayTip } = suggestOffer(known, { ...caps, maxTotalGasLimit: 500_000 });
      expect(relayTip).toBe((AZTEC * 8625n) / 10_000n + 500_000n * missing * 1000n);
    });

    it('changes the gas caps but keeps the settlement tip when execution gets more expensive', () => {
      const cheap = suggestOffer({ ...market, settlementPriorityFee: 0n });
      const busy = suggestOffer({ ...market, settlementPriorityFee: 0n, priorityFee: 3n * GWEI });
      expect(busy.maxPriorityAztecPerGas).toBeGreaterThan(cheap.maxPriorityAztecPerGas);
      expect(busy.relayTip).toBe(cheap.relayTip);
    });
  });

  it('uses the terms that the app chooses', () => {
    const chosen = { maxAztecPerGas: 5n, maxPriorityAztecPerGas: 4n, relayTip: 3n };
    expect(suggestOffer(market, chosen)).toEqual(chosen);
    expect(suggestOffer(market, { maxAztecPerGas: 5n }).maxPriorityAztecPerGas).toBeLessThanOrEqual(5n);
  });

  it('does not expect a cost above what the request reserves', () => {
    const { reserved, expected } = computeRequestCosts(build(suggestOffer(market)), {
      ...market,
      baseFee: 100n * market.baseFee,
    });
    expect(expected).toEqual(reserved);
  });

  it('expects less for a target that uses less gas than it can', () => {
    const request = build(suggestOffer(market));
    const { expected } = computeRequestCosts(request, market, 100_000);
    expect(expected.total).toBeLessThan(computeRequestCosts(request, market).expected.total);
  });

  describe('limits of the app', () => {
    const terms = build(suggestOffer(market)).terms;
    const cost = BigInt(terms.maxTotalGasLimit) * terms.maxAztecPerGas + terms.relayTip;

    it('are exceeded by what is above them, and not by what is the same', () => {
      const { maxAztecPerGas, maxTotalGasLimit, relayTip } = terms;
      const same = { maxCost: cost, limits: { maxAztecPerGas, maxTotalGasLimit, relayTip, latencyTip: 0n } };
      expect(findExceededLimits(terms, same)).toEqual([]);
      expect(findExceededLimits(terms, {})).toEqual([]);
      const lower = { maxCost: cost - 1n, limits: { maxTotalGasLimit: 5, relayTip: relayTip - 1n } };
      expect(findExceededLimits(terms, lower)).toEqual([
        { name: 'maxCost', value: cost, limit: cost - 1n },
        { name: 'maxTotalGasLimit', value: BigInt(maxTotalGasLimit), limit: 5n },
        { name: 'relayTip', value: relayTip, limit: relayTip - 1n },
      ]);
    });

    it('do not change the offer of a quote, which says which ones it is above', () => {
      const call = { targetGas: 300_000, fixedArgsLength: 0 };
      const quote = quoteExecution(market, call);
      expect(quote.exceeded).toEqual([]);
      const limited = quoteExecution(market, { ...call, maxCost: cost - 1n, limits: { relayTip: 1n } });
      expect(limited.offer).toEqual(quote.offer);
      expect(limited.exceeded.map(({ name }) => name)).toEqual(['maxCost', 'relayTip']);
    });

    it('are all in the error', () => {
      const error = new RelayBudgetError([
        { name: 'maxCost', value: 3n * AZTEC, limit: 2n * AZTEC },
        { name: 'relayTip', value: 7n, limit: 5n },
      ]);
      expect(error).toMatchObject({ name: 'RelayCodecError', reason: 'over_budget' });
      expect(error.message).toBe(
        'The request can cost up to 3 AZTEC, and the limit is 2. It has a relayTip of 7, and the limit is 5.',
      );
    });
  });

  describe('quote before there is a request', () => {
    const WITNESSES = parseAbi([
      'struct OutboxWitness { uint256 epoch; uint256 numCheckpointsInEpoch; uint256 leafIndex; bytes32[] path; }',
      'function exit(uint256 value, OutboxWitness[] witnesses)',
    ]);
    const target = EthAddress.fromNumber(8);
    const quoted = { targetGas: 300_000, latencyTip: 5n };

    it('makes up in the tip for a low price cap, with all the gas of the request', () => {
      const shape = { targetGas: 300_000, fixedArgsLength: 0, maxAztecPerGas: 0n };
      const { offer, tipCosts, maxTotalGasLimit } = quoteExecution(market, shape);
      expect(tipCosts.gasShortfall).toBe(BigInt(maxTotalGasLimit) * (market.baseFee + market.priorityFee));
      expect(getIncome(offer.relayTip, market)).toBeGreaterThanOrEqual(
        tipCosts.gasShortfall + (tipCosts.settlement * 5n) / 4n,
      );
    });

    it('offers the same relay tip with a latency tip and without it', () => {
      const shape = { targetGas: 300_000, fixedArgsLength: 0 };
      expect(quoteExecution(market, { ...shape, latencyTip: AZTEC }).offer).toEqual(
        quoteExecution(market, shape).offer,
      );
    });

    const terms = { ...quoted, deadline: NOW + 3600n, latencyDeadline: NOW + 60n };

    it.each([
      ['plain', { fixedArgsLength: 0 }, call],
      [
        'with messages',
        { fixedArgsLength: 64, messageCount: 2 },
        {
          target,
          calldata: encodeFunctionData({ abi: WITNESSES, functionName: 'exit', args: [7n, []] }),
          messages: [{ hash: new Fr(9) }, { hash: new Fr(10) }],
        },
      ],
    ])('is what the request costs, for a call that is %s', (_name, shape, targetCall) => {
      const quote = quoteExecution(market, { ...quoted, ...shape });
      const request = buildVanillaRequest(context, targetCall, { ...terms, ...quote.offer });
      expect(quote.costs).toEqual(computeRequestCosts(request, market));
      expect(quote).toMatchObject({
        maxTotalGasLimit: request.terms.maxTotalGasLimit,
        maxArgsLen: request.terms.maxArgsLen,
        market,
      });
    });

    it('is what the request costs, for a call with an answer of a resolver', () => {
      const quote = quoteExecution(market, { ...quoted, fixedArgsLength: 64, resolvedArgsLength: 100, relayTip: 9n });
      const calldata = encodeFunctionData({
        abi: parseAbi(['function swap(uint256 value, bytes answer)']),
        args: [7n, '0x'],
      });
      const request = buildResolverRequest(
        context,
        { target, calldata, resolver: EthAddress.fromNumber(9) },
        { ...terms, ...quote.offer, maxArgsLen: quote.maxArgsLen },
      );
      expect(quote.offer.relayTip).toEqual(9n);
      expect(quote.costs).toEqual(computeRequestCosts(request, market));
      // The offset is in the fixed arguments. Then come the length and the padded bytes.
      expect(quote.maxArgsLen).toEqual(64 + 32 + 128);
    });
  });

  it('expects a request for a proof to cost just its tip', () => {
    const request = buildProofRequest(context, { latencyTip: 300n, latencyDeadline: NOW + 60n });
    const { reserved, expected } = computeRequestCosts(request, market);
    expect(expected).toEqual(reserved);
    expect(expected.total).toEqual(300n);
  });

  it('is rejected if there is no price, or if the protocol takes all of the tip', () => {
    expectReason(() => suggestOffer({ ...market, ethPerFeeAsset: 0n }), 'zero_fee_asset_price');
    expectReason(() => suggestOffer({ ...market, tipFeeBps: 10_000 }), 'fee_takes_whole_tip');
    expect(suggestOffer({ ...market, tipFeeBps: 10_000 }, { relayTip: 9n }).relayTip).toEqual(9n);
  });
});
