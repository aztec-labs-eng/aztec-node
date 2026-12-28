import {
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
  /** Part of the submission window that has to be left for the proof of a whole epoch to be offered, from 0 to 1. */
  minWindowShare: number;
};

export const DEFAULT_PROOF_BUNDLES_MIN_WINDOW_SHARE = 0.25;

/**
 * Checks the settings of the bundles with a proof and an exit. Returns undefined if they are off.
 * @param accounts - The L1 accounts of all the roles of the node.
 * @throws RelayerConfigError with the setting to fix. It never has a URL nor a key.
 */
export function resolveProofBundlesConfig(
  config: Pick<
    RelayerConfig,
    | 'relayerProofBundlesEnabled'
    | 'relayerProofBundlesMinWindowShare'
    | 'relayerExecutionRoute'
    | 'relayerScreeningMethod'
  > &
    RelayerL1Config &
    RelayerProverConfig,
  accounts: EthAddress[],
  isScreening: boolean,
): ProofBundlesConfig | undefined {
  const { relayerProofBundlesMinWindowShare: minWindowShare, l1Builders = [] } = config;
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
  if (!l1Builders.some(({ uses }) => uses.includes('joint'))) {
    throw new RelayerConfigError(
      'RELAYER_PROOF_BUNDLES_ENABLED needs an L1 builder in L1_BUILDER_IDS that has joint in its L1_BUILDER_<ID>_USES.',
    );
  }
  if (!(minWindowShare >= 0 && minWindowShare <= 1)) {
    throw new RelayerConfigError('RELAYER_PROOF_BUNDLES_MIN_WINDOW_SHARE has to be from 0 to 1.');
  }
  try {
    const transport = createPrivateBundleTransport({
      ...pick(config, 'l1ChainId', 'l1RpcUrls', 'l1DebugRpcUrls'),
      builders: l1Builders,
      accounts,
    });
    return { transport, minWindowShare };
  } catch (err) {
    if (err instanceof PrivateBundleConfigError) {
      throw new RelayerConfigError(err.message);
    }
    throw err;
  }
}
