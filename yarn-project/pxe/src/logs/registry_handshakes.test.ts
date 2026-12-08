import { sha256ToField } from '@aztec-labs/foundation/crypto/sha256';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { GrumpkinScalar } from '@aztec-labs/foundation/curves/grumpkin';
import { KeyStore } from '@aztec-labs/key-store';
import { openTmpStore } from '@aztec-labs/kv-store/lmdb-v2';
import { STANDARD_HANDSHAKE_REGISTRY_ADDRESS } from '@aztec-labs/standard-contracts/handshake-registry/constants';
import { computeAddressSecret, deriveKeys, derivePublicKeyFromSecretKey } from '@aztec-labs/stdlib/keys';
import { deriveEcdhSharedSecretPoint, protectFromForgery } from '@aztec-labs/stdlib/logs';
import { Buffer } from 'buffer';

import { FactStore } from '../storage/fact_store/fact_store.js';
import { FactCollectionKey } from '../storage/fact_store/fact_store_keys.js';
import { getDiscoveredHandshakes, getHandshakeSecretPoints, hasUndiscoveredHandshakes } from './registry_handshakes.js';

const CHANGE_SET_ID = 'test';

describe('registry handshakes', () => {
  it('derives the shared secret the sender stored for each handshake the registry discovered', async () => {
    const keyStore = new KeyStore(await openTmpStore('test'));
    const factStore = new FactStore(await openTmpStore('test'));
    factStore.beginChangeSet(CHANGE_SET_ID);
    const recipientAddress = await keyStore.addAccount(await deriveKeys(Fr.random()), Fr.random());
    const recipient = recipientAddress.address;
    const recipientPoint = await recipient.toAddressPoint();

    // The sender side of a handshake: the protected secret the registry stores for the sender.
    const ephSk = GrumpkinScalar.random();
    const ephPk = await derivePublicKeyFromSecretKey(ephSk);
    const senderSecret = await protectFromForgery(
      await deriveEcdhSharedSecretPoint(ephSk, recipientPoint),
      ephPk,
      recipientPoint,
    );

    // The registry records the handshake it discovers for the recipient as a fact holding its ephemeral key.
    await factStore.recordFact(
      new FactCollectionKey(
        STANDARD_HANDSHAKE_REGISTRY_ADDRESS,
        { type: 'account', account: recipient },
        sha256ToField([Buffer.from('HANDSHAKE_REGISTRY::DISCOVERED_HANDSHAKES')]),
        Fr.ZERO,
      ),
      sha256ToField([Buffer.from('HANDSHAKE_REGISTRY::HANDSHAKE_DISCOVERED')]),
      [ephPk.x, ephPk.y],
      { blockNumber: 1, blockHash: Fr.random() },
      CHANGE_SET_ID,
    );

    const addressSecret = await computeAddressSecret(
      await recipientAddress.getPreaddress(),
      await keyStore.getMasterIncomingViewingSecretKey(recipient),
    );
    const handshakes = await getDiscoveredHandshakes(factStore, recipient, CHANGE_SET_ID);
    const points = await getHandshakeSecretPoints(recipient, addressSecret, handshakes);

    expect(points).toEqual([senderSecret]);
  });

  it.each([
    { logBlocks: [], discoveredBlocks: [], undiscovered: false },
    { logBlocks: [20], discoveredBlocks: [20], undiscovered: false },
    { logBlocks: [20, 20], discoveredBlocks: [20], undiscovered: true },
    { logBlocks: [20], discoveredBlocks: [21], undiscovered: true },
  ])(
    'finds an undiscovered handshake from logs in blocks $logBlocks and handshakes discovered in $discoveredBlocks',
    async ({ logBlocks, discoveredBlocks, undiscovered }) => {
      const ephPk = await derivePublicKeyFromSecretKey(GrumpkinScalar.random());
      const handshakes = discoveredBlocks.map(originBlockNumber => ({ ephPk, originBlockNumber }));

      expect(
        hasUndiscoveredHandshakes(
          logBlocks.map(blockNumber => ({ blockNumber })),
          handshakes,
        ),
      ).toBe(undiscovered);
    },
  );
});
