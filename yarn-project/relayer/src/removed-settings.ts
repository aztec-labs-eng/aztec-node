import { unique } from '@aztec-labs/foundation/collection';
import { getEnv } from '@aztec-labs/foundation/config/env';

import { RelayerConfigError } from './errors.js';

const MODE =
  "Set RELAYER_MODE in place of RELAYER_ENABLED and RELAYER_PARTIAL_PROOFS_ENABLED: 'off', 'execute', 'prove' for proofs " +
  "that latency tips pay for, 'both', or 'collect' to only settle and collect.";
const LIMIT =
  'Set RELAYER_MAX_IN_FLIGHT_WEI instead, which limits what is committed to executions at once and never needs a refill.';
const WINDOW_SHARE =
  'A bundle that misses its L1 block is offered again for the next one, and only the proof of a full epoch goes to the ' +
  'public pool in the end, after PROVER_NODE_FULL_PROOF_PUBLIC_AFTER_BLOCKS.';
const RETRIES = 'The time between retries after a failure cannot be changed any more.';

/** Settings of earlier versions that a node cannot ignore, since it would not do what its operator asked for. */
const REMOVED_SETTINGS: Record<string, string> = {
  RELAYER_ENABLED: MODE,
  RELAYER_PARTIAL_PROOFS_ENABLED: MODE,
  RELAYER_MAX_EXPOSURE_WEI: LIMIT,
  RELAYER_EXPOSURE_REFILL_ID: LIMIT,
  RELAYER_PROOF_BUNDLES_MIN_WINDOW_SHARE: WINDOW_SHARE,
  RELAYER_RETRY_INITIAL_DELAY_MS: RETRIES,
  RELAYER_RETRY_MAX_DELAY_MS: RETRIES,
};

/**
 * Checks that the environment has no settings of earlier versions. This is for every node, since the operator of one that
 * had a relayer may not know yet that it is off.
 * @throws RelayerConfigError with what to set instead.
 */
export function assertNoRemovedSettings(): void {
  const env = getEnv();
  const removed = Object.keys(REMOVED_SETTINGS).filter(name => env[name]);
  if (removed.length > 0) {
    const advice = unique(removed.map(name => REMOVED_SETTINGS[name])).join(' ');
    throw new RelayerConfigError(
      `${removed.join(', ')} ${removed.length > 1 ? 'do' : 'does'} not exist any more, so remove ` +
        `${removed.length > 1 ? 'them' : 'it'}. ${advice}`,
    );
  }
}
