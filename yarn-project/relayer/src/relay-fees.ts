import type { L1Attempt } from '@aztec-labs/ethereum/l1-attempts';
import { MIN_REPLACEMENT_BUMP_PERCENTAGE, minimumReplacementFee } from '@aztec-labs/ethereum/l1-tx-utils';
import { maxBigint, minBigint } from '@aztec-labs/foundation/bigint';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';

import type { L1Fees } from './l1-state.js';
import type { L1FeeMarket } from './publisher-pool.js';
import { RelayRejectedError } from './rejection.js';

/** The base fee goes up by an eighth from a block to the next one at most. */
const MAX_BASE_FEE_CHANGE = 8n;

/**
 * After this many blocks, the mempool has dropped a transaction that was not mined. Nodes keep them for about 3 hours. If
 * one is still there, it refuses a replacement that does not pay enough, which is harmless.
 */
const MEMPOOL_BLOCKS = 900n;

/**
 * Returns the transactions of an account that may still be in the mempool with a nonce that is unused. The next
 * transaction of the account has to pay more than them, whatever its route, or they could be mined instead.
 */
export function getReplaceableAttempts(attempts: L1Attempt[], account: EthAddress, blockNumber: bigint): L1Attempt[] {
  return attempts.filter(
    ({ sender, state, route, target }) =>
      sender.equals(account) &&
      state.type === 'missed' &&
      route.type === 'ordinary' &&
      target.blockNumber + MEMPOOL_BLOCKS > blockNumber,
  );
}

/**
 * Returns the highest base fee that an L1 block can have.
 * @param baseFee - The one of the next block.
 * @param blocksAhead - How many blocks after the next one it is.
 */
export function computeHighestBaseFee(baseFee: bigint, blocksAhead: number): bigint {
  let highest = baseFee;
  for (let i = 0; i < blocksAhead; i++) {
    highest += highest / MAX_BASE_FEE_CHANGE + 1n;
  }
  return highest;
}

/** Priority fee and total cap for computing the fees of a relay transaction. */
export type RelayFeeInputs = { priorityFee: bigint; maxFeePerGas: bigint };

/**
 * Computes what a transaction for an L1 block has to offer. Leaves no margin for a higher base fee, so that a transaction
 * that lands late does not cost more than what was priced.
 * @param baseFee - The one of that block, or the highest one that it can have.
 * @param replaced - Fees of the transactions with the same nonce that may still be in the mempool. The result is enough to
 *   replace them, unless the operator does not accept such fees.
 * @throws RelayRejectedError if the operator does not accept the base fee.
 */
export function computeRelayFees(
  { priorityFee: marketPriorityFee, maxFeePerGas: limit }: RelayFeeInputs,
  baseFee: bigint,
  replaced: L1Fees[],
): L1Fees {
  const minimums = replaced.map(previous => ({
    maxFeePerGas: minimumReplacementFee(previous.maxFeePerGas, MIN_REPLACEMENT_BUMP_PERCENTAGE),
    maxPriorityFeePerGas: minimumReplacementFee(previous.maxPriorityFeePerGas, MIN_REPLACEMENT_BUMP_PERCENTAGE),
  }));
  if (baseFee > limit) {
    throw new RelayRejectedError(
      'fee-cap-too-low',
      'new-state',
      `The L1 block can have a base fee of ${baseFee} wei, and L1_GAS_PRICE_MAX allows ${limit}`,
    );
  }
  const priorityFee = maxBigint(marketPriorityFee, ...minimums.map(({ maxPriorityFeePerGas }) => maxPriorityFeePerGas));
  const maxFeePerGas = minBigint(
    maxBigint(baseFee + priorityFee, ...minimums.map(({ maxFeePerGas }) => maxFeePerGas)),
    limit,
  );
  return { maxFeePerGas, maxPriorityFeePerGas: minBigint(priorityFee, maxFeePerGas) };
}

/** Computes what a relay execution transaction for an L1 block has to offer. */
export function computeExecutionFees(
  { executionPriorityFee, maxFeePerGas }: Pick<L1FeeMarket, 'executionPriorityFee' | 'maxFeePerGas'>,
  baseFee: bigint,
  replaced: L1Fees[],
): L1Fees {
  return computeRelayFees({ priorityFee: executionPriorityFee, maxFeePerGas }, baseFee, replaced);
}

/** Computes what a settlement or collection transaction for an L1 block has to offer. */
export function computeSettlementFees(
  { settlementPriorityFee, maxFeePerGas }: Pick<L1FeeMarket, 'settlementPriorityFee' | 'maxFeePerGas'>,
  baseFee: bigint,
  replaced: L1Fees[],
  maxGasPrice: bigint,
): L1Fees {
  return computeRelayFees(
    { priorityFee: settlementPriorityFee, maxFeePerGas: minBigint(maxFeePerGas, maxGasPrice) },
    baseFee,
    replaced,
  );
}

/**
 * Computes what a transaction that goes after a proof in the next block has to offer. It always offers less per gas than
 * the proof, so that a builder that orders the two by what they pay also puts the proof first.
 * @param baseFee - The one of the next block.
 * @throws RelayRejectedError if the operator does not accept the fees, or if they cannot be under those of the proof.
 */
export function computeFeesAfterProof(
  market: Pick<L1FeeMarket, 'executionPriorityFee' | 'maxFeePerGas'>,
  baseFee: bigint,
  proof: Pick<L1Fees, 'maxPriorityFeePerGas'>,
  replaced: L1Fees[],
): L1Fees {
  const limit = proof.maxPriorityFeePerGas - 1n;
  const priorityFee = maxBigint(minBigint(market.executionPriorityFee, limit), 0n);
  const result = computeRelayFees({ priorityFee, maxFeePerGas: market.maxFeePerGas }, baseFee, replaced);
  if (result.maxPriorityFeePerGas > limit) {
    throw new RelayRejectedError(
      'fee-cap-too-low',
      'new-state',
      `It would offer ${result.maxPriorityFeePerGas} wei of priority fee, as much as the proof before it`,
    );
  }
  return result;
}
