import {
  PrivateBundleConfigError,
  type PrivateBundleTransport,
  createPrivateBundleTransport,
} from '@aztec-labs/ethereum/private-bundles';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';

import type { RelayerConfig, RelayerL1Config, RelayerProverConfig } from './config.js';
import { RelayerConfigError } from './errors.js';

/** How the prover of the node offers a proof to a builder together with an exit of the relayer. */
export type ProofBundlesConfig = {
  transport: PrivateBundleTransport;
  /** Part of the submission window that has to be left for the proof of a whole epoch to be offered, from 0 to 1. */
  minWindowShare: number;
};

export const DEFAULT_PROOF_BUNDLES_MIN_WINDOW_SHARE = 0.25;

/**
 * Checks the settings of the bundles with a proof and an exit. Returns undefined if they are off.
 * @param accounts - The L1 accounts of all the roles of the node.
 * @throws RelayerConfigError with the setting to fix. It never has the URL nor the key.
 */
export function resolveProofBundlesConfig(
  config: Pick<
    RelayerConfig,
    | 'relayerProofBundlesEnabled'
    | 'relayerProofBundlesUrl'
    | 'relayerProofBundlesAuthKey'
    | 'relayerProofBundlesMinWindowShare'
    | 'relayerExecutionRoute'
    | 'relayerScreeningMethod'
  > &
    RelayerL1Config &
    RelayerProverConfig,
  accounts: EthAddress[],
  isScreening: boolean,
): ProofBundlesConfig | undefined {
  const {
    relayerProofBundlesUrl: url,
    relayerProofBundlesAuthKey: authKey,
    relayerProofBundlesMinWindowShare: minWindowShare,
    l1ChainId,
    l1RpcUrls,
  } = config;
  if (!config.relayerProofBundlesEnabled) {
    const ignored = url ? 'RELAYER_PROOF_BUNDLES_URL' : authKey ? 'RELAYER_PROOF_BUNDLES_AUTH_KEY' : undefined;
    if (ignored) {
      throw new RelayerConfigError(`${ignored} has no effect without RELAYER_PROOF_BUNDLES_ENABLED.`);
    }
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
  if (!url || !authKey) {
    throw new RelayerConfigError(
      'RELAYER_PROOF_BUNDLES_ENABLED needs RELAYER_PROOF_BUNDLES_URL and RELAYER_PROOF_BUNDLES_AUTH_KEY.',
    );
  }
  if (!(minWindowShare >= 0 && minWindowShare <= 1)) {
    throw new RelayerConfigError('RELAYER_PROOF_BUNDLES_MIN_WINDOW_SHARE has to be from 0 to 1.');
  }
  try {
    const transport = createPrivateBundleTransport({ url, authKey, accounts, l1ChainId, l1RpcUrls });
    return { transport, minWindowShare };
  } catch (err) {
    if (err instanceof PrivateBundleConfigError) {
      throw new RelayerConfigError(
        `check RELAYER_PROOF_BUNDLES_URL and RELAYER_PROOF_BUNDLES_AUTH_KEY. ${err.message}`,
      );
    }
    throw err;
  }
}
