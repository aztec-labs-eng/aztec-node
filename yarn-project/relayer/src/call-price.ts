import { computeGasPayment } from '@aztec-labs/relay-lib';
import { ETH_PER_FEE_ASSET_PRECISION } from '@aztec-labs/stdlib/gas';

import type { AssembledRelayCall } from './call-assembler.js';
import type { L1BlockId, L1Fees } from './l1-state.js';

/** An amount of AZTEC, in its base units, and what it is worth in wei. */
export type AztecAmount = { aztec: bigint; wei: bigint };

/** What a call costs to the relayer in the next L1 block, and what it earns. Whether that is enough is for others. */
export type RelayPrice = Readonly<{
  gasUsed: bigint;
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
 */
export function estimateRelayPrice(call: AssembledRelayCall, fees: L1Fees): RelayPrice {
  const { terms, state } = call;
  const gasPayment = computeGasPayment({
    ...terms,
    reimbursableGas: terms.maxTotalGasLimit,
    gasPrice: computeGasPrice(fees, state.nextBlock.baseFee),
    baseFee: state.nextBlock.baseFee,
    ethPerFeeAsset: state.ethPerFeeAsset,
  });
  return priceRelayCall(call, fees, { gasUsed: BigInt(terms.maxTotalGasLimit), gasPayment });
}

/** Prices a call that used some gas and for which the executor charged some AZTEC. */
export function priceRelayCall(
  { netRelayTip, state }: AssembledRelayCall,
  fees: L1Fees,
  { gasUsed, gasPayment }: { gasUsed: bigint; gasPayment: bigint },
): RelayPrice {
  const { ethPerFeeAsset, block, nextBlock } = state;
  const gasPrice = computeGasPrice(fees, nextBlock.baseFee);
  const toAmount = (aztec: bigint) => ({ aztec, wei: (aztec * ethPerFeeAsset) / ETH_PER_FEE_ASSET_PRECISION });
  return Object.freeze({
    gasUsed,
    gasPrice,
    cost: gasUsed * gasPrice,
    gasPayment: toAmount(gasPayment),
    relayTip: toAmount(netRelayTip),
    ethPerFeeAsset,
    block,
  });
}

function computeGasPrice({ maxFeePerGas, maxPriorityFeePerGas }: L1Fees, baseFee: bigint): bigint {
  const gasPrice = baseFee + maxPriorityFeePerGas;
  return gasPrice < maxFeePerGas ? gasPrice : maxFeePerGas;
}
