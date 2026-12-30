import { minBigint } from '@aztec-labs/foundation/bigint';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import {
  RelayCodecError,
  type RelayExecutionMode,
  type RelayTerms,
  computeGasPayment,
  convertToWei,
  subtractTipFee,
} from '@aztec-labs/relay-lib';

import type { RelayCall } from './call-assembler.js';
import type { CanonicalL1State, L1BlockId, L1Fees } from './l1-state.js';
import { type RelayResult, toRelayResult } from './rejection.js';
import type { RelaySender } from './relay-sender.js';
import type { SettlementCost } from './vault-costs.js';

/** Gas of an L1 transaction that does nothing. */
export const MIN_TRANSACTION_GAS = 21_000n;

/** What is needed to price a call. It is known before the call is assembled. */
export type RelayPayment = Pick<RelayCall, 'terms' | 'netRelayTip'> & {
  state: Pick<CanonicalL1State, 'block' | 'nextBlock' | 'ethPerFeeAsset'>;
  /** Selects legacy separate settlement vs atomic in-transaction settlement. Defaults to `'execute'`. */
  mode?: RelayExecutionMode;
};

/** An amount of AZTEC, in its base units, and what it is worth in wei. */
export type AztecAmount = { aztec: bigint; wei: bigint };

/** What a call costs to the relayer in the next L1 block, and what it earns. Whether that is enough is for others. */
export type RelayPrice = Readonly<{
  gasUsed: bigint;
  /** The part of the gas that the request pays for. */
  reimbursableGas: number;
  /** What the transaction pays per gas, in wei. */
  gasPrice: bigint;
  /** What the transaction pays, in wei. */
  cost: bigint;
  /** What the executor charges for the gas, within the price caps of the request. */
  gasPayment: AztecAmount;
  /** The relay tip without the fee of the protocol. */
  relayTip: AztecAmount;
  /** Price of AZTEC in ETH, with 12 decimals. */
  ethPerFeeAsset: bigint;
  /** The L1 block that the prices are from. */
  block: Readonly<L1BlockId>;
}>;

/**
 * Prices a call that uses all the gas that its request pays for, without running it. If the price caps of the request
 * are too low for these fees, it already shows here. Does not check that the next block can include the transaction.
 * @param extraGas - Unreimbursed in-transaction gas added on top of `maxTotalGasLimit` (e.g. simulated atomic settlement).
 * @throws RelayCodecError if the request pays for less gas than any transaction uses, so it can never be executed.
 */
export function estimateRelayPrice(payment: RelayPayment, fees: L1Fees, extraGas = 0n): RelayPrice {
  const { terms, state } = payment;
  if (terms.maxTotalGasLimit < MIN_TRANSACTION_GAS) {
    throw new RelayCodecError(
      'total_gas_limit_too_low',
      `Total gas limit ${terms.maxTotalGasLimit} is below the ${MIN_TRANSACTION_GAS} gas of an empty transaction`,
    );
  }
  const reimbursableGas = terms.maxTotalGasLimit;
  const gasPayment = computeGasPayment({
    ...terms,
    reimbursableGas,
    gasPrice: computeGasPrice(fees, state.nextBlock.baseFee),
    baseFee: state.nextBlock.baseFee,
    ethPerFeeAsset: state.ethPerFeeAsset,
  });
  return priceRelayCall(payment, fees, { gasUsed: BigInt(reimbursableGas) + extraGas, reimbursableGas, gasPayment });
}

/** Prices a call that was already priced as if it used the same gas in a block with another base fee. */
export function repriceRelayCall(price: RelayPrice, payment: RelayPayment, fees: L1Fees, baseFee: bigint): RelayPrice {
  const { gasUsed, reimbursableGas } = price;
  const { terms, state } = payment;
  const gasPayment = computeGasPayment({
    ...terms,
    reimbursableGas,
    gasPrice: computeGasPrice(fees, baseFee),
    baseFee,
    ethPerFeeAsset: state.ethPerFeeAsset,
  });
  return priceRelayCall(withBaseFee(payment, baseFee), fees, { gasUsed, reimbursableGas, gasPayment });
}

/** Returns the same payment in a block with another base fee. */
export function withBaseFee(payment: RelayPayment, baseFee: bigint): RelayPayment {
  const { block, nextBlock, ethPerFeeAsset } = payment.state;
  return { ...payment, state: { block, nextBlock: { ...nextBlock, baseFee }, ethPerFeeAsset } };
}

/** Prices a call that used some gas and for which the executor charged some AZTEC. */
export function priceRelayCall(
  { netRelayTip, state }: Omit<RelayPayment, 'terms'>,
  fees: L1Fees,
  { gasUsed, reimbursableGas, gasPayment }: { gasUsed: bigint; reimbursableGas: number; gasPayment: bigint },
): RelayPrice {
  const { ethPerFeeAsset, block, nextBlock } = state;
  const gasPrice = computeGasPrice(fees, nextBlock.baseFee);
  const toAmount = (aztec: bigint) => ({ aztec, wei: aztecToWei(aztec, ethPerFeeAsset) });
  return Object.freeze({
    gasUsed,
    reimbursableGas,
    gasPrice,
    cost: gasUsed * gasPrice,
    gasPayment: toAmount(gasPayment),
    relayTip: toAmount(netRelayTip),
    ethPerFeeAsset,
    block,
  });
}

/** Returns what a call earns to the relayer after its cost and that of its settlement, in wei. Negative if it loses. */
export function computeProfit(
  { gasPayment, relayTip, cost }: RelayPrice,
  settlement: Pick<SettlementCost, 'cost'>,
): bigint {
  return gasPayment.wei + relayTip.wei - cost - settlement.cost;
}

/** Computes what is left of the relay tip after the fee of the protocol, in AZTEC base units. */
export function computeNetRelayTip(
  { relayTip, deadline }: Pick<RelayTerms, 'relayTip' | 'deadline'>,
  state: Pick<CanonicalL1State, 'getTipFeeBps'>,
): Promise<bigint> {
  return computeNetTip(relayTip, deadline, state);
}

/** Computes what is left of a tip with some deadline after the fee of the protocol, in AZTEC base units. */
export async function computeNetTip(
  tip: bigint,
  deadline: bigint,
  state: Pick<CanonicalL1State, 'getTipFeeBps'>,
): Promise<bigint> {
  return subtractTipFee(tip, await state.getTipFeeBps(deadline));
}

/**
 * Checks that a request pays enough, rejecting against the gross tip before reading the protocol tip fee from L1.
 * Calls `onBeforeFeeRead` just before that L1 read so callers can charge work only when the gross check passes.
 */
export async function checkRequestPayment(
  sender: Pick<RelaySender, 'checkPayment'>,
  terms: RelayTerms,
  state: Pick<CanonicalL1State, 'block' | 'nextBlock' | 'ethPerFeeAsset' | 'getTipFeeBps'>,
  {
    account,
    mode,
    onBeforeFeeRead,
  }: { account?: EthAddress; mode?: RelayExecutionMode; onBeforeFeeRead?: () => void } = {},
): Promise<RelayResult<void>> {
  const gross = await sender.checkPayment({ terms, state, netRelayTip: terms.relayTip, mode }, account);
  if (gross.status === 'rejected') {
    return gross;
  }
  onBeforeFeeRead?.();
  const netRelayTip = await toRelayResult(() => computeNetRelayTip(terms, state));
  return netRelayTip.status === 'ok'
    ? sender.checkPayment({ terms, state, netRelayTip: netRelayTip.value, mode }, account)
    : netRelayTip;
}

/**
 * Returns the highest base fee that could be low enough for a call that earns too little now. Negative if none is, such
 * as when the call pays nothing. With a lower base fee the payment is the same or less, so only the cost can make up for
 * what is missing.
 * @param missing - What the profit lacks at the current base fee, in wei.
 * @param gas - What the transaction uses.
 */
export function computeMaxBaseFee(
  baseFee: bigint,
  missing: bigint,
  gas: bigint,
  settlement: Pick<SettlementCost, 'gas' | 'maxBaseFee'>,
): bigint {
  // Above some base fee, the settlement costs the same, so only the transaction gets cheaper.
  const withoutSettlement = baseFee - divideUp(missing, gas);
  const start = minBigint(baseFee, settlement.maxBaseFee);
  if (withoutSettlement >= start) {
    return withoutSettlement;
  }
  return start - divideUp(missing - (baseFee - start) * gas, gas + settlement.gas);
}

/** Converts AZTEC base units to wei, rounding down. */
export function aztecToWei(aztec: bigint, ethPerFeeAsset: bigint): bigint {
  return convertToWei(aztec, { ethPerFeeAsset });
}

function divideUp(value: bigint, divisor: bigint): bigint {
  return (value + divisor - 1n) / divisor;
}

function computeGasPrice({ maxFeePerGas, maxPriorityFeePerGas }: L1Fees, baseFee: bigint): bigint {
  const gasPrice = baseFee + maxPriorityFeePerGas;
  return gasPrice < maxFeePerGas ? gasPrice : maxFeePerGas;
}
