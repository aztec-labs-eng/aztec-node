import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import type { Capsule } from '@aztec-labs/stdlib/tx';

import { assertAllowedScope } from '../allowed_scopes.js';
import type { ChangeSetId } from '../staged_write_coordinator.js';
import type { CapsuleStore } from './capsule_store.js';

/**
 * Wraps a CapsuleStore with scope-based access control. Each operation asserts that the requested scope is in the
 * allowed scopes list before delegating to the underlying store.
 */
export class CapsuleService {
  private readonly allowedScopes: AztecAddress[];

  constructor(
    private readonly capsuleStore: CapsuleStore,
    allowedScopes: AztecAddress[],
    private readonly changeSetId: ChangeSetId,
  ) {
    // The zero address denotes the global capsule scope, which is always permitted.
    this.allowedScopes = [...allowedScopes, AztecAddress.ZERO];
  }

  setCapsule(contractAddress: AztecAddress, slot: Fr, capsule: Fr[], scope: AztecAddress): Promise<void> {
    assertAllowedScope(scope, this.allowedScopes);
    return this.capsuleStore.setCapsule(contractAddress, slot, capsule, this.changeSetId, scope);
  }

  async getCapsule(
    contractAddress: AztecAddress,
    slot: Fr,
    scope: AztecAddress,
    transientCapsules?: Capsule[],
  ): Promise<Fr[] | null> {
    assertAllowedScope(scope, this.allowedScopes);

    // TODO(#12425): On the following line, the pertinent capsule gets overshadowed by the transient one. Tackle this.
    const maybeTransientCapsule = transientCapsules?.find(
      c =>
        c.contractAddress.equals(contractAddress) &&
        c.storageSlot.equals(slot) &&
        (c.scope ?? AztecAddress.ZERO).equals(scope),
    )?.data;

    return (
      maybeTransientCapsule ?? (await this.capsuleStore.getCapsule(contractAddress, slot, this.changeSetId, scope))
    );
  }

  deleteCapsule(contractAddress: AztecAddress, slot: Fr, scope: AztecAddress): Promise<void> {
    assertAllowedScope(scope, this.allowedScopes);
    return this.capsuleStore.deleteCapsule(contractAddress, slot, this.changeSetId, scope);
  }

  copyCapsule(
    contractAddress: AztecAddress,
    srcSlot: Fr,
    dstSlot: Fr,
    numEntries: number,
    scope: AztecAddress,
  ): Promise<void> {
    assertAllowedScope(scope, this.allowedScopes);
    return this.capsuleStore.copyCapsule(contractAddress, srcSlot, dstSlot, numEntries, this.changeSetId, scope);
  }
}
