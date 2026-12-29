import { ETH_PER_FEE_ASSET_PRECISION } from '@aztec-labs/stdlib/gas';

import { type BuiltRelayRequest, computeMaxArgsLength, getOverheadParams } from './builders.js';
import type { RelayTerms } from './core.js';
import { RelayCodecError } from './errors.js';
import { RelayFlag } from './flags.js';
import { type OverheadParams, computeMaxTotalGasLimit, computeTargetGas } from './gas.js';
import { type RelayCost, computeExpectedGasPayment, computeMaxCost, computeMaxSettlementGas } from './quotes.js';

/** What decides how much relaying costs, on one L1 block. */
export type RelayMarket = {
  /** Base fee of the block, in wei. */
  baseFee: bigint;
  /** What transactions pay per gas on top of the base fee, in wei. */
  priorityFee: bigint;
  /** Price of AZTEC in ETH, with the 12 decimals that the rollup uses. */
  ethPerFeeAsset: bigint;
  /** Share of the relay tip that the protocol takes, in basis points. */
  tipFeeBps: number;
};

/** What an app offers for an execution, which goes in its terms. */
export type RelayOffer = Pick<RelayTerms, 'maxAztecPerGas' | 'maxPriorityAztecPerGas' | 'relayTip'>;

/**
 * How many times the current gas price an offer can pay by default. The base fee can double in about six full L1 blocks,
 * and the priority fee has no such limit. A higher cap lets the request wait for longer in a busy market, but locks more of the balance until the settlement. The
 * app only pays the actual price.
 */
export const DEFAULT_PRICE_MARGIN = 2n;

const MAX_BPS = 10_000n;

/**
 * Suggests what to offer for an execution. Relayers decide for themselves, so nobody has to accept it.
 * - The caps of the gas price are {@link DEFAULT_PRICE_MARGIN} times the current prices.
 * - What the protocol fee leaves of the tip pays, at the current price, for a transaction that settles just this request.
 *   If the fee is the whole tip, no tip does, and the app has to choose one.
 * @param options - Any of the terms of the offer, to use it as it is, and the latency tip, if there is one.
 */
export function suggestOffer(
  { baseFee, priorityFee, ethPerFeeAsset, tipFeeBps }: RelayMarket,
  { latencyTip = 0n, ...offer }: Partial<RelayOffer> & Partial<Pick<RelayTerms, 'latencyTip'>> = {},
): RelayOffer {
  const toAztec = (wei: bigint) => convertToAztec(wei, { ethPerFeeAsset });
  const gasPrice = baseFee + priorityFee;
  const maxAztecPerGas = offer.maxAztecPerGas ?? toAztec(DEFAULT_PRICE_MARGIN * gasPrice);
  const suggestedPriority = toAztec(DEFAULT_PRICE_MARGIN * priorityFee);
  return {
    maxAztecPerGas,
    maxPriorityAztecPerGas:
      offer.maxPriorityAztecPerGas ?? (suggestedPriority < maxAztecPerGas ? suggestedPriority : maxAztecPerGas),
    relayTip:
      offer.relayTip ??
      addFee(toAztec(BigInt(computeMaxSettlementGas([{ terms: { latencyTip } }])) * gasPrice), BigInt(tipFeeBps)),
  };
}

/** What a request takes from the balance of its app, and what it is likely to cost. */
export type RelayCosts = {
  /** What the ledger takes. The vault gives back what is not used. */
  reserved: RelayCost;
  /** The cost if somebody executes the request now and, with a latency tip, proves it in time. */
  expected: RelayCost;
};

/**
 * Computes the costs of a request for an execution by the initial executor, or for just a proof.
 * @param targetGas - Gas that the target is expected to use. By default, all that the request gives it.
 */
export function computeRequestCosts(
  { terms, payload }: Pick<BuiltRelayRequest, 'terms' | 'payload'>,
  market: RelayMarket,
  targetGas?: number,
): RelayCosts {
  if (!payload) {
    const reserved = computeMaxCost(terms);
    return { reserved, expected: reserved };
  }
  return computeExecutionCosts(getOverheadParams(payload, terms.maxArgsLen), terms, market, targetGas);
}

/** What decides the cost of a call, before there is a request for it. Lengths are in bytes. */
export type QuoteOptions = Partial<RelayOffer> &
  Partial<Pick<RelayTerms, 'latencyTip'>> & {
    /** Gas that the target needs. */
    targetGas: number;
    /** Length of the encoded arguments of the call, with the offset of the one that the executor appends, if any. */
    fixedArgsLength: number;
    /** How many L2-to-L1 messages the call consumes. */
    messageCount?: number;
    /** Length of the longest bytes that a resolver or a server can give, if the call takes some. */
    resolvedArgsLength?: number;
  };

/** What a request for a call would offer and cost, and what that assumes. */
export type RelayQuote = {
  offer: RelayOffer;
  costs: RelayCosts;
  /** The gas that the request would have for the call and the work of the executor. */
  maxTotalGasLimit: number;
  /** The longest arguments that the target could get, which the gas limit has room for. */
  maxArgsLen: number;
  /** The prices that all this is for. */
  market: RelayMarket;
};

/**
 * Tells what a request for a call would cost, for the initial executor, without building it. A request with the same
 * values, built with the same prices, costs the same.
 */
export function quoteExecution(
  market: RelayMarket,
  { targetGas, fixedArgsLength, messageCount = 0, resolvedArgsLength, latencyTip = 0n, ...chosen }: QuoteOptions,
): RelayQuote {
  const flags =
    (messageCount > 0 ? RelayFlag.WITNESSES : 0) | (resolvedArgsLength === undefined ? 0 : RelayFlag.RESOLVED_ARGS);
  const call = { flags, fixedArgsLength, messageCount };
  const maxArgsLen = computeMaxArgsLength(call, resolvedArgsLength ?? 0);
  const params = { ...call, maxArgsLen };
  const maxTotalGasLimit = computeMaxTotalGasLimit(params, targetGas);
  const offer = suggestOffer(market, { ...chosen, latencyTip });
  const terms = {
    ...offer,
    maxTotalGasLimit,
    maxArgsLen,
    executionAuthorityId: 0,
    deadline: 0n,
    latencyTip,
    latencyDeadline: 0n,
  };
  return { offer, costs: computeExecutionCosts(params, terms, market), maxTotalGasLimit, maxArgsLen, market };
}

function computeExecutionCosts(
  params: OverheadParams,
  terms: RelayTerms,
  { baseFee, priorityFee, ethPerFeeAsset }: RelayMarket,
  targetGas?: number,
): RelayCosts {
  const reserved = computeMaxCost(terms);
  const gasPayment = computeExpectedGasPayment(params, terms, {
    targetGas: targetGas ?? computeTargetGas(params, terms.maxTotalGasLimit),
    gasPrice: baseFee + priorityFee,
    baseFee,
    ethPerFeeAsset,
  });
  const { relayTip, latencyTip } = reserved;
  return { reserved, expected: { gasPayment, relayTip, latencyTip, total: gasPayment + relayTip + latencyTip } };
}

/** Converts wei to AZTEC base units, rounded up. */
export function convertToAztec(wei: bigint, { ethPerFeeAsset }: Pick<RelayMarket, 'ethPerFeeAsset'>): bigint {
  if (ethPerFeeAsset === 0n) {
    throw new RelayCodecError('zero_fee_asset_price', 'The price of AZTEC in ETH is zero');
  }
  return divideUp(wei * ETH_PER_FEE_ASSET_PRECISION, ethPerFeeAsset);
}

/** Returns a tip from which an amount is left once the protocol takes its share. */
function addFee(amount: bigint, feeBps: bigint): bigint {
  if (feeBps >= MAX_BPS) {
    throw new RelayCodecError('fee_takes_whole_tip', 'The protocol takes the whole tip, so no tip pays a relayer');
  }
  return divideUp(amount * MAX_BPS, MAX_BPS - feeBps);
}

function divideUp(numerator: bigint, denominator: bigint): bigint {
  return (numerator + denominator - 1n) / denominator;
}
