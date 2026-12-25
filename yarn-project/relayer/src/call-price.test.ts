import { minBigint } from '@aztec-labs/foundation/bigint';
import { times } from '@aztec-labs/foundation/collection';
import { type RelayTerms, unpackRelayTerms } from '@aztec-labs/relay-lib';
import { parseGwei } from 'viem';

import { MIN_TRANSACTION_GAS, computeMaxBaseFee, computeProfit, estimateRelayPrice } from './call-price.js';
import { makeExecutionPayload, makeRelayCore } from './test/requests.js';

describe('computeMaxBaseFee', () => {
  const PRIORITY_FEE = parseGwei('1');
  const CURRENT = parseGwei('100');
  /** One AZTEC is one ETH, so that prices are the same in both. */
  const ETH_PER_FEE_ASSET = 10n ** 12n;

  /** Returns the most that a request can earn with a base fee. */
  const getProfit = (terms: Partial<RelayTerms>, baseFee: bigint, maxGasPrice = parseGwei('1000')) => {
    const state = {
      block: { number: 1n, hash: '0x01' as const },
      nextBlock: { number: 2n, timestamp: 1000n, baseFee },
      ethPerFeeAsset: ETH_PER_FEE_ASSET,
    };
    const unpacked = unpackRelayTerms(makeRelayCore(makeExecutionPayload(), terms));
    const fees = { maxFeePerGas: minBigint(baseFee + PRIORITY_FEE, maxGasPrice), maxPriorityFeePerGas: PRIORITY_FEE };
    const price = estimateRelayPrice({ terms: unpacked, netRelayTip: unpacked.relayTip, state }, fees);
    return computeProfit(price, MIN_TRANSACTION_GAS);
  };

  const getMaxBaseFee = (terms: Partial<RelayTerms>, minProfit: bigint) =>
    computeMaxBaseFee(CURRENT, minProfit - getProfit(terms, CURRENT), MIN_TRANSACTION_GAS);

  const lowPrice = { maxAztecPerGas: parseGwei('2'), maxPriorityAztecPerGas: parseGwei('2'), relayTip: 0n };
  const onlyTip = { maxAztecPerGas: 0n, maxPriorityAztecPerGas: 0n, relayTip: 21_000n * parseGwei('40') + 1n };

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

  it('is not below a base fee that is low enough if the operator limits the gas price', () => {
    const limit = CURRENT + PRIORITY_FEE / 2n;
    const terms = { ...onlyTip, relayTip: MIN_TRANSACTION_GAS * parseGwei('100.2') };
    const missing = -getProfit(terms, CURRENT, limit);
    const maxBaseFee = computeMaxBaseFee(CURRENT, missing, MIN_TRANSACTION_GAS);
    const enough = times(1000, i => (CURRENT * BigInt(i)) / 1000n).filter(fee => getProfit(terms, fee, limit) >= 0n);
    expect(enough.length).toBeGreaterThan(0);
    expect(maxBaseFee).toBeGreaterThanOrEqual(enough.at(-1)!);
    expect(maxBaseFee).toBeLessThan(CURRENT);
  });

  it('is negative if the request pays nothing', () => {
    expect(getMaxBaseFee({ maxAztecPerGas: 0n, maxPriorityAztecPerGas: 0n, relayTip: 0n }, 0n)).toBeLessThan(0n);
  });
});
