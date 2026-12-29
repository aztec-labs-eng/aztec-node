import {
  type IL1BuilderMetrics,
  type L1Builder,
  PrivateBundleConfigError,
  type PrivateTransport,
  createPrivateBundleTransport,
} from '@aztec-labs/ethereum/private-bundles';
import { pick } from '@aztec-labs/foundation/collection';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';

import type { RelayerConfig, RelayerL1Config, RelayerProverConfig } from './config.js';
import { RelayerConfigError } from './errors.js';

/** How the prover of the node offers a proof to the L1 builders together with an exit of the relayer. */
export type ProofBundlesConfig = {
  transport: PrivateTransport;
  /** Most gas that the proof and the exits can have together in a simulation. */
  maxSimulationGas: bigint;
};

/** Start of the names of the files in the data directory with the key for each default builder. */
export const BUILDER_KEY_FILE_PREFIX = 'relayer-builder-key-';

/** What the bundles need that is not in the settings. */
export type ProofBundlesDeps = {
  /** What `loadDefaultBuilders` returned for the same settings. */
  defaultBuilders?: L1Builder[];
  builderMetrics?: IL1BuilderMetrics;
};

export const DEFAULT_PROOF_BUNDLES_MIN_WINDOW_SHARE = 0.25;

/** What an L1 node takes for a whole `eth_simulateV1` request, unless its operator changes it. It is the default of Geth. */
export const DEFAULT_BUNDLE_SIMULATION_MAX_GAS = 50_000_000;

/**
 * Checks the settings of the bundles with a proof and an exit. Returns undefined if they are off.
 * @param accounts - The L1 accounts of all the roles of the node.
 * @throws RelayerConfigError with the setting to fix. It never has a URL nor a key.
 */
export function resolveProofBundlesConfig(
  config: Pick<
    RelayerConfig,
    'relayerProofBundlesEnabled' | 'relayerBundleSimulationMaxGas' | 'relayerExecutionRoute' | 'relayerScreeningMethod'
  > &
    RelayerL1Config &
    RelayerProverConfig,
  accounts: EthAddress[],
  isScreening: boolean,
  { defaultBuilders, builderMetrics }: ProofBundlesDeps = {},
): ProofBundlesConfig | undefined {
  if (!config.relayerProofBundlesEnabled) {
    return undefined;
  }
  if (!config.enableProverNode || config.proverNodeDisableProofPublish) {
    throw new RelayerConfigError(
      'RELAYER_PROOF_BUNDLES_ENABLED needs a prover node in the same node, which publishes its proofs.',
    );
  }
  if (config.relayerExecutionRoute === 'none') {
    throw new RelayerConfigError(
      "RELAYER_PROOF_BUNDLES_ENABLED needs a relayer that executes requests, and RELAYER_EXECUTION_ROUTE is 'none'.",
    );
  }
  if (isScreening && config.relayerScreeningMethod === 'trace') {
    throw new RelayerConfigError(
      "RELAYER_PROOF_BUNDLES_ENABLED has no effect if RELAYER_SCREENING_METHOD is 'trace', since a trace cannot show " +
        'what a call does after a proof that is not on L1. Turn the bundles off to keep that method.',
    );
  }
  const { relayerBundleSimulationMaxGas: maxGas } = config;
  if (!(Number.isSafeInteger(maxGas) && maxGas > 0)) {
    throw new RelayerConfigError('RELAYER_BUNDLE_SIMULATION_MAX_GAS has to be an integer above 0.');
  }
  const builders = config.l1Builders ?? defaultBuilders ?? [];
  if (!builders.some(({ uses }) => uses.includes('joint'))) {
    throw new RelayerConfigError(
      'RELAYER_PROOF_BUNDLES_ENABLED needs an L1 builder in L1_BUILDER_IDS that has joint in its L1_BUILDER_<ID>_USES. ' +
        'There are only default builders on Ethereum mainnet, if L1_BUILDER_IDS is not set at all.',
    );
  }
  try {
    const transport = createPrivateBundleTransport({
      ...pick(config, 'l1ChainId', 'l1RpcUrls', 'l1DebugRpcUrls'),
      builders,
      accounts,
      metrics: builderMetrics,
    });
    return { transport, maxSimulationGas: BigInt(maxGas) };
  } catch (err) {
    if (err instanceof PrivateBundleConfigError) {
      const hint = config.l1Builders
        ? ''
        : ` It is a default builder, whose key is in a file of DATA_DIRECTORY that starts with ${BUILDER_KEY_FILE_PREFIX}. ` +
          'Set L1_BUILDER_IDS to choose the builders.';
      throw new RelayerConfigError(`${err.message}${hint}`);
    }
    throw err;
  }
}
