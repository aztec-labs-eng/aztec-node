import type { EthAddress } from '@aztec-labs/foundation/eth-address';

import type { AllowedApps } from './allowed-apps.js';
import type { RelayerConfig } from './config.js';
import { RelayerConfigError } from './errors.js';

/** When the relayer asks the prover of its node to prove part of an epoch. */
export type PartialProofsConfig = {
  /** ID of that prover. */
  proverId: EthAddress;
  /** Least that a proof has to earn after its L1 costs, in wei. */
  minProfitWei: bigint;
  /** Time that the prover needs for a proof, in seconds. */
  provingTimeS: number;
  /** The apps whose latency tips can pay for a proof. */
  allowedApps: AllowedApps;
};

export const DEFAULT_PARTIAL_PROOFS_PROVING_TIME_S = 1800;

/**
 * Checks the settings of the proofs of part of an epoch. Returns undefined if they are off.
 * @param allowedApps - The apps whose latency tips can pay for a proof.
 * @param collectedProverIds - IDs of the provers whose tips the relayer collects.
 * @param prover - The prover of the node: its ID, if its accounts have one, and whether the node runs it.
 * @throws RelayerConfigError with the setting to fix.
 */
export function resolvePartialProofsConfig(
  config: Pick<
    RelayerConfig,
    'relayerPartialProofsEnabled' | 'relayerPartialProofsMinProfitWei' | 'relayerPartialProofsProvingTimeS'
  >,
  allowedApps: AllowedApps,
  collectedProverIds: EthAddress[],
  { id: proverId, isProving }: { id?: EthAddress; isProving: boolean },
): PartialProofsConfig | undefined {
  if (!config.relayerPartialProofsEnabled) {
    return undefined;
  }
  const { relayerPartialProofsMinProfitWei: minProfitWei, relayerPartialProofsProvingTimeS: provingTimeS } = config;
  if (!isProving || !proverId) {
    throw new RelayerConfigError('RELAYER_PARTIAL_PROOFS_ENABLED needs a prover node in the same node.');
  }
  if (!collectedProverIds.some(id => id.equals(proverId))) {
    throw new RelayerConfigError(
      `RELAYER_PARTIAL_PROOFS_ENABLED needs the prover of the node, ${proverId}, in RELAYER_PROVER_IDS to collect its tips.`,
    );
  }
  if (minProfitWei === undefined || minProfitWei < 0n) {
    throw new RelayerConfigError(
      'set RELAYER_PARTIAL_PROOFS_MIN_PROFIT_WEI to the least that a proof has to earn, in wei. It cannot be below 0.',
    );
  }
  if (!(provingTimeS >= 0 && Number.isFinite(provingTimeS))) {
    throw new RelayerConfigError('RELAYER_PARTIAL_PROOFS_PROVING_TIME_S is below 0.');
  }
  return { proverId, minProfitWei, provingTimeS, allowedApps };
}
