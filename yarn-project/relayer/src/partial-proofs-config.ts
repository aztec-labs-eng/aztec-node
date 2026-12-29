import type { L1Builder } from '@aztec-labs/ethereum/private-bundles';
import { compactArray, uniqueBy } from '@aztec-labs/foundation/collection';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';

import type { AllowedApps } from './allowed-apps.js';
import type { RelayerConfig, RelayerProverConfig } from './config.js';
import { RelayerConfigError } from './errors.js';
import type { ProofBundlesSettings } from './proof-bundles-config.js';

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

/** The prover in the accounts of the node. */
export type NodeProver = { id: EthAddress; publishers: EthAddress[] };

export const PARTIAL_PROOFS_EXITS = ['off', 'measure', 'guarded'] as const;

/**
 * What the relayer does about the exits that more of those proofs would make possible: nothing, only measure them, or let
 * them pay for proofs, in bundles with a check.
 */
export type PartialProofsExits = (typeof PARTIAL_PROOFS_EXITS)[number];

export const DEFAULT_PARTIAL_PROOFS_PROVING_TIME_S = 1800;

/** One proves the parts of an epoch, and the other stays free for the proofs of whole epochs. */
const MIN_PROVER_PUBLISHERS = 2;

/**
 * Checks the settings of the proofs of part of an epoch, for a relayer that asks for them, and that the prover of the node
 * can earn latency tips with them.
 * @param allowedApps - The apps whose latency tips can pay for a proof.
 * @param collectedProverIds - IDs of the provers whose tips the relayer collects.
 * @param prover - The prover in the accounts of the node, if they have one.
 * @throws RelayerConfigError with the setting to fix.
 */
export function resolvePartialProofsConfig(
  config: Pick<RelayerConfig, 'relayerMode' | 'relayerPartialProofsMinProfitWei' | 'relayerPartialProofsProvingTimeS'> &
    RelayerProverConfig,
  allowedApps: AllowedApps,
  collectedProverIds: EthAddress[],
  prover: NodeProver | undefined,
): PartialProofsConfig {
  const { relayerPartialProofsMinProfitWei: minProfitWei, relayerPartialProofsProvingTimeS: provingTimeS } = config;
  const mode = `RELAYER_MODE is '${config.relayerMode}'`;
  if (!config.enableProverNode || !prover) {
    throw new RelayerConfigError(`${mode}, which needs a prover node in the same node.`);
  }
  if (config.proverNodeDisableProofPublish) {
    throw new RelayerConfigError(
      `${mode}, which needs a prover that publishes its proofs. Set PROVER_NODE_DISABLE_PROOF_PUBLISH to false.`,
    );
  }
  if (config.proofSubmissionTargetAddress) {
    throw new RelayerConfigError(
      `${mode}, and PROVER_NODE_PROOF_SUBMISSION_TARGET_ADDRESS sends the proofs to a contract that does not record them ` +
        'for the vault, so they would earn no latency tips. Remove it.',
    );
  }
  if (config.proverNodeMaxPendingJobs === 1) {
    throw new RelayerConfigError(
      `${mode}, and PROVER_NODE_MAX_PENDING_JOBS is 1, which only has room for the proofs of whole epochs. Set it to 2 ` +
        'or more, or to 0 for no limit.',
    );
  }
  if (uniqueBy(prover.publishers, String).length < MIN_PROVER_PUBLISHERS) {
    throw new RelayerConfigError(
      `${mode}, which needs ${MIN_PROVER_PUBLISHERS} L1 accounts or more for the prover, since one stays free for the ` +
        "proofs of whole epochs. Set more in PROVER_PUBLISHER_PRIVATE_KEYS, PROVER_PUBLISHER_ADDRESSES or 'prover' in the " +
        'keystore. The first two also need PROVER_ID: without it, the prover only uses the first key.',
    );
  }
  const { id: proverId } = prover;
  if (!collectedProverIds.some(id => id.equals(proverId))) {
    throw new RelayerConfigError(
      `${mode}, which needs the prover of the node, ${proverId}, in RELAYER_PROVER_IDS to collect its tips.`,
    );
  }
  if (minProfitWei < 0n) {
    throw new RelayerConfigError(
      'set RELAYER_PARTIAL_PROOFS_MIN_PROFIT_WEI to the least that a proof has to earn, in wei. It cannot be below 0.',
    );
  }
  if (!(provingTimeS >= 0 && Number.isFinite(provingTimeS))) {
    throw new RelayerConfigError('RELAYER_PARTIAL_PROOFS_PROVING_TIME_S is below 0.');
  }
  return { proverId, minProfitWei, provingTimeS, allowedApps };
}

/**
 * Checks that the node has all that it takes for exits to pay for proofs, for an operator that asks for it.
 * @param execution - The settings of the executions, whose exits would pay.
 * @returns The part of what the exits are worth that counts to start a proof.
 * @throws RelayerConfigError with everything that is missing.
 */
export function resolveProofExitShare(
  { relayerPartialProofsExitShare: share }: Pick<RelayerConfig, 'relayerPartialProofsExitShare'>,
  { proofBundles, noBundlesReason }: ProofBundlesSettings,
  builders: readonly Pick<L1Builder, 'uses'>[] = [],
): number {
  const isShareValid = share !== undefined && share > 0 && share <= 1;
  const missing = compactArray([
    isShareValid
      ? undefined
      : 'RELAYER_PARTIAL_PROOFS_EXIT_SHARE, above 0 and at most 1, with how much of the exits counts to start a proof',
    proofBundles ? undefined : `bundles with proofs and exits, and there are none: ${noBundlesReason}`,
    builders.some(({ uses }) => uses.includes('guarded'))
      ? undefined
      : 'an L1 builder that is trusted to keep such bundles whole, with guarded in its L1_BUILDER_<ID>_USES',
  ]);
  if (!isShareValid || missing.length > 0) {
    throw new RelayerConfigError(`RELAYER_PARTIAL_PROOFS_EXITS is 'guarded', which needs ${missing.join('; and ')}.`);
  }
  return share;
}
