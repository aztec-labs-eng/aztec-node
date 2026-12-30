import type { PrivateTransport } from '@aztec-labs/ethereum/private-bundles';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';

import type { RelayerConfig, RelayerL1Config, RelayerProverConfig } from './config.js';
import { RelayerConfigError } from './errors.js';
import { type BuildersDeps, createBuildersTransport } from './l1-builders.js';

/** How the prover of the node offers a proof to the L1 builders together with an exit of the relayer. */
export type ProofBundlesConfig = {
  transport: PrivateTransport;
  /** Most gas that the proof and the exits can have together in a simulation. */
  maxSimulationGas: bigint;
};

/** What an L1 node takes for a whole `eth_simulateV1` request, unless its operator changes it. It is the default of Geth. */
export const DEFAULT_BUNDLE_SIMULATION_MAX_GAS = 50_000_000;

export type ProofBundlesSettings = {
  /** Unset if the proofs of the node and its exits go apart. */
  proofBundles?: ProofBundlesConfig;
  /** Why they do, for the operator. */
  noBundlesReason?: string;
};

/**
 * Returns why the prover of a node cannot offer its proofs with the exits of the relayer, whatever its builders are, or
 * undefined if it can.
 */
export function getProofBundlesProblem({
  enableProverNode,
  proverNodeDisableProofPublish,
  relayerScreeningMethod,
}: Pick<RelayerConfig, 'relayerScreeningMethod'> & RelayerProverConfig): string | undefined {
  if (!enableProverNode || proverNodeDisableProofPublish) {
    return 'they need a prover node in the same node, which publishes its proofs';
  }
  return relayerScreeningMethod === 'trace'
    ? "RELAYER_SCREENING_METHOD is 'trace', which cannot show what a call does after a proof that is not on L1"
    : undefined;
}

/**
 * Checks the settings of the bundles with a proof and an exit, for a relayer that executes requests. If the operator does
 * not say whether to have them, there are bundles whenever the node can make them and has a builder for them.
 * @param accounts - The payee of the relayer, and the L1 accounts of all the roles of the node.
 * @throws RelayerConfigError with the setting to fix. It never has a URL nor a key.
 */
export function resolveProofBundlesConfig(
  config: Pick<
    RelayerConfig,
    'relayerProofBundlesEnabled' | 'relayerBundleSimulationMaxGas' | 'relayerScreeningMethod'
  > &
    RelayerL1Config &
    RelayerProverConfig,
  accounts: { payee: EthAddress; accounts: EthAddress[] },
  deps: BuildersDeps & { transport?: PrivateTransport } = {},
): ProofBundlesSettings {
  if (config.relayerProofBundlesEnabled === false) {
    return { noBundlesReason: 'RELAYER_PROOF_BUNDLES_ENABLED is false' };
  }
  const hasBuilder = deps.builders?.some(({ uses }) => uses.includes('joint'));
  const problem =
    getProofBundlesProblem(config) ??
    (hasBuilder
      ? undefined
      : 'they need an L1 builder in L1_BUILDER_IDS that has joint in its L1_BUILDER_<ID>_USES, and there are only default ' +
        'builders on Ethereum mainnet, if L1_BUILDER_IDS is not set at all');
  if (problem && config.relayerProofBundlesEnabled) {
    throw new RelayerConfigError(
      `RELAYER_PROOF_BUNDLES_ENABLED is true, and there cannot be bundles: ${problem}. Fix that, or remove the setting to ` +
        'send proofs and exits apart.',
    );
  }
  if (problem) {
    return { noBundlesReason: problem };
  }
  const { relayerBundleSimulationMaxGas: maxGas } = config;
  if (!(Number.isSafeInteger(maxGas) && maxGas > 0)) {
    throw new RelayerConfigError('RELAYER_BUNDLE_SIMULATION_MAX_GAS has to be an integer above 0.');
  }
  return {
    proofBundles: {
      transport: deps.transport ?? createBuildersTransport(config, accounts, deps),
      maxSimulationGas: BigInt(maxGas),
    },
  };
}
