import type { BundledTransaction, L1Bundle } from '@aztec-labs/ethereum/private-bundles';
import type { Hex } from 'viem';

/**
 * What L1 did with a proof that needs its exits:
 * - `whole`: it has the proof with its check in one block, and no exit in any other. Exits can be missing, since then the
 *   others were enough.
 * - `none`: it has nothing of it. Its transactions can still be mined later.
 * - `unknown`: a nonce of it was used, and it is not known yet whether by it.
 * - `split`: anything else. A builder can do it, and so can an L1 reorg after which the transactions are mined apart. An exit
 *   only counts by its hash, so one that was signed again for the same request is not a part of the bundle.
 */
export type GuardedProofOutcome = { type: 'whole' | 'none' | 'unknown' } | ({ type: 'split' } & GuardedProofSighting);

/** The transaction of a bundle that shows that L1 does not have all of it. */
export type GuardedProofSighting = { problem: string; hash: Hex; blockNumber: bigint };

/**
 * Works out what L1 did with a proof that needs its exits, as of the last reconciled block.
 * @param isAnother - Whether L1 has another known transaction with the nonce of one that was replaced.
 */
export function getGuardedOutcome(
  { transactions }: Pick<L1Bundle, 'transactions'>,
  isAnother: (tx: BundledTransaction) => boolean,
): GuardedProofOutcome {
  const [proof, check] = (['proof', 'check'] as const).map(role => transactions.find(tx => tx.role === role)!);
  const split = (problem: string, { hash }: BundledTransaction, blockNumber: bigint): GuardedProofOutcome => ({
    type: 'split',
    problem,
    hash,
    blockNumber,
  });
  for (const tx of [proof, check]) {
    if (tx.state.type === 'mined' && tx.state.status === 'reverted') {
      return split(`its ${tx.role} was mined and failed`, tx, tx.state.blockNumber);
    }
  }
  // An L1 node can lack the receipt of a transaction for a while, which then seems to be replaced.
  const isUnclear = [proof, check].some(tx => tx.state.type === 'replaced' && !tx.state.irreversible && !isAnother(tx));
  if (isUnclear) {
    return { type: 'unknown' };
  }
  if (proof.state.type === 'mined' && check.state.type !== 'mined') {
    return split('its proof was mined without the check', proof, proof.state.blockNumber);
  }
  if (check.state.type === 'mined' && proof.state.type !== 'mined') {
    return split('its check was mined without the proof', check, check.state.blockNumber);
  }
  const { blockHash } = proof.state.type === 'mined' ? proof.state : { blockHash: undefined };
  for (const tx of transactions) {
    if (tx.state.type === 'mined' && tx.state.blockHash !== blockHash) {
      return split(`its ${tx.role} was mined in a block without the proof`, tx, tx.state.blockNumber);
    }
  }
  return { type: blockHash ? 'whole' : 'none' };
}
