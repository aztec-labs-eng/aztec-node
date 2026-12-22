import { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { AztecAsyncKVStore } from '@aztec-labs/kv-store';
import { openTmpStore } from '@aztec-labs/kv-store/lmdb-v2';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import type { L2TipsProvider } from '@aztec-labs/stdlib/block';
import { makeL2Tips } from '@aztec-labs/stdlib/testing';

import type { FactScope } from './fact_scope.js';
import { FactService } from './fact_service.js';
import { FactStore } from './fact_store.js';
import { FactCollectionKey, FactCollectionTypeKey } from './fact_store_keys.js';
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
  const factCollectionTypeKey = new FactCollectionTypeKey(contract, allowedScope, typeId);
  const disallowedCollectionKey = new FactCollectionKey(contract, disallowedScope, typeId, collectionId);
  const disallowedCollectionTypeKey = new FactCollectionTypeKey(contract, disallowedScope, typeId);

  beforeEach(async () => {
    kv = await openTmpStore('fact-service-test');
    store = new FactStore(kv);
    store.beginChangeSet(changeSetId);
  });

  const makeService = (allowedScopes: AztecAddress[]) =>
    new FactService(store, l2TipsStore, allowedScopes, changeSetId);

  it('delegates record+get for an allowed scope', async () => {
    const service = makeService([allowedAccount]);
    await service.recordFact(factCollectionKey, factTypeId, [factPayload], undefined);

    const collection = await service.getFactCollection(factCollectionKey);
    expect(collection?.facts).toEqual([{ factTypeId, payload: [factPayload], originBlock: undefined }]);
  });

  it('delegates getFactCollectionsByType for an allowed scope', async () => {
    const service = makeService([allowedAccount]);
    await service.recordFact(factCollectionKey, factTypeId, [factPayload], undefined);

    const collections = await service.getFactCollectionsByType(factCollectionTypeKey);
    expect(collections).toEqual([
      { key: factCollectionKey, facts: [{ factTypeId, payload: [factPayload], originBlock: undefined }] },
    ]);
  });

  it('delegates deleteFactCollection for an allowed scope', async () => {
    const service = makeService([allowedAccount]);
    await service.recordFact(factCollectionKey, factTypeId, [factPayload], undefined);
    await service.deleteFactCollection(factCollectionKey);

    expect(await service.getFactCollection(factCollectionKey)).toBeUndefined();
  });

  it('rejects a disallowed scope on recordFact', () => {
    const service = makeService([allowedAccount]);
    expect(() => service.recordFact(disallowedCollectionKey, factTypeId, [factPayload], undefined)).toThrow(
      /not in the allowed scopes/,
    );
  });

  it('rejects a disallowed scope on deleteFactCollection', () => {
    const service = makeService([allowedAccount]);
    expect(() => service.deleteFactCollection(disallowedCollectionKey)).toThrow(/not in the allowed scopes/);
  });

  it('rejects a disallowed scope on getFactCollection', async () => {
    const service = makeService([allowedAccount]);
    await expect(service.getFactCollection(disallowedCollectionKey)).rejects.toThrow(/not in the allowed scopes/);
  });

  it('rejects a disallowed scope on getFactCollectionsByType', async () => {
    const service = makeService([allowedAccount]);
    await expect(service.getFactCollectionsByType(disallowedCollectionTypeKey)).rejects.toThrow(
      /not in the allowed scopes/,
    );
  });

  it('allows the public scope with no allowed accounts', async () => {
    const service = makeService([]);
    const publicCollectionKey = new FactCollectionKey(contract, { type: 'public' }, typeId, collectionId);
    await service.recordFact(publicCollectionKey, factTypeId, [factPayload], undefined);

    const collections = await service.getFactCollectionsByType(
      new FactCollectionTypeKey(contract, { type: 'public' }, typeId),
    );
    expect(collections).toEqual([
      { key: publicCollectionKey, facts: [{ factTypeId, payload: [factPayload], originBlock: undefined }] },
    ]);

    await service.deleteFactCollection(publicCollectionKey);
    expect(await service.getFactCollection(publicCollectionKey)).toBeUndefined();
  });

  it('annotates a retractable fact with its origin block state', async () => {
    const service = makeService([allowedAccount]);
    const blockHash = new Fr(123);
    const blockNumber = finalizedBlockNumber - 1;
    await service.recordFact(factCollectionKey, factTypeId, [factPayload], { blockNumber, blockHash });

    const collection = await service.getFactCollection(factCollectionKey);
    expect(collection?.facts).toEqual([
      {
        factTypeId,
        payload: [factPayload],
        originBlock: { blockNumber, blockHash, blockState: OriginBlockState.Finalized },
      },
    ]);
    expect(await service.getFactCollectionsByType(factCollectionTypeKey)).toEqual([collection]);
  });
});
