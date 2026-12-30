/**
 * What the relayer of a node does. All of them but `off` also settle requests and collect what the operator is owed:
 * - `off`: nothing.
 * - `execute`: it executes requests.
 * - `prove`: it asks the prover of the node for proofs of part of an epoch when latency tips pay for them.
 * - `both`: it executes requests and asks for proofs.
 * - `collect`: nothing else, for an operator that finishes what earlier modes left.
 */
export type RelayerMode = (typeof RELAYER_MODES)[number];

export const RELAYER_MODES = ['off', 'execute', 'prove', 'both', 'collect'] as const;

/** Returns which of the two kinds of new work a relayer starts. */
export function getRelayerWork(mode: RelayerMode): { executes: boolean; provesForTips: boolean } {
  return {
    executes: mode === 'execute' || mode === 'both',
    provesForTips: mode === 'prove' || mode === 'both',
  };
}
