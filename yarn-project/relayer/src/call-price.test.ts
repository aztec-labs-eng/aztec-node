import { minBigint } from '@aztec-labs/foundation/bigint';
import { times } from '@aztec-labs/foundation/collection';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type RelayTerms, computeGasPayment, unpackRelayTerms } from '@aztec-labs/relay-lib';
import { parseGwei } from 'viem';

import {
  checkRequestPayment,
  computeMaxBaseFee,
  computeProfit,
  estimateRelayPrice,
  priceRelayCall,
} from './call-price.js';
import { makeExecutionPayload, makeRelayCore } from './test/requests.js';
import { estimateSettlementCost } from './vault-costs.js';

const PRIORITY_FEE = parseGwei('1');
const CURRENT = parseGwei('100');
/** One AZTEC is one ETH, so that prices are the same in both. */
const ETH_PER_FEE_ASSET = 10n ** 12n;

describe('estimateRelayPrice', () => {
  it.each([
    ['high price caps', { maxAztecPerGas: 10n ** 18n, maxPriorityAztecPerGas: 10n ** 18n }],
    ['a low price cap', { maxAztecPerGas: parseGwei('60'), maxPriorityAztecPerGas: parseGwei('60') }],
    ['no priority fee', { maxAztecPerGas: 10n ** 18n, maxPriorityAztecPerGas: 0n }],
    ['only a tip', { maxAztecPerGas: 0n, maxPriorityAztecPerGas: 0n }],
  ])('is the least that a call can earn, however much gas it uses, with %s', (_, caps) => {
    const terms = unpackRelayTerms(makeRelayCore(makeExecutionPayload(), { ...caps, relayTip: parseGwei('1000000') }));
    const ethPerFeeAsset = 7_654_321n;
    const nextBlock = { number: 2n, timestamp: 1000n, baseFee: CURRENT };
    const state = { block: { number: 1n, hash: '0x01' as const }, nextBlock, ethPerFeeAsset };
    const payment = { terms, netRelayTip: terms.relayTip, state };
    const fees = { maxFeePerGas: CURRENT + PRIORITY_FEE, maxPriorityFeePerGas: PRIORITY_FEE };
    const least = computeProfit(estimateRelayPrice(payment, fees), { cost: 0n });
    for (const gas of [21_000, 100_001, 299_999, 300_000]) {
      const gasPayment = computeGasPayment({
        ...terms,
        reimbursableGas: gas,
        gasPrice: fees.maxFeePerGas,
        baseFee: CURRENT,
        ethPerFeeAsset,
      });
      const gasUsed = BigInt(gas);
      // Rounding can take away one unit of AZTEC, which is worth less than a wei.
      const profit = computeProfit(priceRelayCall(payment, fees, { gasUsed, reimbursableGas: gas, gasPayment }), {
        cost: 0n,
      });
      expect(profit).toBeGreaterThanOrEqual(least - 1n);
    }
  });

  it('estimates reimbursement and cost on the same gas bound', () => {
    const terms = unpackRelayTerms(
      makeRelayCore(makeExecutionPayload(), {
        maxTotalGasLimit: 300_000,
        maxAztecPerGas: CURRENT + PRIORITY_FEE,
        maxPriorityAztecPerGas: PRIORITY_FEE,
        relayTip: parseGwei('100000'),
      }),
    );
    const nextBlock = { number: 2n, timestamp: 1000n, baseFee: CURRENT };
    const state = { block: { number: 1n, hash: '0x01' as const }, nextBlock, ethPerFeeAsset: ETH_PER_FEE_ASSET };
    const fees = { maxFeePerGas: CURRENT + PRIORITY_FEE, maxPriorityFeePerGas: PRIORITY_FEE };
    const price = estimateRelayPrice({ terms, netRelayTip: terms.relayTip, state }, fees);
    expect(price.gasUsed).toBe(BigInt(price.reimbursableGas));
    expect(price.cost).toBe(price.gasPayment.wei);
    expect(computeProfit(price, { cost: 0n })).toBe(price.relayTip.wei);
  });
});

describe('checkRequestPayment', () => {
  const rejection = { code: 'unprofitable' as const, retry: 'new-state' as const, message: 'Too low' };
  const terms = unpackRelayTerms(makeRelayCore(makeExecutionPayload(), { relayTip: 1000n }));

  it.each([
    { minimum: 1100n, expected: [1000n] },
    { minimum: 900n, expected: [1000n, 'work', 'fee', 800n] },
  ])(
    'rejects a minimum tip of $minimum and pays for a fee read only after a sufficient gross tip',
    async ({ minimum, expected }) => {
      const account = EthAddress.random();
      const steps: (bigint | string)[] = [];
      const state = {
        block: { number: 1n, hash: '0x01' as const },
        nextBlock: { number: 2n, timestamp: 1000n, baseFee: CURRENT },
        ethPerFeeAsset: ETH_PER_FEE_ASSET,
        getTipFeeBps: () => {
          steps.push('fee');
          return Promise.resolve(2000);
        },
      };
      const sender = {
        checkPayment: ({ netRelayTip }: { netRelayTip: bigint }, pinned?: EthAddress) => {
          expect(pinned).toEqual(account);
          steps.push(netRelayTip);
          return Promise.resolve(
            netRelayTip < minimum
              ? { status: 'rejected' as const, rejection }
              : { status: 'ok' as const, value: undefined },
          );
        },
      };
      const result = await checkRequestPayment(sender, terms, state, {
        account,
        onBeforeFeeRead: () => steps.push('work'),
      });
      expect(result).toEqual({ status: 'rejected', rejection });
      expect(steps).toEqual(expected);
    },
  );
});

describe('computeMaxBaseFee', () => {
  const GAS = 300_000n;
  let lowBaseFee: bigint | undefined;

  beforeEach(() => {
    lowBaseFee = undefined;
  });

  /** Returns the least that a request can earn with a base fee. */
  const getProfit = (
    terms: Partial<RelayTerms>,
    baseFee: bigint,
    maxGasPrice = parseGwei('1000'),
    maxSettlementGasPrice = 0n,
  ) => {
    const state = {
      block: { number: 1n, hash: '0x01' as const },
      nextBlock: { number: 2n, timestamp: 1000n, baseFee },
      ethPerFeeAsset: ETH_PER_FEE_ASSET,
    };
    const core = makeRelayCore(makeExecutionPayload(), { ...terms, maxTotalGasLimit: Number(GAS) });
    const unpacked = unpackRelayTerms(core);
    const fees = { maxFeePerGas: minBigint(baseFee + PRIORITY_FEE, maxGasPrice), maxPriorityFeePerGas: PRIORITY_FEE };
    const price = estimateRelayPrice({ terms: unpacked, netRelayTip: unpacked.relayTip, state }, fees);
    return computeProfit(price, estimateSettlement(baseFee, maxSettlementGasPrice));
  };

  const estimateSettlement = (baseFee: bigint, maxGasPrice: bigint) =>
    estimateSettlementCost(
      { fees: { maxFeePerGas: 0n, maxPriorityFeePerGas: PRIORITY_FEE }, maxFeePerGas: parseGwei('1000') },
      { next: baseFee, low: lowBaseFee },
      maxGasPrice,
    );

  const getMaxBaseFee = (terms: Partial<RelayTerms>, minProfit: bigint, maxSettlementGasPrice = 0n) =>
    computeMaxBaseFee(
      CURRENT,
      minProfit - getProfit(terms, CURRENT, undefined, maxSettlementGasPrice),
      GAS,
      estimateSettlement(CURRENT, maxSettlementGasPrice),
    );

  const lowPrice = { maxAztecPerGas: parseGwei('2'), maxPriorityAztecPerGas: parseGwei('2'), relayTip: 0n };
  const onlyTip = { maxAztecPerGas: 0n, maxPriorityAztecPerGas: 0n, relayTip: GAS * parseGwei('40') + 1n };

  it.each([
    ['a price cap that is too low', lowPrice, 0n],
    ['only a tip', onlyTip, 0n],
    ['a minimum profit', onlyTip, parseGwei('100000')],
  ])('is the highest base fee that is low enough, with %s', (_, terms, minProfit) => {
    const maxBaseFee = getMaxBaseFee(terms, minProfit);
    expect(maxBaseFee).toBeGreaterThan(0n);
    expect(maxBaseFee).toBeLessThan(CURRENT);
    expect(getProfit(terms, maxBaseFee)).toBeGreaterThanOrEqual(minProfit);
    expect(getProfit(terms, maxBaseFee + 1n)).toBeLessThan(minProfit);
  });

  it.each([
    ['which is always at its highest price', '10'],
    ['which gets cheaper too at some point', '60'],
    ['which gets cheaper at once', '1000'],
  ])('counts the settlement, %s', (_, maxGasPrice) => {
    const limit = parseGwei(maxGasPrice);
    const maxBaseFee = getMaxBaseFee(onlyTip, 0n, limit);
    expect(maxBaseFee).toBeGreaterThan(0n);
    expect(maxBaseFee).toBeLessThan(getMaxBaseFee(onlyTip, 0n));
    expect(getProfit(onlyTip, maxBaseFee, undefined, limit)).toBeGreaterThanOrEqual(0n);
    expect(getProfit(onlyTip, maxBaseFee + 1n, undefined, limit)).toBeLessThan(0n);
  });

  it.each(['2', '60', '500'])('counts the settlement at the base fee that it waits for, of %s gwei', low => {
    lowBaseFee = parseGwei(low);
    const limit = parseGwei('1000');
    const terms = { ...onlyTip, relayTip: GAS * parseGwei('400') };
    const minProfit = getProfit(terms, CURRENT / 2n, undefined, limit);
    const maxBaseFee = getMaxBaseFee(terms, minProfit, limit);
    expect(getProfit(terms, maxBaseFee, undefined, limit)).toBeGreaterThanOrEqual(minProfit);
    expect(getProfit(terms, maxBaseFee + 1n, undefined, limit)).toBeLessThan(minProfit);
  });

  it('is not below a base fee that is low enough if the operator limits the gas price', () => {
    const limit = CURRENT + PRIORITY_FEE / 2n;
    const terms = { ...onlyTip, relayTip: GAS * parseGwei('100.2') };
    const missing = -getProfit(terms, CURRENT, limit);
    const maxBaseFee = computeMaxBaseFee(CURRENT, missing, GAS, estimateSettlement(CURRENT, 0n));
    const enough = times(1000, i => (CURRENT * BigInt(i)) / 1000n).filter(fee => getProfit(terms, fee, limit) >= 0n);
    expect(enough.length).toBeGreaterThan(0);
    expect(maxBaseFee).toBeGreaterThanOrEqual(enough.at(-1)!);
    expect(maxBaseFee).toBeLessThan(CURRENT);
  });

  it('is negative if the request pays nothing', () => {
    expect(getMaxBaseFee({ maxAztecPerGas: 0n, maxPriorityAztecPerGas: 0n, relayTip: 0n }, 0n)).toBeLessThan(0n);
  });
});
