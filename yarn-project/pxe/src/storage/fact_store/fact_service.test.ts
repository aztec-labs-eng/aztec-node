import { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { AztecAsyncKVStore } from '@aztec-labs/kv-store';
import { openTmpStore } from '@aztec-labs/kv-store/lmdb-v2';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import type { L2TipsProvider } from '@aztec-labs/stdlib/block';
import { makeL2Tips } from '@aztec-labs/stdlib/testing';

import type { FactScope } from './fact_scope.js';
import { FactService } from './fact_service.js';
import { FactStore } from './fact_store.js';
import { FactCollectionKey } from './fact_store_keys.js';
import { OriginBlockState } from './origin_state.js';

describe('FactService', () => {
  let kv: AztecAsyncKVStore;
  let store: FactStore;

  const changeSetId = 'change-set-1';
  const finalizedBlockNumber = 10;
  const l2TipsStore: L2TipsProvider = { getL2Tips: () => Promise.resolve(makeL2Tips(finalizedBlockNumber)) };
  const contract = AztecAddress.fromFieldUnsafe(new Fr(1));
  const allowedAccount = AztecAddress.fromFieldUnsafe(new Fr(2));
  const allowedScope: FactScope = { type: 'account', account: allowedAccount };
  const disallowedScope: FactScope = { type: 'account', account: AztecAddress.fromFieldUnsafe(new Fr(3)) };
  const typeId = new Fr(10);
  const collectionId = new Fr(20);
  const factTypeId = new Fr(30);
  const factPayload = new Fr(40);

  const factCollectionKey = new FactCollectionKey(contract, allowedScope, typeId, collectionId);

  beforeEach(async () => {
    kv = await openTmpStore('fact-service-test');
    store = new FactStore(kv);
    store.beginChangeSet(changeSetId);
  });

  const makeService = (allowedScopes: AztecAddress[], contractAddress = contract) =>
    new FactService(store, l2TipsStore, contractAddress, allowedScopes, changeSetId);

  it('delegates record+get for an allowed scope', async () => {
    const service = makeService([allowedAccount]);
    await service.recordFact(allowedScope, typeId, collectionId, factTypeId, [factPayload], undefined);

    const collection = await service.getFactCollection(allowedScope, typeId, collectionId);
    expect(collection?.facts).toEqual([{ factTypeId, payload: [factPayload], originBlock: undefined }]);
  });

  it('delegates getFactCollectionsByType for an allowed scope', async () => {
    const service = makeService([allowedAccount]);
    await service.recordFact(allowedScope, typeId, collectionId, factTypeId, [factPayload], undefined);

    const collections = await service.getFactCollectionsByType(allowedScope, typeId);
    expect(collections).toEqual([
      { key: factCollectionKey, facts: [{ factTypeId, payload: [factPayload], originBlock: undefined }] },
    ]);
  });

  it('delegates deleteFactCollection for an allowed scope', async () => {
    const service = makeService([allowedAccount]);
    await service.recordFact(allowedScope, typeId, collectionId, factTypeId, [factPayload], undefined);
    await service.deleteFactCollection(allowedScope, typeId, collectionId);

    expect(await service.getFactCollection(allowedScope, typeId, collectionId)).toBeUndefined();
  });

  it("does not read or delete another contract's fact collections", async () => {
    const service = makeService([allowedAccount]);
    const otherContractService = makeService([allowedAccount], AztecAddress.fromFieldUnsafe(new Fr(4)));
    await otherContractService.recordFact(allowedScope, typeId, collectionId, factTypeId, [factPayload], undefined);

    expect(await service.getFactCollection(allowedScope, typeId, collectionId)).toBeUndefined();
    expect(await service.getFactCollectionsByType(allowedScope, typeId)).toEqual([]);
    await service.deleteFactCollection(allowedScope, typeId, collectionId);
    expect(await otherContractService.getFactCollection(allowedScope, typeId, collectionId)).toBeDefined();
  });

  it('rejects a disallowed scope on recordFact', () => {
    const service = makeService([allowedAccount]);
    expect(() =>
      service.recordFact(disallowedScope, typeId, collectionId, factTypeId, [factPayload], undefined),
    ).toThrow(/not in the allowed scopes/);
  });

  it('rejects a disallowed scope on deleteFactCollection', () => {
    const service = makeService([allowedAccount]);
    expect(() => service.deleteFactCollection(disallowedScope, typeId, collectionId)).toThrow(
      /not in the allowed scopes/,
    );
  });

  it('rejects a disallowed scope on getFactCollection', async () => {
    const service = makeService([allowedAccount]);
    await expect(service.getFactCollection(disallowedScope, typeId, collectionId)).rejects.toThrow(
      /not in the allowed scopes/,
    );
  });

  it('rejects a disallowed scope on getFactCollectionsByType', async () => {
    const service = makeService([allowedAccount]);
    await expect(service.getFactCollectionsByType(disallowedScope, typeId)).rejects.toThrow(
      /not in the allowed scopes/,
    );
  });

  it('allows the public scope with no allowed accounts', async () => {
    const service = makeService([]);
    const publicScope: FactScope = { type: 'public' };
    await service.recordFact(publicScope, typeId, collectionId, factTypeId, [factPayload], undefined);

    const collections = await service.getFactCollectionsByType(publicScope, typeId);
    expect(collections).toEqual([
      {
        key: new FactCollectionKey(contract, publicScope, typeId, collectionId),
        facts: [{ factTypeId, payload: [factPayload], originBlock: undefined }],
      },
    ]);

    await service.deleteFactCollection(publicScope, typeId, collectionId);
    expect(await service.getFactCollection(publicScope, typeId, collectionId)).toBeUndefined();
  });

  it('annotates a retractable fact with its origin block state', async () => {
    const service = makeService([allowedAccount]);
    const blockHash = new Fr(123);
    const blockNumber = finalizedBlockNumber - 1;
    await service.recordFact(allowedScope, typeId, collectionId, factTypeId, [factPayload], { blockNumber, blockHash });

    const collection = await service.getFactCollection(allowedScope, typeId, collectionId);
    expect(collection?.facts).toEqual([
      {
        factTypeId,
        payload: [factPayload],
        originBlock: { blockNumber, blockHash, blockState: OriginBlockState.Finalized },
      },
    ]);
    expect(await service.getFactCollectionsByType(allowedScope, typeId)).toEqual([collection]);
  });
});
