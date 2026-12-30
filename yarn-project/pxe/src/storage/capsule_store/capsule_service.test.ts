import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { openTmpStore } from '@aztec-labs/kv-store/lmdb-v2';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';

import { CapsuleService } from './capsule_service.js';
import { CapsuleStore } from './capsule_store.js';

describe('CapsuleService', () => {
  let contract: AztecAddress;
  let allowedScope: AztecAddress;
  let disallowedScope: AztecAddress;
  let capsuleStore: CapsuleStore;
  let capsuleService: CapsuleService;

  const changeSetId = 'test';

  beforeEach(async () => {
    contract = await AztecAddress.random();
    allowedScope = await AztecAddress.random();
    disallowedScope = await AztecAddress.random();
    capsuleStore = new CapsuleStore(await openTmpStore('capsule_service_test'));
    capsuleService = new CapsuleService(capsuleStore, contract, [allowedScope], changeSetId);
    capsuleStore.beginChangeSet(changeSetId);
  });

  it("does not read or delete another contract's capsules", async () => {
    const slot = new Fr(1);
    const capsule = [new Fr(42)];
    const otherContract = await AztecAddress.random();
    const otherContractService = new CapsuleService(capsuleStore, otherContract, [allowedScope], changeSetId);
    await otherContractService.setCapsule(slot, capsule, allowedScope);

    expect(await capsuleService.getCapsule(slot, allowedScope)).toBeNull();
    await capsuleService.deleteCapsule(slot, allowedScope);
    expect(await otherContractService.getCapsule(slot, allowedScope)).toEqual(capsule);
  });

  describe('scope enforcement', () => {
    const slot = new Fr(1);
    const capsule = [new Fr(42)];

    it('setCapsule rejects a disallowed scope', () => {
      expect(() => capsuleService.setCapsule(slot, capsule, disallowedScope)).toThrow(
        'is not in the allowed scopes list',
      );
    });

    it('getCapsule rejects a disallowed scope', async () => {
      await expect(capsuleService.getCapsule(slot, disallowedScope)).rejects.toThrow(
        'is not in the allowed scopes list',
      );
    });

    it('deleteCapsule rejects a disallowed scope', () => {
      expect(() => capsuleService.deleteCapsule(slot, disallowedScope)).toThrow('is not in the allowed scopes list');
    });

    it('copyCapsule rejects a disallowed scope', () => {
      expect(() => capsuleService.copyCapsule(slot, new Fr(5), 1, disallowedScope)).toThrow(
        'is not in the allowed scopes list',
      );
    });

    it('allows operations with an allowed scope', async () => {
      const scope = allowedScope;

      // setCapsule + getCapsule
      await capsuleService.setCapsule(slot, capsule, scope);
      expect(await capsuleService.getCapsule(slot, scope)).toEqual(capsule);

      // deleteCapsule
      await capsuleService.deleteCapsule(slot, scope);
      expect(await capsuleService.getCapsule(slot, scope)).toBeNull();

      // copyCapsule
      await capsuleService.setCapsule(slot, capsule, scope);
      await capsuleService.copyCapsule(slot, new Fr(5), 1, scope);
      expect(await capsuleService.getCapsule(new Fr(5), scope)).toEqual(capsule);
    });

    it('address zero is always allowed even if not in the scopes list', async () => {
      const scope = AztecAddress.ZERO;

      // setCapsule + getCapsule
      await capsuleService.setCapsule(slot, capsule, scope);
      expect(await capsuleService.getCapsule(slot, scope)).toEqual(capsule);

      // deleteCapsule
      await capsuleService.deleteCapsule(slot, scope);
      expect(await capsuleService.getCapsule(slot, scope)).toBeNull();

      // copyCapsule
      await capsuleService.setCapsule(slot, capsule, scope);
      await capsuleService.copyCapsule(slot, new Fr(5), 1, scope);
      expect(await capsuleService.getCapsule(new Fr(5), scope)).toEqual(capsule);
    });

    it('empty allowed scopes rejects requests', async () => {
      const noScopesService = new CapsuleService(capsuleStore, contract, [], changeSetId);
      const scope = allowedScope;
      const err = 'is not in the allowed scopes list';

      expect(() => noScopesService.setCapsule(slot, capsule, scope)).toThrow(err);
      await expect(noScopesService.getCapsule(slot, scope)).rejects.toThrow(err);
      expect(() => noScopesService.deleteCapsule(slot, scope)).toThrow(err);
      expect(() => noScopesService.copyCapsule(slot, new Fr(5), 1, scope)).toThrow(err);
    });
  });
});
