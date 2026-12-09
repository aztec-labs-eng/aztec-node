import { BlockNumber } from '@aztec-labs/foundation/branded-types';
import { sha256ToField } from '@aztec-labs/foundation/crypto/sha256';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { GrumpkinScalar } from '@aztec-labs/foundation/curves/grumpkin';
import { KeyStore } from '@aztec-labs/key-store';
import { openTmpStore } from '@aztec-labs/kv-store/lmdb-v2';
import { STANDARD_HANDSHAKE_REGISTRY_ADDRESS } from '@aztec-labs/standard-contracts/handshake-registry/constants';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { type BlockData, BlockHash, type L2BlockId, type L2TipsProvider } from '@aztec-labs/stdlib/block';
import type { AztecNode } from '@aztec-labs/stdlib/interfaces/server';
import { deriveKeys, derivePublicKeyFromSecretKey } from '@aztec-labs/stdlib/keys';
import {
  type LogResult,
  MessagingSecret,
  OnchainDeliveryMode,
  SiloedTag,
  deriveEcdhSharedSecretPoint,
  protectFromForgery,
} from '@aztec-labs/stdlib/logs';
import { makeBlockHeader, makeL2Tips, randomPrivateLogResult } from '@aztec-labs/stdlib/testing';
import { Buffer } from 'buffer';
import { type MockProxy, mock } from 'jest-mock-extended';

import { createPxeCaches } from '../pxe_caches.js';
import { AddressStore } from '../storage/address_store/address_store.js';
import { FactStore } from '../storage/fact_store/fact_store.js';
import { FactCollectionKey } from '../storage/fact_store/fact_store_keys.js';
import { MessagingSecretSourcesStore } from '../storage/tagging_store/messaging_secret_sources_store.js';
import { RecipientTaggingStore } from '../storage/tagging_store/recipient_tagging_store.js';
import { findAccountsWithNewLogs } from './find_accounts_with_new_logs.js';
import { getHandshakeMessagingSecrets, getNonInteractiveHandshakeLogTag } from './registry_handshakes.js';

const CHANGE_SET_ID = 'test';
const FINALIZED_BLOCK = BlockNumber(30);
const ANCHOR_BLOCK_HEADER = makeBlockHeader(1, { blockNumber: BlockNumber(100) });

describe('findAccountsWithNewLogs', () => {
  let aztecNode: MockProxy<AztecNode>;
  let keyStore: KeyStore;
  let addressStore: AddressStore;
  let recipientTaggingStore: RecipientTaggingStore;
  let factStore: FactStore;
  let deps: Parameters<typeof findAccountsWithNewLogs>[0];
  let contract: AztecAddress;
  let alice: AztecAddress;
  let bob: AztecAddress;
  let since: L2BlockId;
  let logsByTag: Map<string, LogResult>;

  beforeEach(async () => {
    aztecNode = mock<AztecNode>();
    keyStore = new KeyStore(await openTmpStore('test'));
    addressStore = new AddressStore(await openTmpStore('test'));
    recipientTaggingStore = new RecipientTaggingStore(await openTmpStore('test'));
    recipientTaggingStore.beginChangeSet(CHANGE_SET_ID);
    factStore = new FactStore(await openTmpStore('test'));
    factStore.beginChangeSet(CHANGE_SET_ID);
    const l2TipsStore = mock<L2TipsProvider>();
    l2TipsStore.getL2Tips.mockResolvedValue(makeL2Tips(FINALIZED_BLOCK));
    deps = {
      aztecNode,
      l2TipsStore,
      keyStore,
      addressStore,
      recipientTaggingStore,
      messagingSecretSourcesStore: new MessagingSecretSourcesStore(await openTmpStore('test')),
      factStore,
      caches: createPxeCaches(),
      implicitAccountSenders: false,
    };

    contract = await AztecAddress.random();
    alice = await addAccount();
    bob = await addAccount();

    since = { number: BlockNumber(40), hash: BlockHash.random().toString() };
    aztecNode.getBlockData.mockImplementation(block =>
      Promise.resolve(
        block === since.number ? mock<BlockData>({ blockHash: BlockHash.fromString(since.hash) }) : undefined,
      ),
    );

    logsByTag = new Map();
    aztecNode.getPrivateLogsByTags.mockImplementation(({ tags, fromBlock }) =>
      Promise.resolve(
        tags.map(query => {
          const log = logsByTag.get((query instanceof SiloedTag ? query : query.tag).toString());
          return log && (fromBlock === undefined || log.blockNumber >= fromBlock) ? [log] : [];
        }),
      ),
    );
  });

  async function addAccount(): Promise<AztecAddress> {
    const completeAddress = await keyStore.addAccount(await deriveKeys(Fr.random()), Fr.random());
    await addressStore.addCompleteAddress(completeAddress);
    return completeAddress.address;
  }

  function find(sinceBlock: L2BlockId | undefined, deliveryModes?: OnchainDeliveryMode[]) {
    return findAccountsWithNewLogs(deps, {
      contracts: [contract],
      accounts: [alice, bob],
      since: sinceBlock,
      deliveryModes,
      anchorBlockHeader: ANCHOR_BLOCK_HEADER,
      changeSetId: CHANGE_SET_ID,
    });
  }

  async function serveLog(secret: MessagingSecret, blockNumber: number) {
    const tag = await SiloedTag.compute({ extendedSecret: secret, index: 0 });
    logsByTag.set(tag.toString(), randomPrivateLogResult({ blockNumber, includeEffects: true }));
  }

  async function recipientTskSecret(
    recipient: AztecAddress,
    deliveryMode: OnchainDeliveryMode = OnchainDeliveryMode.CONSTRAINED,
  ) {
    return MessagingSecret.computeFromRecipientTsk(
      await keyStore.getMasterTaggingSecretKey(recipient),
      contract,
      recipient,
      deliveryMode,
    );
  }

  it('returns an account with an interactive handshake older than since that the registry has not discovered', async () => {
    const messageSecret = await MessagingSecret.computeFromRecipientTsk(
      await keyStore.getMasterTaggingSecretKey(alice),
      STANDARD_HANDSHAKE_REGISTRY_ADDRESS,
      alice,
      OnchainDeliveryMode.UNCONSTRAINED,
    );
    await serveLog(messageSecret, 35);

    const result = await find(since);

    expect(result.accounts).toEqual([alice]);
    expect(result.complete).toBe(true);
  });

  it('scans only the secrets of the requested delivery modes', async () => {
    await serveLog(await recipientTskSecret(alice, OnchainDeliveryMode.UNCONSTRAINED), 50);
    await serveLog(await recipientTskSecret(bob, OnchainDeliveryMode.CONSTRAINED), 50);

    expect((await find(since, [OnchainDeliveryMode.CONSTRAINED])).accounts).toEqual([bob]);
  });

  it('returns the accounts that received a log after since', async () => {
    await serveLog(await recipientTskSecret(alice), 50);

    const result = await find(since);

    expect(result).toEqual({
      accounts: [alice],
      anchorBlock: { number: BlockNumber(100), hash: (await ANCHOR_BLOCK_HEADER.hash()).toString() },
      complete: true,
    });
  });

  it('does not return an account whose logs are all at or before since', async () => {
    await serveLog(await recipientTskSecret(alice), since.number);

    expect((await find(since)).accounts).toEqual([]);
  });

  /** Records a handshake of `recipient` as the registry does when it discovers it from a log in `blockNumber`. */
  async function recordDiscoveredHandshake(recipient: AztecAddress, blockNumber: number) {
    const recipientPoint = await recipient.toAddressPoint();
    const ephSk = GrumpkinScalar.random();
    const ephPk = await derivePublicKeyFromSecretKey(ephSk);
    await factStore.recordFact(
      new FactCollectionKey(
        STANDARD_HANDSHAKE_REGISTRY_ADDRESS,
        { type: 'account', account: recipient },
        sha256ToField([Buffer.from('HANDSHAKE_REGISTRY::DISCOVERED_HANDSHAKES')]),
        Fr.ZERO,
      ),
      sha256ToField([Buffer.from('HANDSHAKE_REGISTRY::HANDSHAKE_DISCOVERED')]),
      [ephPk.x, ephPk.y],
      { blockNumber, blockHash: Fr.random() },
      CHANGE_SET_ID,
    );
    logsByTag.set(
      (await getNonInteractiveHandshakeLogTag(recipient)).toString(),
      randomPrivateLogResult({ blockNumber }),
    );
    // The sender's side of the handshake: the secret it tags its messages with.
    return protectFromForgery(await deriveEcdhSharedSecretPoint(ephSk, recipientPoint), ephPk, recipientPoint);
  }

  it('finds a log tagged with a handshake that the registry discovered', async () => {
    const handshakeSecret = await recordDiscoveredHandshake(alice, 20);
    const [, constrainedSecret] = await getHandshakeMessagingSecrets([handshakeSecret], contract);
    await serveLog(constrainedSecret, 50);

    expect((await find(since)).accounts).toEqual([alice]);
  });

  it('does not return an account whose handshakes the registry discovered and that has no new log', async () => {
    await recordDiscoveredHandshake(alice, 20);

    expect((await find(since)).accounts).toEqual([]);
  });

  it('returns an account with a handshake that the registry has not discovered, however old', async () => {
    const tag = await getNonInteractiveHandshakeLogTag(bob);
    logsByTag.set(tag.toString(), randomPrivateLogResult({ blockNumber: 20 }));

    const result = await find(since);

    expect(result.accounts).toEqual([bob]);
    expect(result.complete).toBe(true);
  });

  it('does not write tagging indexes', async () => {
    const secret = await recipientTskSecret(alice);
    await serveLog(secret, 20);

    expect((await find(undefined)).accounts).toEqual([alice]);
    expect(await recipientTaggingStore.getHighestFinalizedIndex(secret, CHANGE_SET_ID)).toBeUndefined();
  });

  describe('is incomplete when since', () => {
    it.each<[string, () => L2BlockId | undefined]>([
      ['is missing', () => undefined],
      ['is older than the finalized block', () => ({ number: BlockNumber(FINALIZED_BLOCK - 1), hash: since.hash })],
      ['is not on the chain', () => ({ number: since.number, hash: BlockHash.random().toString() })],
      ['is after the anchor block', () => ({ number: BlockNumber(101), hash: since.hash })],
    ])('%s, and then reports logs from any block', async (_, sinceBlock) => {
      await serveLog(await recipientTskSecret(alice), 20);

      const result = await find(sinceBlock());

      expect(result.complete).toBe(false);
      expect(result.accounts).toEqual([alice]);
    });
  });
});
