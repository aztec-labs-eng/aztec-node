import { maxBigint, minBigint } from '@aztec-labs/foundation/bigint';
import { ETH_PER_FEE_ASSET_PRECISION } from '@aztec-labs/stdlib/gas';
import { formatEther } from 'viem';

import { type BuiltRelayRequest, computeMaxArgsLength, getOverheadParams } from './builders.js';
import { type RelayTerms, computeReservation } from './core.js';
import { RelayCodecError } from './errors.js';
import { RelayFlag } from './flags.js';
import { type OverheadParams, computeGasPayment, computeMaxTotalGasLimit, computeTargetGas } from './gas.js';
import { assertUint } from './integers.js';
import { type RelayCost, computeExpectedGasPayment, computeMaxCost } from './quotes.js';
import { type SettlementPrices, computeSettlementCost } from './settlement_price.js';

/** What decides how much relaying costs, on one L1 block. */
export type RelayMarket = SettlementPrices & {
  /** Priority fee for execution, in wei per gas. */
  priorityFee: bigint;
  /** Price of AZTEC in ETH, with the 12 decimals that the rollup uses. */
  ethPerFeeAsset: bigint;
  /** Share of the relay tip that the protocol takes, in basis points. */
  tipFeeBps: number;
};

/** What an app offers for an execution, which goes in its terms. */
export type RelayOffer = Pick<RelayTerms, 'maxAztecPerGas' | 'maxPriorityAztecPerGas' | 'relayTip'>;

/**
 * How many times the current gas price an offer can pay by default. The base fee can double in about six full L1
 * blocks, and the priority fee has no such limit. A higher cap lets the request wait for longer in a busy market, but
 * locks more of the balance until the settlement. The app only pays the actual price.
 */
export const DEFAULT_PRICE_MARGIN = 2n;

/** What the suggested tip pays by default on top of the estimated cost of the settlement, in basis points of it. */
export const DEFAULT_TIP_MARKUP_BPS = 2_500;

const MAX_BPS = 10_000n;

/** What an app chooses about an offer. The rest is suggested. */
export type OfferOptions = Partial<RelayOffer> & {
  /**
   * All the gas that the request pays for. Only needed if the offer has a price cap under the current prices, so that the
   * tip makes up for what the gas payment does not cover.
   */
  maxTotalGasLimit?: number;
  /** What the tip pays on top of the cost of the settlement, in basis points of it. {@link DEFAULT_TIP_MARKUP_BPS}. */
  tipMarkupBps?: number;
};

/** What the relay tip has to pay for, in wei, as a relayer estimates it before it simulates anything. */
export type TipCosts = {
  /** What the settlement is likely to cost. The actual cost can be higher, such as for the first request of an app. */
  settlement: bigint;
  /** What all the gas of the request costs above what its price caps let it pay. */
  gasShortfall: bigint;
};

/** Estimates what the relay tip of an offer has to pay for. */
export function estimateTipCosts(
  market: Omit<RelayMarket, 'tipFeeBps'>,
  caps: Omit<RelayOffer, 'relayTip'>,
  maxTotalGasLimit: number,
): TipCosts {
  const { baseFee, priorityFee, ethPerFeeAsset } = market;
  const gasPrice = baseFee + priorityFee;
  const gasPayment = computeGasPayment({
    ...caps,
    reimbursableGas: maxTotalGasLimit,
    gasPrice,
    baseFee,
    ethPerFeeAsset,
  });
  const missing = BigInt(maxTotalGasLimit) * gasPrice - convertToWei(gasPayment, market);
  return { settlement: computeSettlementCost(market), gasShortfall: maxBigint(missing, 0n) };
}

/**
 * Suggests what to offer for an execution. Relayers decide for themselves, so nobody has to accept it.
 * - The caps of the gas price are {@link DEFAULT_PRICE_MARGIN} times the current prices.
 * - What the protocol fee leaves of the tip pays for the estimated cost of the settlement with a markup, and for the gas
 *   that the price caps do not cover. If the fee is the whole tip, no tip does, and the app has to choose one.
 *
 * A latency tip does not change it: the app chooses that one apart.
 * @param options - Any of the terms of the offer, to use it as it is.
 */
export function suggestOffer(
  market: RelayMarket,
  { maxTotalGasLimit = 0, tipMarkupBps = DEFAULT_TIP_MARKUP_BPS, ...offer }: OfferOptions = {},
): RelayOffer {
  const { baseFee, priorityFee, tipFeeBps } = market;
  const maxAztecPerGas = offer.maxAztecPerGas ?? convertToAztec(DEFAULT_PRICE_MARGIN * (baseFee + priorityFee), market);
  const maxPriorityAztecPerGas =
    offer.maxPriorityAztecPerGas ??
    minBigint(convertToAztec(DEFAULT_PRICE_MARGIN * priorityFee, market), maxAztecPerGas);
  const caps = { maxAztecPerGas, maxPriorityAztecPerGas };
  if (offer.relayTip !== undefined) {
    return { ...caps, relayTip: offer.relayTip };
  }
  assertUint(tipMarkupBps, 32, 'tipMarkupBps');
  const { settlement, gasShortfall } = estimateTipCosts(market, caps, maxTotalGasLimit);
  const income = divideUp(settlement * (MAX_BPS + BigInt(tipMarkupBps)), MAX_BPS) + gasShortfall;
  return { ...caps, relayTip: addFee(convertToAztec(income, market), BigInt(tipFeeBps)) };
}

/** Terms that an app can limit. A contract that pays for others has to enforce its limits itself. */
export type RelayLimits = Partial<
  Pick<RelayTerms, 'maxTotalGasLimit' | 'maxAztecPerGas' | 'maxPriorityAztecPerGas' | 'relayTip' | 'latencyTip'>
>;

/** The most that an app pays for a request. */
export type RelayBudget = {
  /** Limit of what the ledger takes from the balance of the app, in AZTEC base units. */
  maxCost?: bigint;
  /** Limits of the terms. */
  limits?: RelayLimits;
};

/** A limit of the app that the terms of a request are above. */
export type ExceededLimit = { name: 'maxCost' | keyof RelayLimits; value: bigint; limit: bigint };

const LIMITED_TERMS = [
  'maxTotalGasLimit',
  'maxAztecPerGas',
  'maxPriorityAztecPerGas',
  'relayTip',
  'latencyTip',
] as const satisfies (keyof RelayLimits)[];

/** Returns the limits of the app that some terms are above. It is for the app to choose a lower offer, or none. */
export function findExceededLimits(terms: RelayTerms, { maxCost, limits = {} }: RelayBudget): ExceededLimit[] {
  const all = [
    { name: 'maxCost' as const, value: computeReservation(terms), limit: maxCost },
    ...LIMITED_TERMS.map(name => ({ name, value: BigInt(terms[name]), limit: limits[name] })),
  ];
  return all.flatMap(({ name, value, limit }) =>
    limit !== undefined && value > BigInt(limit) ? [{ name, value, limit: BigInt(limit) }] : [],
  );
}

/** Thrown for a request that is above the limits of its app. It has the reason `over_budget`. */
export class RelayBudgetError extends RelayCodecError {
  constructor(public readonly exceeded: ExceededLimit[]) {
    const describe = ({ name, value, limit }: ExceededLimit) =>
      name === 'maxCost'
        ? `can cost up to ${formatEther(value)} AZTEC, and the limit is ${formatEther(limit)}`
        : `has a ${name} of ${value}, and the limit is ${limit}`;
    super('over_budget', `The request ${exceeded.map(describe).join('. It ')}.`);
  }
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
export type QuoteOptions = Omit<OfferOptions, 'maxTotalGasLimit'> &
  RelayBudget &
  Partial<Pick<RelayTerms, 'latencyTip'>> & {
    /** Gas that the target needs. */
    targetGas: number;
    /** Length of the encoded arguments of the call, with the offset of the one that the executor appends, if any. */
    fixedArgsLength: number;
    /** How many L2-to-L1 messages the call consumes. */
    messageCount?: number;
    /** Length of the longest bytes that a resolver or a server can give, if the call takes some. */
    resolvedArgsLength?: number;
    /** Whether the request commits `REQUIRE_PROVEN` and quotes the additional payment witness. */
    requireProven?: boolean;
  };

/** What a request for a call would offer and cost, and what that assumes. */
export type RelayQuote<Market extends RelayMarket = RelayMarket> = {
  offer: RelayOffer;
  costs: RelayCosts;
  /** The gas that the request would have for the call and the work of the executor. */
  maxTotalGasLimit: number;
  /** The longest arguments that the target could get, which the gas limit has room for. */
  maxArgsLen: number;
  /** The prices that all this is for. */
  market: Market;
  /** What the relay tip has to pay for with those prices, in wei. */
  tipCosts: TipCosts;
  /** The limits of the app that this is above. The offer is never lowered for them. */
  exceeded: ExceededLimit[];
};

/**
 * Tells what a request for a call would cost, for the initial executor, without building it. A request with the same
 * values, built with the same prices, costs the same.
 */
export function quoteExecution<Market extends RelayMarket>(market: Market, options: QuoteOptions): RelayQuote<Market> {
  const {
    targetGas,
    fixedArgsLength,
    messageCount = 0,
    resolvedArgsLength,
    requireProven = false,
    latencyTip = 0n,
  } = options;
  const { maxAztecPerGas, maxPriorityAztecPerGas, relayTip, tipMarkupBps, maxCost, limits } = options;
  const flags =
    (messageCount > 0 ? RelayFlag.WITNESSES : 0) |
    (resolvedArgsLength === undefined ? 0 : RelayFlag.RESOLVED_ARGS) |
    (requireProven ? RelayFlag.REQUIRE_PROVEN : 0);
  const call = { flags, fixedArgsLength, messageCount };
  const maxArgsLen = computeMaxArgsLength(call, resolvedArgsLength ?? 0);
  const params = { ...call, maxArgsLen };
  const maxTotalGasLimit = computeMaxTotalGasLimit(params, targetGas);
  const chosen = { maxAztecPerGas, maxPriorityAztecPerGas, relayTip, tipMarkupBps };
  const offer = suggestOffer(market, { ...chosen, maxTotalGasLimit });
  const terms = {
    ...offer,
    maxTotalGasLimit,
    maxArgsLen,
    executionAuthorityId: 0,
    deadline: 0n,
    latencyTip,
    latencyDeadline: 0n,
  };
  return {
    offer,
    costs: computeExecutionCosts(params, terms, market),
    maxTotalGasLimit,
    maxArgsLen,
    market,
    tipCosts: estimateTipCosts(market, offer, maxTotalGasLimit),
    exceeded: findExceededLimits(terms, { maxCost, limits }),
  };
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

/** Converts AZTEC base units to wei, rounded down. */
export function convertToWei(aztec: bigint, { ethPerFeeAsset }: Pick<RelayMarket, 'ethPerFeeAsset'>): bigint {
  return (aztec * ethPerFeeAsset) / ETH_PER_FEE_ASSET_PRECISION;
}

/** Returns what is left of a tip after a fee in hundredths of a percent. */
export function subtractTipFee(tip: bigint, feeBps: number): bigint {
  return tip - (tip * BigInt(feeBps)) / MAX_BPS;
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
