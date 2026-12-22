import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { L2Tips } from '@aztec-labs/stdlib/block';

import type { BlockReference, FactCollectionKey } from './fact_store_keys.js';
import type { Fact } from './stored_fact.js';

/**
 * Chain state of a retractable fact's origin block, mirroring the L2 chain tips.
 *
 * - `Pending`: above the proven tip.
 * - `Proven`: proof on L1 but not yet finalized.
 * - `Finalized`: L1-finalized.
 *
 * The numeric discriminants must stay in sync with the Noir `OriginBlockState` in
 * `noir-projects/aztec-nr/aztec/src/facts/origin_state.nr`: PXE serializes this value into the `Fact` oracle response
 * and Noir deserializes it via `from_u8`, which rejects any value outside this set.
 */
export enum OriginBlockState {
  Pending = 1,
  Proven = 2,
  Finalized = 3,
}

/** Parses a numeric origin-block-state discriminant, rejecting unknown values. */
export function originBlockStateFromNumber(value: number): OriginBlockState {
  if (!(value in OriginBlockState)) {
    const validNames = Object.keys(OriginBlockState).filter(k => isNaN(Number(k)));
    throw new Error(`Invalid OriginBlockState value ${value}, expected one of ${validNames.join(', ')}`);
  }
  return value as OriginBlockState;
}

/** A retractable fact's origin block annotated with that block's current chain state. */
export type RetractableFactOrigin = BlockReference & { blockState: OriginBlockState };

/** A fact enriched with origin-block state. `originBlock` is undefined for a non-retractable fact. */
export type FactWithOriginState = { factTypeId: Fr; payload: Fr[]; originBlock: RetractableFactOrigin | undefined };

/** A fact collection whose facts carry origin-block state. */
export type FactCollectionWithOriginState = { key: FactCollectionKey; facts: FactWithOriginState[] };

/**
 * Classifies an origin block by number against the chain tips. A surviving retractable fact's origin block is
 * guaranteed canonical (a reorg would have pruned the fact), so a number comparison is sufficient.
 */
export function classifyOriginBlockState(blockNumber: number, tips: L2Tips): OriginBlockState {
  if (blockNumber <= tips.finalized.block.number) {
    return OriginBlockState.Finalized;
  }
  if (blockNumber <= tips.proven.block.number) {
    return OriginBlockState.Proven;
  }
  return OriginBlockState.Pending;
}

/** Enriches a stored fact with the chain state of its origin block (when retractable). */
export function toFactWithOriginState(fact: Fact, tips: L2Tips): FactWithOriginState {
  const originBlock: RetractableFactOrigin | undefined = fact.originBlock
    ? {
        blockNumber: fact.originBlock.blockNumber,
        blockHash: fact.originBlock.blockHash,
        blockState: classifyOriginBlockState(fact.originBlock.blockNumber, tips),
      }
    : undefined;
  return { factTypeId: fact.factTypeId, payload: fact.payload, originBlock };
}
