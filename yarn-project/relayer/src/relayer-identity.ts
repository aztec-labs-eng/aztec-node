import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { keccak256, stringToHex } from 'viem';

import type { NodeDeployment } from './deployment.js';
import { RelayerConfigError } from './errors.js';
import type { RelayerSettings } from './settings.js';

/**
 * What a relayer does, apart from collecting what it is owed:
 * - `executor`: it executes requests.
 * - `fast_prover`: it asks the prover of the node for proofs that latency tips pay for.
 * - `combined`: both.
 * - `settler`: nothing else.
 */
export type RelayerRole = 'executor' | 'fast_prover' | 'combined' | 'settler';

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * Checks the name that the operator chose for the relayer.
 * @throws RelayerConfigError with the setting to fix.
 */
export function resolveRelayerId(id: string | undefined): string | undefined {
  if (id !== undefined && !ID_PATTERN.test(id)) {
    throw new RelayerConfigError(
      'RELAYER_ID has to start with a letter or a digit, and have at most 64 letters, digits, dots, hyphens and underscores.',
    );
  }
  return id;
}

/** Returns a name for the metrics of a relayer that is always the same for an operator, a vault and its rollup. */
export function computeRelayerId(
  { l1ChainId, rollupAddress }: Pick<NodeDeployment, 'l1ChainId' | 'rollupAddress'>,
  { vault, payee, proverIds }: { vault: EthAddress; payee: EthAddress; proverIds: EthAddress[] },
): string {
  const provers = proverIds.map(String).sort();
  const identity = [l1ChainId, rollupAddress, vault, payee, ...provers].map(String).join(':');
  return `relayer-${keccak256(stringToHex(identity)).slice(2, 12)}`;
}

export function getRelayerRole({
  sender,
  partialProofs,
}: Pick<RelayerSettings, 'sender' | 'partialProofs'>): RelayerRole {
  if (sender) {
    return partialProofs ? 'combined' : 'executor';
  }
  return partialProofs ? 'fast_prover' : 'settler';
}
