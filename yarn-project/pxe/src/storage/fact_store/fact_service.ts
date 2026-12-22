import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import { allToCompletion } from '@aztec-labs/foundation/promise';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import type { L2Tips, L2TipsProvider } from '@aztec-labs/stdlib/block';

import { assertAllowedScope } from '../allowed_scopes.js';
import type { ChangeSetId } from '../staged_write_coordinator.js';
import type { FactScope } from './fact_scope.js';
import type { FactStore } from './fact_store.js';
import type { BlockReference, FactCollectionKey, FactCollectionTypeKey } from './fact_store_keys.js';
import { type FactCollectionWithOriginState, type FactWithOriginState, toFactWithOriginState } from './origin_state.js';
import type { Fact } from './stored_fact.js';

/**
 * Wraps a {@link FactStore} with scope-based access control.
 *
 * Each method asserts scope validity before delegating to FactStore, gating which accounts a contract may record facts
 * under or read facts from. The public scope belongs to no account, so it is always allowed.
 *
 * The facts it returns carry the current chain state of their origin block.
 */
export class FactService {
  constructor(
    private readonly factStore: FactStore,
    private readonly l2TipsStore: L2TipsProvider,
    private readonly allowedScopes: AztecAddress[],
    private readonly changeSetId: ChangeSetId,
  ) {}

  recordFact(
    factCollectionKey: FactCollectionKey,
    factTypeId: Fr,
    payload: Fr[],
    originBlock: BlockReference | undefined,
  ): Promise<void> {
    this.#assertAllowedFactScope(factCollectionKey.scope);
    return this.factStore.recordFact(factCollectionKey, factTypeId, payload, originBlock, this.changeSetId);
  }

  deleteFactCollection(factCollectionKey: FactCollectionKey): Promise<void> {
    this.#assertAllowedFactScope(factCollectionKey.scope);
    return this.factStore.deleteFactCollection(factCollectionKey, this.changeSetId);
  }

  async getFactCollection(factCollectionKey: FactCollectionKey): Promise<FactCollectionWithOriginState | undefined> {
    this.#assertAllowedFactScope(factCollectionKey.scope);
    const [tips, collection] = await allToCompletion([
      this.l2TipsStore.getL2Tips(),
      this.factStore.getFactCollection(factCollectionKey, this.changeSetId),
    ]);
    if (!collection) {
      return undefined;
    }
    return { key: collection.key, facts: this.#annotate(collection.facts, tips) };
  }

  async getFactCollectionsByType(
    factCollectionTypeKey: FactCollectionTypeKey,
  ): Promise<FactCollectionWithOriginState[]> {
    this.#assertAllowedFactScope(factCollectionTypeKey.scope);
    const [tips, collections] = await allToCompletion([
      this.l2TipsStore.getL2Tips(),
      this.factStore.getFactCollectionsByType(factCollectionTypeKey, this.changeSetId),
    ]);
    return collections.map(collection => ({ key: collection.key, facts: this.#annotate(collection.facts, tips) }));
  }

  #assertAllowedFactScope(scope: FactScope): void {
    switch (scope.type) {
      case 'account':
        assertAllowedScope(scope.account, this.allowedScopes);
        break;
      case 'public':
        break;
      default: {
        const _exhaustive: never = scope;
        throw new Error(`Unhandled fact scope type: ${JSON.stringify(_exhaustive)}`);
      }
    }
  }

  #annotate(facts: Fact[], tips: L2Tips): FactWithOriginState[] {
    return facts.map(fact => toFactWithOriginState(fact, tips));
  }
}
