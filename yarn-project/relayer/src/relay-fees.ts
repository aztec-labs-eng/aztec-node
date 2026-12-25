import type { L1Attempt } from '@aztec-labs/ethereum/l1-attempts';
import { MIN_REPLACEMENT_BUMP_PERCENTAGE, minimumReplacementFee } from '@aztec-labs/ethereum/l1-tx-utils';
import { maxBigint, minBigint } from '@aztec-labs/foundation/bigint';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';

import type { L1Fees } from './l1-state.js';
import type { L1FeeMarket } from './publisher-pool.js';
import { RelayRejectedError } from './rejection.js';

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
 * Computes what a transaction for the next L1 block has to offer. Leaves no margin for later blocks with a higher base
 * fee, so that a transaction that lands late does not cost more than what was simulated.
 * @param replaced - Fees of the transactions with the same nonce that may still be in the mempool. The result is enough to
 *   replace them, unless the operator does not accept such fees.
 * @throws RelayRejectedError if the operator does not accept the base fee.
 */
export function computeRelayFees(
  { fees, maxFeePerGas: limit }: L1FeeMarket,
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
      `The next L1 block has a base fee of ${baseFee} wei, and L1_GAS_PRICE_MAX allows ${limit}`,
    );
  }
  const priorityFee = maxBigint(
    fees.maxPriorityFeePerGas,
    ...minimums.map(({ maxPriorityFeePerGas }) => maxPriorityFeePerGas),
  );
  const maxFeePerGas = minBigint(
    maxBigint(baseFee + priorityFee, ...minimums.map(({ maxFeePerGas }) => maxFeePerGas)),
    limit,
  );
  return { maxFeePerGas, maxPriorityFeePerGas: minBigint(priorityFee, maxFeePerGas) };
}
