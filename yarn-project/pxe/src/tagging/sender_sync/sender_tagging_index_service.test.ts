import { MAX_TX_LIFETIME } from '@aztec-labs/constants';
import { BlockNumber } from '@aztec-labs/foundation/branded-types';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { KeyStore } from '@aztec-labs/key-store';
import { openTmpStore } from '@aztec-labs/kv-store/lmdb-v2';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import type { L2TipsProvider } from '@aztec-labs/stdlib/block';
import type { AztecNode } from '@aztec-labs/stdlib/interfaces/client';
import { deriveKeys } from '@aztec-labs/stdlib/keys';
import { MessagingSecret, OnchainDeliveryMode } from '@aztec-labs/stdlib/logs';
import { makeL2Tips, randomMessagingSecret } from '@aztec-labs/stdlib/testing';
import { BlockHeader } from '@aztec-labs/stdlib/tx';
import { type MockProxy, mock } from 'jest-mock-extended';

import { SenderTaggingStore } from '../../storage/tagging_store/sender_tagging_store.js';
import { SiloedTagCache } from '../siloed_tag_cache.js';
import { ExecutionTaggingIndexCache } from './execution_tagging_index_cache.js';
import { SenderTaggingIndexService } from './sender_tagging_index_service.js';

describe('SenderTaggingIndexService', () => {
  const anchorBlockHeader = BlockHeader.random({ blockNumber: BlockNumber(100), timestamp: 1_000_000n });
  const changeSetId = 'test';

  let aztecNode: MockProxy<AztecNode>;
  let l2TipsStore: MockProxy<L2TipsProvider>;
  let keyStore: KeyStore;
  let senderTaggingStore: SenderTaggingStore;

  beforeEach(async () => {
    aztecNode = mock<AztecNode>();
    aztecNode.getPrivateLogsByTags.mockImplementation(query => Promise.resolve(query.tags.map(() => [])));
    l2TipsStore = mock<L2TipsProvider>();
    l2TipsStore.getL2Tips.mockResolvedValue(makeL2Tips(0));
    keyStore = new KeyStore(await openTmpStore('key_store'));
    senderTaggingStore = new SenderTaggingStore(await openTmpStore('sender_tagging'));
    senderTaggingStore.beginChangeSet(changeSetId);
  });

  /** Creates a service of a new tx, or of the one that `taggingIndexCache` belongs to. All use the same stores. */
  const makeService = (taggingIndexCache = new ExecutionTaggingIndexCache()) =>
    new SenderTaggingIndexService(
      aztecNode,
      anchorBlockHeader,
      l2TipsStore,
      keyStore,
      senderTaggingStore,
      taggingIndexCache,
      new SiloedTagCache(),
      changeSetId,
    );

  /** Adds an account to the key store, and returns it with its recipient-tsk secret in a contract. */
  const makeRecipient = async () => {
    const keys = await deriveKeys(Fr.random());
    const { address: recipient } = await keyStore.addAccount(keys, Fr.random());
    const contractAddress = await AztecAddress.random();
    const secret = await MessagingSecret.computeFromRecipientTsk(
      keys.masterTaggingSecretKey,
      contractAddress,
      recipient,
      OnchainDeliveryMode.UNCONSTRAINED,
    );
    return { recipient, contractAddress, secret };
  };

  describe('getNextTaggingIndex', () => {
    it('returns consecutive indexes of a secret', async () => {
      const service = makeService();
      const secret = await randomMessagingSecret(OnchainDeliveryMode.UNCONSTRAINED);

      expect(await service.getNextTaggingIndex(secret)).toBe(0);
      expect(await service.getNextTaggingIndex(secret)).toBe(1);
    });

    it('returns the indexes of each secret separately', async () => {
      const service = makeService();
      await service.getNextTaggingIndex(await randomMessagingSecret(OnchainDeliveryMode.UNCONSTRAINED));

      expect(await service.getNextTaggingIndex(await randomMessagingSecret(OnchainDeliveryMode.UNCONSTRAINED))).toBe(0);
    });

    it('skips an index that another service of the tx returned', async () => {
      const taggingIndexCache = new ExecutionTaggingIndexCache();
      const secret = await randomMessagingSecret(OnchainDeliveryMode.UNCONSTRAINED);
      await makeService(taggingIndexCache).getNextTaggingIndex(secret);

      expect(await makeService(taggingIndexCache).getNextTaggingIndex(secret)).toBe(1);
    });

    it('skips an index reserved outside of the tx', async () => {
      const { recipient, contractAddress, secret } = await makeRecipient();
      await makeService().reserveTaggingIndex({ recipient, contractAddress });

      expect(await makeService().getNextTaggingIndex(secret)).toBe(1);
    });
  });

  describe('reserveTaggingIndex', () => {
    it('reserves an index that no other log of the tx uses', async () => {
      const service = makeService();
      const { recipient, contractAddress, secret } = await makeRecipient();

      expect(await service.getNextTaggingIndex(secret)).toBe(0);
      expect(await service.reserveTaggingIndex({ recipient, contractAddress })).toEqual({
        index: 1,
        expirationTimestamp: anchorBlockHeader.globalVariables.timestamp + BigInt(MAX_TX_LIFETIME),
      });
      expect(await service.getNextTaggingIndex(secret)).toBe(2);
    });

    it('fails for a recipient whose keys are not held', async () => {
      await expect(
        makeService().reserveTaggingIndex({
          recipient: await AztecAddress.random(),
          contractAddress: await AztecAddress.random(),
        }),
      ).rejects.toThrow(/not an account whose keys are held/);
    });
  });

  describe('getUsedTaggingIndexRanges', () => {
    it('returns no ranges for a tx that used no indexes', () => {
      expect(makeService().getUsedTaggingIndexRanges()).toEqual([]);
    });

    it('returns the range of each secret separately', async () => {
      const service = makeService();
      const secret = await randomMessagingSecret(OnchainDeliveryMode.UNCONSTRAINED);
      const otherSecret = await randomMessagingSecret(OnchainDeliveryMode.UNCONSTRAINED);

      await service.getNextTaggingIndex(secret);
      await service.getNextTaggingIndex(secret);
      await service.getNextTaggingIndex(otherSecret);

      expect(service.getUsedTaggingIndexRanges()).toEqual([
        { extendedSecret: secret, lowestIndex: 0, highestIndex: 1 },
        { extendedSecret: otherSecret, lowestIndex: 0, highestIndex: 0 },
      ]);
    });

    it('includes a reserved index in the range of its secret', async () => {
      const service = makeService();
      const { recipient, contractAddress, secret } = await makeRecipient();

      await service.getNextTaggingIndex(secret);
      await service.reserveTaggingIndex({ recipient, contractAddress });

      expect(service.getUsedTaggingIndexRanges()).toEqual([
        { extendedSecret: secret, lowestIndex: 0, highestIndex: 1 },
      ]);
    });
  });
});
