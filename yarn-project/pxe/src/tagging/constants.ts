import { MAX_PRIVATE_LOGS_PER_TX } from '@aztec-labs/constants';
import { times } from '@aztec-labs/foundation/collection';
import { MAX_RPC_LEN } from '@aztec-labs/stdlib/interfaces/api-limit';

// This window bounds how far a sender's next tag index for an unconstrained directional messaging secret can run ahead
// of that secret's highest finalized index before `PXE::proveTx` throws. Unconstrained delivery can leave gaps in a
// secret's indexes, so without this bound a recipient would not know where to stop scanning. Constrained delivery
// cannot, so constrained secrets have no window: their scans stop at the first missing tag (see
// INITIAL_CONSTRAINED_PROBE_LEN).
//
// MAX_PRIVATE_LOGS_PER_TX is a floor for ordinary transaction patterns: the private kernel accumulates every
// surviving private log into a single tx-wide array of exactly this size, so a fresh secret's very first
// ordinary tx can consume that many indexes before anything is finalized.
//
// The +20 on top is headroom for multiple pending ordinary txs to the same counterparty stacking up
// before the first one is observed as mined. Only a run of near-MAX_PRIVATE_LOGS_PER_TX txs back-to-back would
// exhaust this; ordinary transfers use far fewer logs per tx, so the same margin covers many more of those. Keep the
// margin additive rather than another multiple of the floor. A larger window also makes recipient-side sync more
// expensive, since discovery has to probe ahead of the last finalized index for every active unconstrained secret.
//
// TODO(F-783): MAX_PRIVATE_LOGS_PER_TX is not a hard ceiling in general — a tx that creates and nullifies (squashes)
// many notes/logs to the same secret can drive that secret's raw tag index arbitrarily higher, since indexes are
// reserved at log emission time, before squashing is decided, and the kernel's reset/squash loop is not bounded by
// MAX_PRIVATE_LOGS_PER_TX. No fixed window value closes that gap.
export const UNFINALIZED_TAGGING_INDEXES_WINDOW_LEN = MAX_PRIVATE_LOGS_PER_TX + 20;

/**
 * Exclusive upper bound of the tag indexes that can exist for an unconstrained secret whose highest finalized index is
 * `finalizedIndex` (undefined when nothing is finalized yet). The sender store refuses pending indexes at or past it,
 * and both sender and recipient sync scan exactly up to it. Every absolute window bound must come from this helper:
 * a site with a wider or narrower bound lets a tx land at an index the syncs never scan, so two stores sharing the
 * secret could later pick a colliding index.
 */
export function unfinalizedTaggingIndexesWindowEnd(finalizedIndex: number | undefined): number {
  const windowStart = finalizedIndex === undefined ? 0 : finalizedIndex + 1;
  return windowStart + UNFINALIZED_TAGGING_INDEXES_WINDOW_LEN;
}

// The number of tags probed per constrained secret in the first round of a scan.
//
// The probe doubles each round (10, 20, 40, ..., capped at MAX_RPC_LEN, the most tags one node query takes) while
// every probed index is a hit, stopping at the first missing tag. Constrained delivery is gapless, so a single missing
// tag proves the sequence has ended. Ten tags find the end of a sequence with fewer than ten messages past its
// finalized one in a single round, while keeping the many idle secrets of a recipient sync cheap: at steady state, with
// no new logs, a scan costs one round of ten tags. A secret K logs behind catches up in ~log2(K/10) round-trips while
// the probe is still doubling (10, 20, 40, 80), but once it saturates the cap and advances MAX_RPC_LEN tags per round,
// deeper catch-up is linear at ~K/MAX_RPC_LEN rounds.
export const INITIAL_CONSTRAINED_PROBE_LEN = 10;

/** The tag indexes `[start, end)` that one round of a constrained secret's scan queries. */
export type ConstrainedProbe = { start: number; end: number };

/** Returns the first probe of a constrained secret's scan from index `start`. */
export function initialConstrainedProbe(start: number): ConstrainedProbe {
  return { start, end: start + INITIAL_CONSTRAINED_PROBE_LEN };
}

/**
 * Returns the probe that follows `probe` in a constrained secret's scan, or undefined if an index in `probe` is not in
 * `indexesWithLogs`: constrained delivery uses indexes in order with no gaps, so a missing one ends the scan.
 */
export function nextConstrainedProbe(
  probe: ConstrainedProbe,
  indexesWithLogs: ReadonlySet<number>,
): ConstrainedProbe | undefined {
  const probeLen = probe.end - probe.start;
  if (!times(probeLen, i => indexesWithLogs.has(probe.start + i)).every(Boolean)) {
    return undefined;
  }
  return { start: probe.end, end: probe.end + Math.min(2 * probeLen, MAX_RPC_LEN) };
}
