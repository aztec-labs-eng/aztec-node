import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import type { Capsule } from '@aztec-labs/stdlib/tx';

import { assertAllowedScope } from '../allowed_scopes.js';
import type { ChangeSetId } from '../staged_write_coordinator.js';
import type { CapsuleStore } from './capsule_store.js';

/**
 * Wraps a CapsuleStore, limiting every operation to the capsules of `contractAddress`. Each operation asserts that the
 * requested scope is in the allowed scopes list before delegating to the underlying store.
 */
export class CapsuleService {
  private readonly allowedScopes: AztecAddress[];

  constructor(
    private readonly capsuleStore: CapsuleStore,
    private readonly contractAddress: AztecAddress,
    allowedScopes: AztecAddress[],
    private readonly changeSetId: ChangeSetId,
  ) {
    // The zero address denotes the global capsule scope, which is always permitted.
    this.allowedScopes = [...allowedScopes, AztecAddress.ZERO];
  }

  setCapsule(slot: Fr, capsule: Fr[], scope: AztecAddress): Promise<void> {
    assertAllowedScope(scope, this.allowedScopes);
    return this.capsuleStore.setCapsule(this.contractAddress, slot, capsule, this.changeSetId, scope);
  }

  async getCapsule(slot: Fr, scope: AztecAddress, transientCapsules?: Capsule[]): Promise<Fr[] | null> {
    assertAllowedScope(scope, this.allowedScopes);

    // TODO(#12425): On the following line, the pertinent capsule gets overshadowed by the transient one. Tackle this.
    const maybeTransientCapsule = transientCapsules?.find(
      c =>
        c.contractAddress.equals(this.contractAddress) &&
        c.storageSlot.equals(slot) &&
        (c.scope ?? AztecAddress.ZERO).equals(scope),
    )?.data;

    return (
      maybeTransientCapsule ?? (await this.capsuleStore.getCapsule(this.contractAddress, slot, this.changeSetId, scope))
    );
  }

  deleteCapsule(slot: Fr, scope: AztecAddress): Promise<void> {
    assertAllowedScope(scope, this.allowedScopes);
    return this.capsuleStore.deleteCapsule(this.contractAddress, slot, this.changeSetId, scope);
  }

  copyCapsule(srcSlot: Fr, dstSlot: Fr, numEntries: number, scope: AztecAddress): Promise<void> {
    assertAllowedScope(scope, this.allowedScopes);
    return this.capsuleStore.copyCapsule(this.contractAddress, srcSlot, dstSlot, numEntries, this.changeSetId, scope);
  }
}
