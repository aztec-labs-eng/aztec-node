import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';

import type { EphemeralArray } from '../noir-structs/ephemeral_array.js';
import type { PendingTaggedLog } from '../noir-structs/pending_tagged_log.js';
import type { ProvidedSecret } from '../noir-structs/provided_secret.js';
import type { HandlersForPrefix, ORACLE_REGISTRY } from './oracle_registry.js';

/**
 * Miscellaneous oracle methods, not very Aztec-specific and expected to be available in all scenarios in which aztec-nr
 * code runs, except #[external("public")] functions (since those are transpiled to AVM bytecode, where there are no
 * oracles).
 */
export type IMiscOracle = HandlersForPrefix<typeof ORACLE_REGISTRY, 'misc'> & { isMisc: true };

/**
 * Oracle methods associated with the execution of an Aztec #[external("utility")] function. Note that the IMiscOracle
 * methods are also expected to be available in these contexts.
 */
export type IUtilityExecutionOracle = HandlersForPrefix<typeof ORACLE_REGISTRY, 'utl'> & {
  isUtility: true;
  /**
   * Fetches the pending tagged logs that contracts compiled against Aztec.nr 6.2 or earlier search: those on the legacy
   * streams of every kind that has one, and those tagged with `providedSecrets`. Only retired oracle names serve it,
   * since current Aztec.nr does not search legacy streams.
   */
  getPendingTaggedLogsFromLegacyStreams(
    scope: AztecAddress,
    providedSecrets: EphemeralArray<ProvidedSecret>,
  ): Promise<EphemeralArray<PendingTaggedLog>>;
};

/**
 * Oracle methods associated with the execution of an Aztec #[external("private")] function. Note that both the
 * IMiscOracle and IUtilityExecutionOracle methods are also expected to be available in these contexts.
 */
export type IPrivateExecutionOracle = HandlersForPrefix<typeof ORACLE_REGISTRY, 'prv'> & { isPrivate: true };
