import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import { allToCompletion } from '@aztec-labs/foundation/promise';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import type { L2Tips, L2TipsProvider } from '@aztec-labs/stdlib/block';

import { assertAllowedScope } from '../allowed_scopes.js';
import type { ChangeSetId } from '../staged_write_coordinator.js';
import type { FactScope } from './fact_scope.js';
import type { FactStore } from './fact_store.js';
import { type BlockReference, FactCollectionKey, FactCollectionTypeKey } from './fact_store_keys.js';
import { type FactCollectionWithOriginState, type FactWithOriginState, toFactWithOriginState } from './origin_state.js';
import type { Fact } from './stored_fact.js';

/**
 * Wraps a {@link FactStore} with scope-based access control, limiting every operation to facts of `contractAddress`.
 *
 * Each method asserts scope validity before delegating to FactStore, gating which accounts the contract may record
 * facts under or read facts from. The public scope belongs to no account, so it is always allowed.
 *
 * Facts that originate after the anchor block of the execution are recorded, read and deleted like any other. What such
 * a fact means as of the anchor block depends on what the contract uses it for, so the contract handles them.
 */
export class FactService {
  constructor(
    private readonly factStore: FactStore,
    private readonly l2TipsStore: L2TipsProvider,
    private readonly contractAddress: AztecAddress,
    private readonly allowedScopes: AztecAddress[],
    private readonly changeSetId: ChangeSetId,
  ) {}

  recordFact(
    scope: FactScope,
    factCollectionTypeId: Fr,
    factCollectionId: Fr,
    factTypeId: Fr,
    payload: Fr[],
    originBlock: BlockReference | undefined,
  ): Promise<void> {
    this.#assertAllowedFactScope(scope);
    return this.factStore.recordFact(
      new FactCollectionKey(this.contractAddress, scope, factCollectionTypeId, factCollectionId),
      factTypeId,
      payload,
      originBlock,
      this.changeSetId,
    );
  }

  deleteFactCollection(scope: FactScope, factCollectionTypeId: Fr, factCollectionId: Fr): Promise<void> {
    this.#assertAllowedFactScope(scope);
    return this.factStore.deleteFactCollection(
      new FactCollectionKey(this.contractAddress, scope, factCollectionTypeId, factCollectionId),
      this.changeSetId,
    );
  }

  async getFactCollection(
    scope: FactScope,
    factCollectionTypeId: Fr,
    factCollectionId: Fr,
  ): Promise<FactCollectionWithOriginState | undefined> {
    this.#assertAllowedFactScope(scope);
    const [tips, collection] = await allToCompletion([
      this.l2TipsStore.getL2Tips(),
      this.factStore.getFactCollection(
        new FactCollectionKey(this.contractAddress, scope, factCollectionTypeId, factCollectionId),
        this.changeSetId,
      ),
    ]);
    if (!collection) {
      return undefined;
    }
    return { key: collection.key, facts: this.#annotate(collection.facts, tips) };
  }

  async getFactCollectionsByType(scope: FactScope, factCollectionTypeId: Fr): Promise<FactCollectionWithOriginState[]> {
    this.#assertAllowedFactScope(scope);
    const [tips, collections] = await allToCompletion([
      this.l2TipsStore.getL2Tips(),
      this.factStore.getFactCollectionsByType(
        new FactCollectionTypeKey(this.contractAddress, scope, factCollectionTypeId),
        this.changeSetId,
      ),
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
