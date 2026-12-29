import type { BundledTransaction, L1Bundle } from '@aztec-labs/ethereum/private-bundles';
import type { Hex } from 'viem';

/**
 * What L1 did with a proof that needs its exits:
 * - `whole`: it has the proof with its check in one block, and no exit in any other. Exits can be missing, since then the
 *   others were enough.
 * - `none`: it has nothing of it. Its transactions can still be mined later.
 * - `unknown`: a nonce of it was used, and it is not known yet whether by it.
 * - `split`: anything else, which a builder that keeps the bundle whole never does.
 */
export type GuardedProofOutcome =
  | { type: 'whole' | 'none' | 'unknown' }
  | { type: 'split'; problem: string; hash: Hex };

/**
 * Works out what L1 did with a proof that needs its exits, as of the last reconciled block.
 * @param isAnother - Whether L1 has another known transaction with the nonce of one that was replaced.
 */
export function getGuardedOutcome(
  { transactions }: Pick<L1Bundle, 'transactions'>,
  isAnother: (tx: BundledTransaction) => boolean,
): GuardedProofOutcome {
  const [proof, check] = (['proof', 'check'] as const).map(role => transactions.find(tx => tx.role === role)!);
  const split = (problem: string, { hash }: BundledTransaction): GuardedProofOutcome => ({
    type: 'split',
    problem,
    hash,
  });
  const reverted = [proof, check].find(({ state }) => state.type === 'mined' && state.status === 'reverted');
  if (reverted) {
    return split(`its ${reverted.role} was mined and failed`, reverted);
  }
  // An L1 node can lack the receipt of a transaction for a while, which then seems to be replaced.
  const isUnclear = [proof, check].some(tx => tx.state.type === 'replaced' && !tx.state.irreversible && !isAnother(tx));
  if (isUnclear) {
    return { type: 'unknown' };
  }
  if (proof.state.type === 'mined' && check.state.type !== 'mined') {
    return split('its proof was mined without the check', proof);
  }
  if (check.state.type === 'mined' && proof.state.type !== 'mined') {
    return split('its check was mined without the proof', check);
  }
  const { blockHash } = proof.state.type === 'mined' ? proof.state : { blockHash: undefined };
  const elsewhere = transactions.find(({ state }) => state.type === 'mined' && state.blockHash !== blockHash);
  if (elsewhere) {
    return split(`its ${elsewhere.role} was mined in a block without the proof`, elsewhere);
  }
  return { type: blockHash ? 'whole' : 'none' };
}
