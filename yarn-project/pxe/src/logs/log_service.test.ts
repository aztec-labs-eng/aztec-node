import { INITIAL_L2_BLOCK_NUM } from '@aztec-labs/constants';
import { BlockNumber } from '@aztec-labs/foundation/branded-types';
import { times } from '@aztec-labs/foundation/collection';
import { randomInt } from '@aztec-labs/foundation/crypto/random';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { Point } from '@aztec-labs/foundation/curves/grumpkin';
import { KeyStore } from '@aztec-labs/key-store';
import { openTmpStore } from '@aztec-labs/kv-store/lmdb-v2';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import type { L2TipsProvider } from '@aztec-labs/stdlib/block';
import type { CompleteAddress } from '@aztec-labs/stdlib/contract';
import { MAX_LOGS_PER_TAG } from '@aztec-labs/stdlib/interfaces/api-limit';
import type { AztecNode } from '@aztec-labs/stdlib/interfaces/server';
import { deriveKeys } from '@aztec-labs/stdlib/keys';
import {
  type LogResult,
  MessagingSecret,
  MessagingSecretKind,
  OnchainDeliveryMode,
  SiloedTag,
  Tag,
  computeAddressDerivedPreMessagingSecret,
  computeArbitrarySecretPreMessagingSecret,
} from '@aztec-labs/stdlib/logs';
import { makeBlockHeader, makeL2Tips, randomPrivateLogResult } from '@aztec-labs/stdlib/testing';
import { type MockProxy, mock } from 'jest-mock-extended';

import {
  type LogRetrievalRequest,
  LogSource,
} from '../contract_function_simulator/noir-structs/log_retrieval_request.js';
import { LEGACY_STREAM_KINDS } from '../contract_function_simulator/noir-structs/messaging_secret_kind.js';
import { Option } from '../contract_function_simulator/noir-structs/option.js';
import { KeyService } from '../keys/key_service.js';
import { AddressStore } from '../storage/address_store/address_store.js';
import { MessagingSecretSourcesStore } from '../storage/tagging_store/messaging_secret_sources_store.js';
import { RecipientTaggingStore } from '../storage/tagging_store/recipient_tagging_store.js';
import { SiloedTagCache } from '../tagging/siloed_tag_cache.js';
import { STREAM_KINDS } from '../test_utils.js';
import { LogService } from './log_service.js';

describe('LogService', () => {
  let contractAddress: AztecAddress;
  let aztecNode: MockProxy<AztecNode>;
  let keyStore: KeyStore;
  let addressStore: AddressStore;
  let messagingSecretSourcesStore: MessagingSecretSourcesStore;
  let logService: LogService;

  describe('fetchLogsByTag', () => {
    const tag = Tag.random();

    beforeEach(async () => {
      contractAddress = await AztecAddress.random();
      ({ aztecNode, keyStore, messagingSecretSourcesStore, addressStore, logService } = await createTestLogService());

      aztecNode.getPrivateLogsByTags.mockReset();
      aztecNode.getPublicLogsByTags.mockReset();
      aztecNode.getTxEffect.mockReset();
    });

    it('returns empty arrays if no logs are found', async () => {
      aztecNode.getPrivateLogsByTags.mockResolvedValue([[]]);
      aztecNode.getPublicLogsByTags.mockResolvedValue([[]]);
      const request = makeLogRetrievalRequest(contractAddress, tag);
      const responses = await logService.fetchLogsByTag(contractAddress, [request]);
      expect(responses).toEqual([[]]);
    });

    it('returns all logs when multiple public logs exist for a single tag', async () => {
      const scopedLog1 = randomPrivateLogResult({ includeEffects: true });
      const scopedLog2 = randomPrivateLogResult({ includeEffects: true });

      aztecNode.getPublicLogsByTags.mockResolvedValue([[scopedLog1, scopedLog2]]);
      aztecNode.getPrivateLogsByTags.mockResolvedValue([[]]);

      const request = makeLogRetrievalRequest(contractAddress, tag);
      const responses = await logService.fetchLogsByTag(contractAddress, [request]);

      expect(responses[0]).toHaveLength(2);
      expect(responses[0][0].txHash).toEqual(scopedLog1.txHash);
      expect(responses[0][1].txHash).toEqual(scopedLog2.txHash);
    });

    it('returns all logs when multiple private logs exist for a single tag', async () => {
      const scopedLog1 = randomPrivateLogResult({ includeEffects: true });
      const scopedLog2 = randomPrivateLogResult({ includeEffects: true });

      aztecNode.getPublicLogsByTags.mockResolvedValue([[]]);
      aztecNode.getPrivateLogsByTags.mockResolvedValue([[scopedLog1, scopedLog2]]);

      const request = makeLogRetrievalRequest(contractAddress, tag);
      const responses = await logService.fetchLogsByTag(contractAddress, [request]);

      expect(responses[0]).toHaveLength(2);
      expect(responses[0][0].txHash).toEqual(scopedLog1.txHash);
      expect(responses[0][1].txHash).toEqual(scopedLog2.txHash);
    });

    // Contracts pair the logs of a message emitted under several tags by their position in each tag's logs.
    it("keeps the node's order of a tag's private logs across pages", async () => {
      const logs = times(MAX_LOGS_PER_TAG + 3, () => randomPrivateLogResult({ includeEffects: true }));

      aztecNode.getPrivateLogsByTags
        .mockResolvedValueOnce([logs.slice(0, MAX_LOGS_PER_TAG)])
        .mockResolvedValueOnce([logs.slice(MAX_LOGS_PER_TAG)]);

      const request = makeLogRetrievalRequest(contractAddress, tag, LogSource.PRIVATE);
      const responses = await logService.fetchLogsByTag(contractAddress, [request]);

      expect(responses[0].map(log => log.txHash)).toEqual(logs.map(log => log.txHash));
    });

    it('returns combined public and private logs for a single tag', async () => {
      const publicLog = randomPrivateLogResult({ includeEffects: true });
      const privateLog = randomPrivateLogResult({ includeEffects: true });

      aztecNode.getPublicLogsByTags.mockResolvedValue([[publicLog]]);
      aztecNode.getPrivateLogsByTags.mockResolvedValue([[privateLog]]);

      const request = makeLogRetrievalRequest(contractAddress, tag);
      const responses = await logService.fetchLogsByTag(contractAddress, [request]);

      expect(responses[0]).toHaveLength(2);
      expect(responses[0][0].txHash).toEqual(publicLog.txHash);
      expect(responses[0][1].txHash).toEqual(privateLog.txHash);
    });

    it('returns every public log before the private ones, each source in the order its logs were emitted', async () => {
      // Block 1 has two transactions: the first emits the private log `a` and the public log `p`, the second the
      // private logs `b` and `c`. Block 2 has one, which emits the private log `d` and the public log `q`. The node
      // returns the logs of each source in the order they were emitted.
      const [a, b, c, d, p, q] = times(6, () => randomPrivateLogResult({ includeEffects: true }));
      aztecNode.getPublicLogsByTags.mockResolvedValue([[p, q]]);
      aztecNode.getPrivateLogsByTags.mockResolvedValue([[a, b, c, d]]);

      const request = makeLogRetrievalRequest(contractAddress, tag);
      const responses = await logService.fetchLogsByTag(contractAddress, [request]);

      expect(responses[0].map(log => log.logData)).toEqual([p, q, a, b, c, d].map(log => log.logData));
    });

    it('threads the origin block number, timestamp and hash from the source log', async () => {
      const publicLog = randomPrivateLogResult({ includeEffects: true });
      const privateLog = randomPrivateLogResult({ includeEffects: true });

      aztecNode.getPublicLogsByTags.mockResolvedValue([[publicLog]]);
      aztecNode.getPrivateLogsByTags.mockResolvedValue([[privateLog]]);

      const request = makeLogRetrievalRequest(contractAddress, tag);
      const responses = await logService.fetchLogsByTag(contractAddress, [request]);

      expect(responses[0][0].blockNumber).toEqual(publicLog.blockNumber);
      expect(responses[0][0].blockTimestamp).toEqual(publicLog.blockTimestamp);
      expect(responses[0][0].blockHash).toEqual(publicLog.blockHash);
      expect(responses[0][1].blockNumber).toEqual(privateLog.blockNumber);
      expect(responses[0][1].blockTimestamp).toEqual(privateLog.blockTimestamp);
      expect(responses[0][1].blockHash).toEqual(privateLog.blockHash);
    });

    it('rejects a batch where at least one request targets a different contract', async () => {
      const differentContract = await AztecAddress.random();
      const validRequest = makeLogRetrievalRequest(contractAddress, tag);
      const invalidRequest = makeLogRetrievalRequest(differentContract, Tag.random());

      await expect(logService.fetchLogsByTag(contractAddress, [validRequest, invalidRequest])).rejects.toThrow(
        /Got a log retrieval request from/,
      );
    });

    it('batches multiple requests into single RPC calls', async () => {
      const tag1 = Tag.random();
      const tag2 = Tag.random();
      const tag3 = Tag.random();

      const publicLog1 = randomPrivateLogResult({ includeEffects: true });
      const privateLog2 = randomPrivateLogResult({ includeEffects: true });

      aztecNode.getPublicLogsByTags.mockResolvedValue([[publicLog1], [], []]);
      aztecNode.getPrivateLogsByTags.mockResolvedValue([[], [privateLog2], []]);

      const requests = [
        makeLogRetrievalRequest(contractAddress, tag1),
        makeLogRetrievalRequest(contractAddress, tag2),
        makeLogRetrievalRequest(contractAddress, tag3),
      ];

      const responses = await logService.fetchLogsByTag(contractAddress, requests);

      expect(responses).toHaveLength(3);
      expect(responses[0]).toHaveLength(1);
      expect(responses[0][0].txHash).toEqual(publicLog1.txHash);
      expect(responses[1]).toHaveLength(1);
      expect(responses[1][0].txHash).toEqual(privateLog2.txHash);
      expect(responses[2]).toEqual([]);

      expect(aztecNode.getPublicLogsByTags).toHaveBeenCalledTimes(1);
      expect(aztecNode.getPrivateLogsByTags).toHaveBeenCalledTimes(1);
    });

    it('returns empty array for empty requests', async () => {
      const responses = await logService.fetchLogsByTag(contractAddress, []);
      expect(responses).toEqual([]);
      expect(aztecNode.getPublicLogsByTags).not.toHaveBeenCalled();
      expect(aztecNode.getPrivateLogsByTags).not.toHaveBeenCalled();
    });

    describe('block range filtering', () => {
      // Range filtering happens in the node (Phase 2 pushed it down). These tests just verify the
      // service forwards `fromBlock`/`toBlock` and stitches whatever the node returns.
      it('forwards fromBlock to the node', async () => {
        const logAtBoundary = randomPrivateLogResult({ blockNumber: 10, includeEffects: true });

        aztecNode.getPublicLogsByTags.mockResolvedValue([[logAtBoundary]]);
        aztecNode.getPrivateLogsByTags.mockResolvedValue([[]]);

        const request = makeLogRetrievalRequest(
          contractAddress,
          tag,
          LogSource.PUBLIC_AND_PRIVATE,
          Option.some(BlockNumber(10)),
        );
        const responses = await logService.fetchLogsByTag(contractAddress, [request]);

        expect(aztecNode.getPublicLogsByTags).toHaveBeenCalledWith(
          expect.objectContaining({ fromBlock: BlockNumber(10) }),
        );
        expect(responses[0]).toHaveLength(1);
        expect(responses[0][0].txHash).toEqual(logAtBoundary.txHash);
      });

      it('forwards toBlock to the node', async () => {
        const logBeforeBoundary = randomPrivateLogResult({ blockNumber: 9, includeEffects: true });

        aztecNode.getPublicLogsByTags.mockResolvedValue([[logBeforeBoundary]]);
        aztecNode.getPrivateLogsByTags.mockResolvedValue([[]]);

        const request = makeLogRetrievalRequest(
          contractAddress,
          tag,
          LogSource.PUBLIC_AND_PRIVATE,
          undefined,
          Option.some(BlockNumber(10)),
        );
        const responses = await logService.fetchLogsByTag(contractAddress, [request]);

        expect(aztecNode.getPublicLogsByTags).toHaveBeenCalledWith(
          expect.objectContaining({ toBlock: BlockNumber(10) }),
        );
        expect(responses[0]).toHaveLength(1);
        expect(responses[0][0].txHash).toEqual(logBeforeBoundary.txHash);
      });

      it('forwards both fromBlock and toBlock to the node', async () => {
        const logInRange = randomPrivateLogResult({ blockNumber: 15, includeEffects: true });

        aztecNode.getPublicLogsByTags.mockResolvedValue([[logInRange]]);
        aztecNode.getPrivateLogsByTags.mockResolvedValue([[]]);

        const request = makeLogRetrievalRequest(
          contractAddress,
          tag,
          LogSource.PUBLIC_AND_PRIVATE,
          Option.some(BlockNumber(10)),
          Option.some(BlockNumber(20)),
        );
        const responses = await logService.fetchLogsByTag(contractAddress, [request]);

        expect(aztecNode.getPublicLogsByTags).toHaveBeenCalledWith(
          expect.objectContaining({ fromBlock: BlockNumber(10), toBlock: BlockNumber(20) }),
        );
        expect(responses[0]).toHaveLength(1);
        expect(responses[0][0].txHash).toEqual(logInRange.txHash);
      });
    });

    describe('source filtering', () => {
      it('returns only public logs and skips private RPC when source is PUBLIC', async () => {
        const publicLog = randomPrivateLogResult({ includeEffects: true });

        aztecNode.getPublicLogsByTags.mockResolvedValue([[publicLog]]);

        const request = makeLogRetrievalRequest(contractAddress, tag, LogSource.PUBLIC);
        const responses = await logService.fetchLogsByTag(contractAddress, [request]);

        expect(responses[0]).toHaveLength(1);
        expect(responses[0][0].txHash).toEqual(publicLog.txHash);
        expect(aztecNode.getPrivateLogsByTags).not.toHaveBeenCalled();
      });

      it('returns only private logs and skips public RPC when source is PRIVATE', async () => {
        const privateLog = randomPrivateLogResult({ includeEffects: true });

        aztecNode.getPrivateLogsByTags.mockResolvedValue([[privateLog]]);

        const request = makeLogRetrievalRequest(contractAddress, tag, LogSource.PRIVATE);
        const responses = await logService.fetchLogsByTag(contractAddress, [request]);

        expect(responses[0]).toHaveLength(1);
        expect(responses[0][0].txHash).toEqual(privateLog.txHash);
        expect(aztecNode.getPublicLogsByTags).not.toHaveBeenCalled();
      });

      it('only sends relevant tags per source in a mixed batch', async () => {
        const tag1 = Tag.random();
        const tag2 = Tag.random();
        const tag3 = Tag.random();

        const publicLog1 = randomPrivateLogResult({ includeEffects: true });
        const privateLog2 = randomPrivateLogResult({ includeEffects: true });
        const publicLog3 = randomPrivateLogResult({ includeEffects: true });
        const privateLog3 = randomPrivateLogResult({ includeEffects: true });

        aztecNode.getPublicLogsByTags.mockResolvedValue([[publicLog1], [publicLog3]]);
        aztecNode.getPrivateLogsByTags.mockResolvedValue([[privateLog2], [privateLog3]]);

        const requests = [
          makeLogRetrievalRequest(contractAddress, tag1, LogSource.PUBLIC),
          makeLogRetrievalRequest(contractAddress, tag2, LogSource.PRIVATE),
          makeLogRetrievalRequest(contractAddress, tag3, LogSource.PUBLIC_AND_PRIVATE),
        ];

        const responses = await logService.fetchLogsByTag(contractAddress, requests);

        // Public RPC receives tag1 and tag3, private RPC receives tag2 and tag3
        expect(aztecNode.getPublicLogsByTags).toHaveBeenCalledTimes(1);
        const publicCallTags = aztecNode.getPublicLogsByTags.mock.calls[0][0].tags as Tag[];
        expect(publicCallTags).toHaveLength(2);
        expect(publicCallTags[0]).toEqual(tag1);
        expect(publicCallTags[1]).toEqual(tag3);

        expect(aztecNode.getPrivateLogsByTags).toHaveBeenCalledTimes(1);
        const privateCallTags = aztecNode.getPrivateLogsByTags.mock.calls[0][0].tags as SiloedTag[];
        expect(privateCallTags).toHaveLength(2);
        const expectedSiloedTag2 = await SiloedTag.computeFromTagAndApp(tag2, contractAddress);
        const expectedSiloedTag3 = await SiloedTag.computeFromTagAndApp(tag3, contractAddress);
        expect(privateCallTags[0]).toEqual(expectedSiloedTag2);
        expect(privateCallTags[1]).toEqual(expectedSiloedTag3);

        expect(responses[0]).toHaveLength(1);
        expect(responses[0][0].txHash).toEqual(publicLog1.txHash);
        expect(responses[1]).toHaveLength(1);
        expect(responses[1][0].txHash).toEqual(privateLog2.txHash);
        expect(responses[2]).toHaveLength(2);
        expect(responses[2][0].txHash).toEqual(publicLog3.txHash);
        expect(responses[2][1].txHash).toEqual(privateLog3.txHash);
      });
    });
  });

  describe('fetchTaggedLogs', () => {
    let recipient: AztecAddress;
    let scopes: AztecAddress[];
    let sharedSecret: Point;

    beforeEach(async () => {
      contractAddress = await AztecAddress.random();

      const l2TipsProvider = mock<L2TipsProvider>();
      scopes = [];
      ({ aztecNode, keyStore, messagingSecretSourcesStore, addressStore, logService } = await createTestLogService(
        l2TipsProvider,
        scopes,
      ));
      l2TipsProvider.getL2Tips.mockResolvedValue(makeL2Tips(0));

      const completeAddress = await keyStore.addAccount(await deriveKeys(Fr.random()), Fr.random());
      await addressStore.addCompleteAddress(completeAddress);
      recipient = completeAddress.address;
      scopes.push(recipient);

      sharedSecret = await Point.random();
    });

    it('scans handshake secrets under the handshake derivation for both delivery modes', async () => {
      await messagingSecretSourcesStore.addSharedSecret(recipient, 'handshake', sharedSecret);
      const [unconstrainedTag, constrainedTag] = await handshakeTags(sharedSecret, contractAddress);

      const unconstrainedLog = randomPrivateLogResult({ includeEffects: true });
      const constrainedLog = randomPrivateLogResult({ includeEffects: true });
      servePrivateLogsByTag(
        aztecNode,
        new Map([
          [unconstrainedTag.toString(), unconstrainedLog],
          [constrainedTag.toString(), constrainedLog],
        ]),
      );

      const logs = await logService.fetchTaggedLogs(contractAddress, recipient, STREAM_KINDS, LEGACY_STREAM_KINDS, []);

      const txHashes = logs.map(l => l.txHash);
      expect(txHashes).toContainEqual(unconstrainedLog.txHash);
      expect(txHashes).toContainEqual(constrainedLog.txHash);
    });

    it('does not scan arbitrary secrets under the handshake derivation', async () => {
      await messagingSecretSourcesStore.addSharedSecret(recipient, 'arbitrary-secret', sharedSecret);
      const [unconstrainedTag, constrainedTag] = await handshakeTags(sharedSecret, contractAddress);

      const directionalLog = randomPrivateLogResult({ includeEffects: true });
      const handshakeStreamLog = randomPrivateLogResult({ includeEffects: true });
      servePrivateLogsByTag(
        aztecNode,
        new Map([
          [(await directionalTag(sharedSecret, contractAddress, recipient)).toString(), directionalLog],
          [unconstrainedTag.toString(), handshakeStreamLog],
          [constrainedTag.toString(), handshakeStreamLog],
        ]),
      );

      const logs = await logService.fetchTaggedLogs(contractAddress, recipient, STREAM_KINDS, LEGACY_STREAM_KINDS, []);

      const txHashes = logs.map(l => l.txHash);
      expect(txHashes).toContainEqual(directionalLog.txHash);
      expect(txHashes).not.toContainEqual(handshakeStreamLog.txHash);
    });

    it('does not scan handshake secrets under the directional derivation', async () => {
      await messagingSecretSourcesStore.addSharedSecret(recipient, 'handshake', sharedSecret);
      const [unconstrainedTag] = await handshakeTags(sharedSecret, contractAddress);

      const handshakeStreamLog = randomPrivateLogResult({ includeEffects: true });
      const directionalLog = randomPrivateLogResult({ includeEffects: true });
      servePrivateLogsByTag(
        aztecNode,
        new Map([
          [unconstrainedTag.toString(), handshakeStreamLog],
          [(await directionalTag(sharedSecret, contractAddress, recipient)).toString(), directionalLog],
        ]),
      );

      const logs = await logService.fetchTaggedLogs(contractAddress, recipient, STREAM_KINDS, LEGACY_STREAM_KINDS, []);

      const txHashes = logs.map(l => l.txHash);
      expect(txHashes).toContainEqual(handshakeStreamLog.txHash);
      expect(txHashes).not.toContainEqual(directionalLog.txHash);
    });

    it.each([OnchainDeliveryMode.UNCONSTRAINED, OnchainDeliveryMode.CONSTRAINED])(
      'scans the %s secret derived from the recipient tsk without registering a sender',
      async deliveryMode => {
        const log = randomPrivateLogResult({ includeEffects: true });
        servePrivateLogsByTag(aztecNode, new Map([[(await recipientTskTag(recipient, deliveryMode)).toString(), log]]));

        const logs = await logService.fetchTaggedLogs(
          contractAddress,
          recipient,
          STREAM_KINDS,
          LEGACY_STREAM_KINDS,
          [],
        );

        expect(logs.map(l => l.txHash)).toEqual([log.txHash]);
      },
    );

    it('keeps the messages of accounts that share a tsk apart', async () => {
      const keys = await deriveKeys(Fr.random());
      const firstAccount = await keyStore.addAccount(keys, Fr.random());
      const secondAccount = await keyStore.addAccount(keys, Fr.random());
      await addressStore.addCompleteAddress(firstAccount);
      await addressStore.addCompleteAddress(secondAccount);
      scopes.push(firstAccount.address, secondAccount.address);

      const log = randomPrivateLogResult({ includeEffects: true });
      servePrivateLogsByTag(
        aztecNode,
        new Map([[(await recipientTskTag(secondAccount.address, OnchainDeliveryMode.UNCONSTRAINED)).toString(), log]]),
      );

      expect(
        await logService.fetchTaggedLogs(contractAddress, firstAccount.address, STREAM_KINDS, LEGACY_STREAM_KINDS, []),
      ).toEqual([]);

      const logs = await logService.fetchTaggedLogs(
        contractAddress,
        secondAccount.address,
        STREAM_KINDS,
        LEGACY_STREAM_KINDS,
        [],
      );
      expect(logs.map(l => l.txHash)).toEqual([log.txHash]);
    });

    it('returns a log once when a registered secret coincides with a provided one', async () => {
      await messagingSecretSourcesStore.addSharedSecret(recipient, 'handshake', sharedSecret);
      const providedSecret = await MessagingSecret.computeFromHandshakeSecret(
        sharedSecret,
        contractAddress,
        OnchainDeliveryMode.UNCONSTRAINED,
      );

      const log = randomPrivateLogResult({ includeEffects: true });
      servePrivateLogsByTag(
        aztecNode,
        new Map([[(await SiloedTag.compute({ extendedSecret: providedSecret, index: 0 })).toString(), log]]),
      );

      const logs = await logService.fetchTaggedLogs(contractAddress, recipient, STREAM_KINDS, LEGACY_STREAM_KINDS, [
        providedSecret,
      ]);

      expect(logs.map(l => l.txHash)).toEqual([log.txHash]);
    });

    it('returns each log with the messaging secret that found it', async () => {
      const providedSecret = new MessagingSecret(Fr.random(), contractAddress, OnchainDeliveryMode.UNCONSTRAINED);
      const tskLog = randomPrivateLogResult({ includeEffects: true });
      const providedLog = randomPrivateLogResult({ includeEffects: true });
      servePrivateLogsByTag(
        aztecNode,
        new Map([
          [(await recipientTskTag(recipient, OnchainDeliveryMode.UNCONSTRAINED)).toString(), tskLog],
          [(await SiloedTag.compute({ extendedSecret: providedSecret, index: 0 })).toString(), providedLog],
        ]),
      );

      const logs = await logService.fetchTaggedLogs(contractAddress, recipient, STREAM_KINDS, LEGACY_STREAM_KINDS, [
        providedSecret,
      ]);

      const recipientTskSecret = await MessagingSecret.computeFromRecipientTsk(
        await keyStore.getMasterTaggingSecretKey(recipient),
        contractAddress,
        recipient,
        OnchainDeliveryMode.UNCONSTRAINED,
      );
      expect(logs.map(l => [l.txHash, l.messagingSecret])).toEqual(
        expect.arrayContaining([
          [tskLog.txHash, recipientTskSecret],
          [providedLog.txHash, providedSecret],
        ]),
      );
      expect(logs).toHaveLength(2);
    });

    it('scans registered and provided secrets for a recipient whose keys are not held', async () => {
      const keylessRecipient = await AztecAddress.random();
      scopes.push(keylessRecipient);
      await messagingSecretSourcesStore.addSharedSecret(keylessRecipient, 'arbitrary-secret', sharedSecret);
      const providedSecret = new MessagingSecret(Fr.random(), contractAddress, OnchainDeliveryMode.UNCONSTRAINED);

      const registeredLog = randomPrivateLogResult({ includeEffects: true });
      const providedLog = randomPrivateLogResult({ includeEffects: true });
      servePrivateLogsByTag(
        aztecNode,
        new Map([
          [(await directionalTag(sharedSecret, contractAddress, keylessRecipient)).toString(), registeredLog],
          [(await SiloedTag.compute({ extendedSecret: providedSecret, index: 0 })).toString(), providedLog],
        ]),
      );

      const logs = await logService.fetchTaggedLogs(
        contractAddress,
        keylessRecipient,
        STREAM_KINDS,
        LEGACY_STREAM_KINDS,
        [providedSecret],
      );

      expect(logs.map(l => l.txHash)).toEqual(expect.arrayContaining([registeredLog.txHash, providedLog.txHash]));
      expect(logs).toHaveLength(2);
    });

    it.each([
      ['recipient tsk', [MessagingSecretKind.RECIPIENT_TSK], [], 'tsk'],
      ['registered arbitrary secret', [MessagingSecretKind.ARBITRARY_SECRET], [], 'arbitrary'],
      ['wallet registered handshake', [], [MessagingSecretKind.WALLET_REGISTERED_HANDSHAKE], 'handshake'],
    ] as const)(
      'searches only with the %s secrets when that is the only kind selected',
      async (_, secretKinds, legacySecretKinds, expected) => {
        const arbitrarySecret = await Point.random();
        await messagingSecretSourcesStore.addSharedSecret(recipient, 'handshake', sharedSecret);
        await messagingSecretSourcesStore.addSharedSecret(recipient, 'arbitrary-secret', arbitrarySecret);
        const [handshakeTag] = await handshakeTags(sharedSecret, contractAddress);

        const logs = {
          tsk: randomPrivateLogResult({ includeEffects: true }),
          handshake: randomPrivateLogResult({ includeEffects: true }),
          arbitrary: randomPrivateLogResult({ includeEffects: true }),
        };
        servePrivateLogsByTag(
          aztecNode,
          new Map([
            [(await recipientTskTag(recipient, OnchainDeliveryMode.UNCONSTRAINED)).toString(), logs.tsk],
            [handshakeTag.toString(), logs.handshake],
            [(await directionalTag(arbitrarySecret, contractAddress, recipient)).toString(), logs.arbitrary],
          ]),
        );

        const found = await logService.fetchTaggedLogs(
          contractAddress,
          recipient,
          [...secretKinds],
          [...legacySecretKinds],
          [],
        );

        expect(found.map(l => l.txHash)).toEqual([logs[expected].txHash]);
      },
    );

    it('keeps the current and the legacy streams of the registered arbitrary secrets apart', async () => {
      await messagingSecretSourcesStore.addSharedSecret(recipient, 'arbitrary-secret', sharedSecret);
      const preMessagingSecret = await computeArbitrarySecretPreMessagingSecret(
        sharedSecret,
        contractAddress,
        recipient,
      );
      const legacyTag = await SiloedTag.compute({
        extendedSecret: new MessagingSecret(preMessagingSecret, contractAddress, OnchainDeliveryMode.UNCONSTRAINED),
        index: 0,
      });
      const currentLog = randomPrivateLogResult({ includeEffects: true });
      const legacyLog = randomPrivateLogResult({ includeEffects: true });
      servePrivateLogsByTag(
        aztecNode,
        new Map([
          [(await directionalTag(sharedSecret, contractAddress, recipient)).toString(), currentLog],
          [legacyTag.toString(), legacyLog],
        ]),
      );

      const kind = MessagingSecretKind.ARBITRARY_SECRET;
      const current = await logService.fetchTaggedLogs(contractAddress, recipient, [kind], [], []);
      const legacy = await logService.fetchTaggedLogs(contractAddress, recipient, [], [kind], []);

      expect(current.map(l => l.txHash)).toEqual([currentLog.txHash]);
      expect(legacy.map(l => l.txHash)).toEqual([legacyLog.txHash]);
    });

    it('rejects a search of the legacy streams of recipient tsk secrets', async () => {
      await expect(
        logService.fetchTaggedLogs(contractAddress, recipient, [], [MessagingSecretKind.RECIPIENT_TSK], []),
      ).rejects.toThrow('Recipient tsk secrets have no legacy streams');
    });

    it('rejects a search of the current streams of wallet registered handshakes', async () => {
      await expect(
        logService.fetchTaggedLogs(
          contractAddress,
          recipient,
          [MessagingSecretKind.WALLET_REGISTERED_HANDSHAKE],
          [],
          [],
        ),
      ).rejects.toThrow('only have legacy streams');
    });

    it.each([MessagingSecretKind.HANDSHAKE, MessagingSecretKind.HYBRID, MessagingSecretKind.ECDH])(
      'rejects a search with kind %s, whose secrets PXE does not derive or store',
      async kind => {
        await expect(logService.fetchTaggedLogs(contractAddress, recipient, [kind], [], [])).rejects.toThrow(
          'PXE does not derive or store',
        );
        await expect(logService.fetchTaggedLogs(contractAddress, recipient, [], [kind], [])).rejects.toThrow(
          'PXE does not derive or store',
        );
      },
    );

    it('searches with provided secrets when no secret kind is selected', async () => {
      const providedSecret = new MessagingSecret(Fr.random(), contractAddress, OnchainDeliveryMode.UNCONSTRAINED);
      const tskLog = randomPrivateLogResult({ includeEffects: true });
      const providedLog = randomPrivateLogResult({ includeEffects: true });
      servePrivateLogsByTag(
        aztecNode,
        new Map([
          [(await recipientTskTag(recipient, OnchainDeliveryMode.UNCONSTRAINED)).toString(), tskLog],
          [(await SiloedTag.compute({ extendedSecret: providedSecret, index: 0 })).toString(), providedLog],
        ]),
      );

      const found = await logService.fetchTaggedLogs(contractAddress, recipient, [], [], [providedSecret]);

      expect(found.map(l => l.txHash)).toEqual([providedLog.txHash]);
    });

    it('rejects a recipient outside the allowed scopes', async () => {
      const outOfScope = await AztecAddress.random();
      await expect(
        logService.fetchTaggedLogs(contractAddress, outOfScope, STREAM_KINDS, LEGACY_STREAM_KINDS, []),
      ).rejects.toThrow(/not in the allowed scopes/);
    });

    function handshakeTags(secret: Point, app: AztecAddress): Promise<SiloedTag[]> {
      return Promise.all(
        [OnchainDeliveryMode.UNCONSTRAINED, OnchainDeliveryMode.CONSTRAINED].map(async deliveryMode =>
          SiloedTag.compute({
            extendedSecret: await MessagingSecret.computeFromHandshakeSecret(secret, app, deliveryMode),
            index: 0,
          }),
        ),
      );
    }

    async function directionalTag(secret: Point, app: AztecAddress, directedTo: AztecAddress): Promise<SiloedTag> {
      const directionalSecret = await MessagingSecret.computeFromArbitrarySecret(secret, app, directedTo);
      return SiloedTag.compute({ extendedSecret: directionalSecret, index: 0 });
    }

    async function recipientTskTag(
      taggedRecipient: AztecAddress,
      deliveryMode: OnchainDeliveryMode,
    ): Promise<SiloedTag> {
      const extendedSecret = await MessagingSecret.computeFromRecipientTsk(
        await keyStore.getMasterTaggingSecretKey(taggedRecipient),
        contractAddress,
        taggedRecipient,
        deliveryMode,
      );
      return SiloedTag.compute({ extendedSecret, index: 0 });
    }
  });

  describe('address-derived discovery', () => {
    let recipientCompleteAddress: CompleteAddress;
    let recipient: AztecAddress;
    let sender: AztecAddress;
    let senderIndex0Tag: SiloedTag;
    let senderLog: LogResult;

    beforeEach(async () => {
      contractAddress = await AztecAddress.random();

      const l2TipsProvider = mock<L2TipsProvider>();
      const scopes: AztecAddress[] = [];
      const testContext = await createTestLogService(l2TipsProvider, scopes);
      ({ aztecNode, keyStore, messagingSecretSourcesStore, addressStore, logService } = testContext);
      l2TipsProvider.getL2Tips.mockResolvedValue(makeL2Tips(testContext.anchorBlockHeader.globalVariables.blockNumber));

      // A real recipient account, so the ECDH tag derivation has the keys and address preimage it needs.
      recipientCompleteAddress = await keyStore.addAccount(await deriveKeys(new Fr(1)), Fr.random());
      recipient = recipientCompleteAddress.address;
      await addressStore.addCompleteAddress(recipientCompleteAddress);
      scopes.push(recipient);

      sender = await AztecAddress.random();

      // Recompute, from the same ECDH inputs the service uses, the tag the recipient would scan for the sender's
      // first message. The node returns the sender's log only for this exact tag, so discovery proves the tag was
      // scanned, which only happens when the sender is registered.
      senderIndex0Tag = await addressDerivedTag(sender);

      // Past the anchor block, so the log is unfinalized and the scan completes in a single round.
      senderLog = randomPrivateLogResult({ blockNumber: INITIAL_L2_BLOCK_NUM + 1, includeEffects: true });
      aztecNode.getPrivateLogsByTags.mockImplementation(({ tags }) =>
        Promise.resolve(
          // A tag query is either a bare tag (first page) or a `{ tag, afterLog }` cursor (paginated follow-ups).
          tags.map(query => {
            const siloedTag = query instanceof SiloedTag ? query : query.tag;
            return siloedTag.equals(senderIndex0Tag) ? [senderLog] : [];
          }),
        ),
      );
    });

    it('does not discover messages from an unregistered sender', async () => {
      const discovered = await logService.fetchTaggedLogs(
        contractAddress,
        recipient,
        STREAM_KINDS,
        LEGACY_STREAM_KINDS,
        [],
      );
      expect(discovered).toEqual([]);
    });

    it('discovers the sender messages once the sender is registered', async () => {
      await messagingSecretSourcesStore.addSender(sender);

      const discovered = await logService.fetchTaggedLogs(
        contractAddress,
        recipient,
        STREAM_KINDS,
        LEGACY_STREAM_KINDS,
        [],
      );

      expect(discovered).toHaveLength(1);
      expect(discovered[0].txHash).toEqual(senderLog.txHash);
    });

    it('discovers messages an account sends to itself without registering a sender', async () => {
      const selfLog = randomPrivateLogResult({ blockNumber: INITIAL_L2_BLOCK_NUM + 1, includeEffects: true });
      servePrivateLogsByTag(aztecNode, new Map([[(await addressDerivedTag(recipient)).toString(), selfLog]]));

      const discovered = await logService.fetchTaggedLogs(
        contractAddress,
        recipient,
        STREAM_KINDS,
        LEGACY_STREAM_KINDS,
        [],
      );

      expect(discovered.map(l => l.txHash)).toEqual([selfLog.txHash]);
    });

    it('does not discover address-derived messages when that kind is not selected', async () => {
      await messagingSecretSourcesStore.addSender(sender);

      const discovered = await logService.fetchTaggedLogs(
        contractAddress,
        recipient,
        STREAM_KINDS.filter(kind => kind !== MessagingSecretKind.ADDRESS_DERIVED),
        LEGACY_STREAM_KINDS.filter(kind => kind !== MessagingSecretKind.ADDRESS_DERIVED),
        [],
      );

      expect(discovered).toEqual([]);
    });

    it('discovers only address-derived messages when that is the only kind selected', async () => {
      await messagingSecretSourcesStore.addSender(sender);

      const discovered = await logService.fetchTaggedLogs(
        contractAddress,
        recipient,
        [MessagingSecretKind.ADDRESS_DERIVED],
        [],
        [],
      );

      expect(discovered.map(l => l.txHash)).toEqual([senderLog.txHash]);
    });

    it('keeps the current and the legacy streams of the address-derived secrets apart', async () => {
      const preMessagingSecret = (await computeAddressDerivedPreMessagingSecret({
        localAddress: recipientCompleteAddress,
        localIvsk: await keyStore.getMasterIncomingViewingSecretKey(recipient),
        externalAddress: recipient,
        app: contractAddress,
        recipient,
      }))!;
      const legacyTag = await SiloedTag.compute({
        extendedSecret: new MessagingSecret(preMessagingSecret, contractAddress, OnchainDeliveryMode.UNCONSTRAINED),
        index: 0,
      });
      const currentLog = randomPrivateLogResult({ blockNumber: INITIAL_L2_BLOCK_NUM + 1, includeEffects: true });
      const legacyLog = randomPrivateLogResult({ blockNumber: INITIAL_L2_BLOCK_NUM + 1, includeEffects: true });
      servePrivateLogsByTag(
        aztecNode,
        new Map([
          [(await addressDerivedTag(recipient)).toString(), currentLog],
          [legacyTag.toString(), legacyLog],
        ]),
      );

      const current = await logService.fetchTaggedLogs(
        contractAddress,
        recipient,
        [MessagingSecretKind.ADDRESS_DERIVED],
        [],
        [],
      );
      const legacy = await logService.fetchTaggedLogs(
        contractAddress,
        recipient,
        [],
        [MessagingSecretKind.ADDRESS_DERIVED],
        [],
      );

      expect(current.map(l => l.txHash)).toEqual([currentLog.txHash]);
      expect(legacy.map(l => l.txHash)).toEqual([legacyLog.txHash]);
    });

    async function addressDerivedTag(externalAddress: AztecAddress): Promise<SiloedTag> {
      const appSecret = await MessagingSecret.computeAddressDerived({
        localAddress: recipientCompleteAddress,
        localIvsk: await keyStore.getMasterIncomingViewingSecretKey(recipient),
        externalAddress,
        app: contractAddress,
        recipient,
      });
      return SiloedTag.compute({ extendedSecret: appSecret!, index: 0 });
    }
  });
});

// Tag queries are bounded at the anchor block, so the anchor has to sit above every `toBlock` these tests pass or
// their forwarding assertions would see a clamped value.
const ANCHOR_BLOCK_ABOVE_TEST_RANGES = BlockNumber(1000);

async function createTestLogService(
  l2TipsProvider: MockProxy<L2TipsProvider> = mock<L2TipsProvider>(),
  scopes: AztecAddress[] = [],
) {
  const keyStore = new KeyStore(await openTmpStore('test'));
  const recipientTaggingStore = new RecipientTaggingStore(await openTmpStore('test'));
  recipientTaggingStore.beginChangeSet('test');
  const messagingSecretSourcesStore = new MessagingSecretSourcesStore(await openTmpStore('test'));
  const addressStore = new AddressStore(await openTmpStore('test'));
  const aztecNode = mock<AztecNode>();
  // Anchor block header is required for bulkRetrieveLogs.
  const anchorBlockHeader = makeBlockHeader(randomInt(1000), { blockNumber: ANCHOR_BLOCK_ABOVE_TEST_RANGES });

  const logService = new LogService(
    aztecNode,
    anchorBlockHeader,
    l2TipsProvider,
    new KeyService(keyStore, addressStore, scopes),
    recipientTaggingStore,
    new SiloedTagCache(),
    messagingSecretSourcesStore,
    scopes,
    'test',
  );

  return {
    aztecNode,
    keyStore,
    recipientTaggingStore,
    messagingSecretSourcesStore,
    addressStore,
    anchorBlockHeader,
    logService,
  };
}

/** Serves one private log per matching siloed tag and an empty page for every other tag. */
function servePrivateLogsByTag(aztecNode: MockProxy<AztecNode>, logsByTag: Map<string, LogResult>) {
  aztecNode.getPrivateLogsByTags.mockImplementation(({ tags }) =>
    Promise.resolve(
      tags.map(tagQuery => {
        const tag = tagQuery instanceof SiloedTag ? tagQuery : tagQuery.tag;
        const log = logsByTag.get(tag.toString());
        return log ? [log] : [];
      }),
    ),
  );
}

function makeLogRetrievalRequest(
  contractAddress: AztecAddress,
  tag: Tag,
  source: LogSource = LogSource.PUBLIC_AND_PRIVATE,
  fromBlock: Option<BlockNumber> = Option.none(),
  toBlock: Option<BlockNumber> = Option.none(),
): LogRetrievalRequest {
  return { contractAddress, tag, source, fromBlock, toBlock };
}
