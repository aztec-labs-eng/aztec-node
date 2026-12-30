import { maxBigint, minBigint } from '@aztec-labs/foundation/bigint';
import { compactArray } from '@aztec-labs/foundation/collection';

import type { RelayCall } from './call-assembler.js';
import {
  type RelayPayment,
  type RelayPrice,
  computeMaxBaseFee,
  computeProfit,
  estimateRelayPrice,
  repriceRelayCall,
  withBaseFee,
} from './call-price.js';
import type { L1Fees } from './l1-state.js';
import type { L1FeeMarket } from './publisher-pool.js';
import { RelayRejectedError } from './rejection.js';
import { computeExecutionFees, computeHighestBaseFee } from './relay-fees.js';
import type { SettlementCost } from './vault-costs.js';

/** How long a private endpoint is asked to try to include an execution. */
export type PrivateWindowConfig = {
  /** Most consecutive L1 blocks. */
  maxBlocks: number;
  /** Least time between two of them, in seconds. */
  slotDurationS: number;
};

/** Consecutive L1 blocks that an execution can be in, from the next one on. */
export type ExecutionWindow = Readonly<{
  blocks: number;
  /** Enough for all of them. */
  fees: Readonly<L1Fees>;
  /** The highest base fee that the last one can have. */
  highestBaseFee: bigint;
}>;

/** Immutable pricing inputs for selecting and checking execution windows on one L1 block and account. */
export type ExecutionWindowPricing = Readonly<{
  market: L1FeeMarket;
  state: RelayPayment['state'];
  /** Transactions of the account that may still be in the mempool and have to be outbid. */
  replaced: L1Fees[];
  settlement: SettlementCost;
  minProfitWei: bigint;
}>;

/**
 * Returns how many of some consecutive L1 blocks, from the next one on, are expected before some time limits and before
 * the deadline of the request. At least one, since the next block has its own checks. The blocks can be later if slots
 * are missed, but not earlier.
 */
export function countWindowBlocks(
  { terms, state }: Pick<RelayPayment, 'terms' | 'state'>,
  maxBlocks: number,
  privateWindow: PrivateWindowConfig | undefined,
  nowMs: number,
  ...limits: (bigint | undefined)[]
): number {
  if (!privateWindow || maxBlocks <= 1) {
    return 1;
  }
  const lastTime = minBigint(terms.deadline, ...compactArray(limits));
  // After a missed slot, the next block is later than what the last one says.
  const nextTime = maxBigint(state.nextBlock.timestamp, BigInt(Math.floor(nowMs / 1000)));
  const later = (lastTime - nextTime) / BigInt(privateWindow.slotDurationS);
  return Number(maxBigint(1n, minBigint(BigInt(maxBlocks), lastTime < nextTime ? 1n : later + 1n)));
}

/**
 * Returns what an execution has to pay to be in any of some consecutive L1 blocks.
 * @throws RelayRejectedError if the operator does not accept it. For more than one block, also if it would have to
 *   give up priority in the last one.
 */
export function buildExecutionWindow(
  { market, state, replaced }: Pick<ExecutionWindowPricing, 'market' | 'state' | 'replaced'>,
  blocks: number,
): ExecutionWindow {
  const highestBaseFee = computeHighestBaseFee(state.nextBlock.baseFee, blocks - 1);
  const fees = computeExecutionFees(market, highestBaseFee, replaced);
  if (blocks > 1 && fees.maxFeePerGas < highestBaseFee + fees.maxPriorityFeePerGas) {
    throw new RelayRejectedError(
      'fee-cap-too-low',
      'new-state',
      `In ${blocks} blocks the base fee can be ${highestBaseFee} wei, which leaves no room for the priority fee`,
    );
  }
  return Object.freeze({ blocks, fees: Object.freeze(fees), highestBaseFee });
}

/** Returns the profit of a call, in wei. Throws if it is below the minimum. */
export function assertRelayProfit(
  price: RelayPrice,
  { nextBlock }: RelayPayment['state'],
  settlement: SettlementCost,
  minProfitWei: bigint,
): bigint {
  const profit = computeProfit(price, settlement);
  if (profit < minProfitWei) {
    const missing = minProfitWei - profit;
    throw new RelayRejectedError(
      'unprofitable',
      'new-state',
      `With ${price.gasUsed} gas it would earn ${profit} wei once it is settled, ${missing} below the minimum`,
      { maxBaseFee: computeMaxBaseFee(nextBlock.baseFee, missing, price.gasUsed, settlement) },
    );
  }
  return profit;
}

/**
 * Rejects a call that does not earn enough if it uses all the gas that its request pays for, whatever its simulation
 * says. Its target decides how much it uses, and can use more in the block than in the simulation. The request never
 * pays more for some gas than what it costs, so with less gas the call earns the same or more.
 */
export function assertCanEarnEnough(
  payment: RelayPayment,
  fees: L1Fees,
  settlement: SettlementCost,
  minProfitWei: bigint,
  extraGas = 0n,
): bigint {
  return assertRelayProfit(estimateRelayPrice(payment, fees, extraGas), payment.state, settlement, minProfitWei);
}

/** Checks the same in the last block of a window too, where the base fee can be higher than in the next one. */
export function assertWindowCanEarnEnough(
  payment: RelayPayment,
  window: ExecutionWindow,
  { settlement, minProfitWei }: Pick<ExecutionWindowPricing, 'settlement' | 'minProfitWei'>,
  extraGas = 0n,
): void {
  const { fees, highestBaseFee } = window;
  assertCanEarnEnough(payment, fees, settlement, minProfitWei, extraGas);
  if (window.blocks > 1) {
    assertCanEarnEnough(withBaseFee(payment, highestBaseFee), fees, settlement, minProfitWei, extraGas);
  }
}

/** Returns the unreimbursed in-transaction gas observed in simulation for an atomic execution, or 0 for legacy. */
export function getAtomicExtraGas(
  payment: Pick<RelayPayment, 'mode'>,
  price: Pick<RelayPrice, 'gasUsed' | 'reimbursableGas'>,
): bigint {
  return payment.mode === 'execute-and-settle' ? maxBigint(0n, price.gasUsed - BigInt(price.reimbursableGas)) : 0n;
}

/** Rejects a simulated call that earns too little at the window's highest base fee. */
export function assertWindowWorthIt(
  price: RelayPrice,
  payment: RelayPayment,
  window: ExecutionWindow,
  pricing: Pick<ExecutionWindowPricing, 'settlement' | 'minProfitWei'>,
): void {
  const { fees, highestBaseFee } = window;
  const { settlement, minProfitWei } = pricing;
  const last = withBaseFee(payment, highestBaseFee);
  assertRelayProfit(repriceRelayCall(price, payment, fees, highestBaseFee), last.state, settlement, minProfitWei);
  const extraGas = getAtomicExtraGas(payment, price);
  if (extraGas > 0n) {
    assertWindowCanEarnEnough(payment, window, pricing, extraGas);
  }
}

/** Finds the longest window that passes the checks possible before a simulation. */
export function selectExecutionWindow(
  call: Pick<RelayCall, 'gasLimit'> & RelayPayment,
  maxBlocks: number,
  pricing: ExecutionWindowPricing,
  balance: bigint | undefined,
  checkSpend: (fees: L1Fees) => void,
): ExecutionWindow {
  const check = (window: ExecutionWindow) => {
    assertWindowCanEarnEnough(call, window, pricing);
    checkSpend(window.fees);
  };
  const longest = findWindow(maxBlocks, 2, pricing, window => {
    if (balance !== undefined && call.gasLimit * window.fees.maxFeePerGas > balance) {
      return false;
    }
    check(window);
    return true;
  });
  if (longest) {
    return longest;
  }
  const next = buildExecutionWindow(pricing, 1);
  check(next);
  return next;
}

/** Returns a shorter window if only the later blocks cost too much. Throws when no window pays. */
export function shortenExecutionWindow(
  price: RelayPrice,
  payment: RelayPayment,
  window: ExecutionWindow,
  pricing: ExecutionWindowPricing,
): ExecutionWindow | undefined {
  assertRelayProfit(price, payment.state, pricing.settlement, pricing.minProfitWei);
  try {
    assertWindowWorthIt(price, payment, window, pricing);
    return undefined;
  } catch (reason) {
    if (!(reason instanceof RelayRejectedError)) {
      throw reason;
    }
    const shorter = findWindow(window.blocks - 1, 1, pricing, candidate => {
      assertWindowWorthIt(price, payment, candidate, pricing);
      return true;
    });
    if (!shorter) {
      throw reason;
    }
    return shorter;
  }
}

function findWindow(
  maxBlocks: number,
  minBlocks: number,
  pricing: ExecutionWindowPricing,
  accepts: (window: ExecutionWindow) => boolean,
): ExecutionWindow | undefined {
  for (let blocks = maxBlocks; blocks >= minBlocks; blocks--) {
    try {
      const window = buildExecutionWindow(pricing, blocks);
      if (accepts(window)) {
        return window;
      }
    } catch (err) {
      if (!(err instanceof RelayRejectedError)) {
        throw err;
      }
    }
  }
}
