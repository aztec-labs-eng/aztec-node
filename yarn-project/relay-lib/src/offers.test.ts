import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { encodeFunctionData, parseAbi } from 'viem';

import { buildProofRequest, buildResolverRequest, buildVanillaRequest, getOverheadParams } from './builders.js';
import type { RelayErrorReason } from './errors.js';
import { computeGasPayment, computeMaxOverheadGas } from './gas.js';
import { type RelayMarket, computeRequestCosts, quoteExecution, suggestOffer } from './offers.js';
import { computeMaxSettlementGas } from './quotes.js';

const NOW = 1_900_000_000n;
const MAX_BPS = 10_000n;

const expectReason = (fn: () => unknown, reason: RelayErrorReason) =>
  expect(fn).toThrow(expect.objectContaining({ name: 'RelayCodecError', reason }));

describe('offers', () => {
  // A price that no fee divides, so that what is rounded down shows.
  const market: RelayMarket = {
    baseFee: 3_000_000_001n,
    priorityFee: 1_000_000_003n,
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

  it.each([0n, 5n])('has a tip that pays for the settlement after the fee, with a latency tip of %s', latencyTip => {
    const { relayTip } = suggestOffer(market, { latencyTip });
    const net = relayTip - (relayTip * BigInt(market.tipFeeBps)) / MAX_BPS;
    const cost = priceOf(computeMaxSettlementGas([{ terms: { latencyTip } }]), market);
    expect(net).toBeGreaterThanOrEqual(cost);
    // And not more than what rounding adds.
    expect(net - cost).toBeLessThanOrEqual(1n);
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

  describe('quote before there is a request', () => {
    const WITNESSES = parseAbi([
      'struct OutboxWitness { uint256 epoch; uint256 numCheckpointsInEpoch; uint256 leafIndex; bytes32[] path; }',
      'function exit(uint256 value, OutboxWitness[] witnesses)',
    ]);
    const target = EthAddress.fromNumber(8);
    const quoted = { targetGas: 300_000, latencyTip: 5n };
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
