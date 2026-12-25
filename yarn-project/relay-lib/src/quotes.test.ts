import { times } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { padHex, size } from 'viem';

import { type RelayTerms, packRelayTerms } from './core.js';
import type { RelayErrorReason } from './errors.js';
import {
  type OverheadParams,
  computeExecutionSizeBounds,
  computeGasPayment,
  computeMaxTotalGasLimit,
  computeReimbursableGas,
} from './gas.js';
import { SETTLEMENT_GAS_COEFFICIENTS } from './gas_coefficients.js';
import { computeCost, computeExpectedGasPayment, computeMaxCost, computeMaxSettlementGas } from './quotes.js';
import { encodeSettle } from './settlement.js';

const expectReason = (fn: () => unknown, reason: RelayErrorReason) =>
  expect(fn).toThrow(expect.objectContaining({ name: 'RelayCodecError', reason }));

describe('quotes', () => {
  const params: OverheadParams = { maxArgsLen: 4096, fixedArgsLength: 160, flags: 1, messageCount: 1 };
  const terms: RelayTerms = {
    maxTotalGasLimit: computeMaxTotalGasLimit(params, 300_000),
    maxArgsLen: 4096,
    maxAztecPerGas: 10n ** 15n,
    maxPriorityAztecPerGas: 10n ** 14n,
    executionAuthorityId: 0,
    relayTip: 200n,
    deadline: 1_900_086_400n,
    latencyTip: 300n,
    latencyDeadline: 1_900_003_600n,
  };
  const proofTerms: RelayTerms = {
    ...terms,
    maxTotalGasLimit: 0,
    maxArgsLen: 0,
    maxAztecPerGas: 0n,
    maxPriorityAztecPerGas: 0n,
    relayTip: 0n,
    deadline: 0n,
  };
  const market = { gasPrice: 3n * 10n ** 9n, baseFee: 2n * 10n ** 9n, ethPerFeeAsset: 10_000_000n };

  it('takes from the app the most that the request can cost', () => {
    const { total, ...parts } = computeMaxCost(terms);
    expect(computeCost(terms, { gasPayment: parts.gasPayment, isLatencyTipEarned: true })).toEqual({
      ...parts,
      total,
      credit: 0n,
    });
    expect(computeCost(terms, { isLatencyTipEarned: false })).toMatchObject({ total: 0n, credit: total });
  });

  it('only quotes the latency tip of a request for a proof', () => {
    expect(computeMaxCost(proofTerms)).toEqual({ gasPayment: 0n, relayTip: 0n, latencyTip: 300n, total: 300n });
    expectReason(() => computeCost(proofTerms, { gasPayment: 0n, isLatencyTipEarned: true }), 'value_out_of_range');
  });

  it('rejects a payment that the vault does not accept', () => {
    const { gasPayment } = computeMaxCost(terms);
    expect(() => computeCost(terms, { gasPayment, isLatencyTipEarned: true })).not.toThrow();
    for (const invalid of [gasPayment + 1n, -1n]) {
      expectReason(() => computeCost(terms, { gasPayment: invalid, isLatencyTipEarned: true }), 'value_out_of_range');
    }
  });

  it('expects at least what the executor charges, and at most the maximum', () => {
    const { maxTotalGasLimit } = terms;
    const { maxCalldataLength } = computeExecutionSizeBounds(params);
    for (const targetGas of [0, 100_000, 300_000]) {
      const expected = computeExpectedGasPayment(params, terms, { targetGas, ...market });
      // The overhead that the executor meters is much lower than this.
      const measuredGas = targetGas + 50_000;
      const reimbursableGas = computeReimbursableGas({
        maxTotalGasLimit,
        calldataLength: maxCalldataLength,
        measuredGas,
      });
      const charge = computeGasPayment({ ...terms, ...market, reimbursableGas });
      expect(expected).toBeGreaterThanOrEqual(charge);
      expect(expected).toBeLessThanOrEqual(computeMaxCost(terms).gasPayment);
    }
  });

  it('expects to pay for the gas of the target at the price of the market', () => {
    const quote = (targetGas: number, gasPrice = market.gasPrice) =>
      computeExpectedGasPayment(params, terms, { targetGas, ...market, gasPrice });
    const aztecPerGas = (market.gasPrice * 10n ** 12n) / market.ethPerFeeAsset;
    expect(quote(300_000) - quote(100_000)).toBe(200_000n * aztecPerGas);
    expect(quote(300_000)).toBeLessThan(computeMaxCost(terms).gasPayment);
    expect(quote(300_000, market.baseFee)).toBeLessThan(quote(300_000));
    expectReason(() => quote(-100), 'value_out_of_range');
  });

  it('expects the price caps and the gas limit of the request to hold', () => {
    const { gasPayment } = computeMaxCost(terms);
    const expensive = { ...market, gasPrice: 10n ** 12n, baseFee: 10n ** 12n };
    expect(computeExpectedGasPayment(params, terms, { targetGas: 300_000, ...expensive })).toBe(gasPayment);
    expect(computeExpectedGasPayment(params, terms, { targetGas: 10_000_000, ...expensive })).toBe(gasPayment);
  });

  it('does not expect anything from an executor that it does not know', () => {
    const otherTerms = { ...terms, executionAuthorityId: 1 };
    expectReason(
      () => computeExpectedGasPayment(params, otherTerms, { targetGas: 300_000, ...market }),
      'unknown_executor',
    );
  });

  it('counts the calldata of a settlement', () => {
    const makeItem = (pathLength: number) => {
      const path = times(pathLength, () => padHex('0x1', { size: 32 }));
      const core = {
        app: AztecAddress.fromNumberUnsafe(1),
        salt: Fr.ONE,
        payloadHash: Fr.ONE,
        ...packRelayTerms(terms),
      };
      return { core, witness: { epoch: 1n, numCheckpointsInEpoch: 1n, leafIndex: 0n, path } };
    };
    const { baseGas, perRequestGas, perSiblingGas, perLatencyTipGas } = SETTLEMENT_GAS_COEFFICIENTS;
    const calldataGas = 16 * size(encodeSettle([makeItem(5), makeItem(9)]));
    expect(computeMaxSettlementGas([5, 9].map(pathLength => ({ terms, pathLength })))).toBe(
      calldataGas + baseGas + 2 * (perRequestGas + perLatencyTipGas) + 14 * perSiblingGas,
    );
  });

  it('settles requests together with less gas than apart, and shorter witnesses with less than longer ones', () => {
    const request = { terms };
    const alone = computeMaxSettlementGas([request]);
    expect(computeMaxSettlementGas([request, request])).toBeLessThan(2 * alone);
    expect(computeMaxSettlementGas([{ terms, pathLength: 5 }])).toBeLessThan(alone);
    expect(computeMaxSettlementGas([{ terms: { latencyTip: 0n } }])).toBeLessThan(alone);
  });
});
