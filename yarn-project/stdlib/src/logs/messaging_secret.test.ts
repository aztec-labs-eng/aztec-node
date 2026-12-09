import { DomainSeparator } from '@aztec-labs/constants';
import { Grumpkin } from '@aztec-labs/foundation/crypto/grumpkin';
import { poseidon2Hash, poseidon2HashBytes, poseidon2HashWithSeparator } from '@aztec-labs/foundation/crypto/poseidon';
import { type Fq, Fr } from '@aztec-labs/foundation/curves/bn254';
import { GrumpkinScalar, Point } from '@aztec-labs/foundation/curves/grumpkin';
import { jsonStringify } from '@aztec-labs/foundation/json-rpc';
import { Buffer } from 'buffer';

import { AztecAddress } from '../aztec-address/index.js';
import { CompleteAddress } from '../contract/complete_address.js';
import { computeLogTag, computeSiloedPrivateLogFirstField } from '../hash/hash.js';
import { computeAppTaggingSecretKey, deriveMasterIncomingViewingSecretKey } from '../keys/derivation.js';
import { makeInvalidAztecAddress, randomMessagingSecret } from '../tests/factories.js';
import {
  MessagingSecret,
  MessagingSecretKind,
  MessagingSecretSchema,
  computeAddressDerivedPreMessagingSecret,
  computeArbitrarySecretPreMessagingSecret,
  computeHybridPreMessagingSecret,
  computeMessagingSecret,
  computeRecipientTskPreMessagingSecret,
} from './messaging_secret.js';
import { OnchainDeliveryMode } from './onchain_delivery_mode.js';
import { computeAddressDerivedSharedSecretPoint } from './shared_secret_derivation.js';
import { SiloedTag } from './siloed_tag.js';
import { TaggingIndexRangeSchema } from './tagging_index_range.js';

describe('MessagingSecret', () => {
  describe('TaggingIndexRangeSchema', () => {
    it('preserves the constrained delivery mode when parsing a TaggingIndexRange', async () => {
      const original = await randomMessagingSecret(OnchainDeliveryMode.CONSTRAINED);

      const parsed = TaggingIndexRangeSchema.parse({
        extendedSecret: {
          deliveryMode: OnchainDeliveryMode.CONSTRAINED,
          secret: original.secret.toString(),
          app: original.app.toString(),
        },
        lowestIndex: 0,
        highestIndex: 3,
      });

      expect(parsed.extendedSecret).toBeInstanceOf(MessagingSecret);
      expect(parsed.extendedSecret.deliveryMode).toBe(OnchainDeliveryMode.CONSTRAINED);
    });

    it('rejects a TaggingIndexRange with no delivery mode', async () => {
      const original = await randomMessagingSecret(OnchainDeliveryMode.UNCONSTRAINED);

      expect(() =>
        TaggingIndexRangeSchema.parse({
          extendedSecret: {
            secret: original.secret.toString(),
            app: original.app.toString(),
          },
          lowestIndex: 0,
          highestIndex: 3,
        }),
      ).toThrow();
    });
  });

  describe('MessagingSecretSchema', () => {
    it('round-trips a constrained secret through JSON', async () => {
      const original = await randomMessagingSecret(OnchainDeliveryMode.CONSTRAINED);

      const parsed = MessagingSecretSchema.parse(JSON.parse(jsonStringify(original)));

      expect(parsed).toEqual(original);
    });

    it('round-trips an unconstrained secret through JSON', async () => {
      const original = await randomMessagingSecret(OnchainDeliveryMode.UNCONSTRAINED);

      const parsed = MessagingSecretSchema.parse(JSON.parse(jsonStringify(original)));

      expect(parsed).toEqual(original);
    });
  });

  // Legacy streams use these as their messaging secrets, so a changed value stops PXE from finding messages that were
  // already sent using them.
  describe('pinned legacy stream secrets', () => {
    const app = AztecAddress.fromNumberUnsafe(42);

    it('keeps the address-derived pre messaging secret in both directions', async () => {
      const aliceSecretKey = new Fr(1);
      const alice = await CompleteAddress.fromSecretKeyAndPartialAddress(aliceSecretKey, new Fr(2));
      const bobSecretKey = new Fr(3);
      const bob = await CompleteAddress.fromSecretKeyAndPartialAddress(bobSecretKey, new Fr(4));

      const toBob = await computeAddressDerivedPreMessagingSecret({
        localAddress: alice,
        localIvsk: deriveMasterIncomingViewingSecretKey(aliceSecretKey),
        externalAddress: bob.address,
        app,
        recipient: bob.address,
      });
      const toAlice = await computeAddressDerivedPreMessagingSecret({
        localAddress: bob,
        localIvsk: deriveMasterIncomingViewingSecretKey(bobSecretKey),
        externalAddress: alice.address,
        app,
        recipient: alice.address,
      });

      expect(toBob).toEqual(Fr.fromString('0x1d459a547ae9f4f9722f87f546f68f95c39f8a8d5e39b1c74987861f022d8996'));
      expect(toAlice).toEqual(Fr.fromString('0x13248ff9c26fb866d1e19fb9751a63de581e3da206ad9852fb7adeb8a778f272'));
    });

    it('keeps the arbitrary-secret pre messaging secret in both directions', async () => {
      const alice = AztecAddress.fromNumberUnsafe(43);
      const bob = AztecAddress.fromNumberUnsafe(44);

      expect(await computeArbitrarySecretPreMessagingSecret(Grumpkin.generator, app, alice)).toEqual(
        Fr.fromString('0x13dab2df9c5620bf35513fd9507f3e1fde9e3216f9aaf8f81e63a734100001e2'),
      );
      expect(await computeArbitrarySecretPreMessagingSecret(Grumpkin.generator, app, bob)).toEqual(
        Fr.fromString('0x058478bb8005f81e295a50ff31f199b9823d5c2dbd2ba7d4bdd45a6103baae25'),
      );
    });

    it.each([OnchainDeliveryMode.UNCONSTRAINED, OnchainDeliveryMode.CONSTRAINED])(
      'keeps the wallet registered handshake secret under %s delivery',
      async deliveryMode => {
        const secret = await MessagingSecret.computeFromHandshakeSecret(Grumpkin.generator, app, deliveryMode);

        expect(secret).toEqual(
          new MessagingSecret(
            Fr.fromString('0x1468ba5a8215f9b6144892815d1e629017837b65534223792f1840485f5aff80'),
            app,
            deliveryMode,
          ),
        );
      },
    );
  });

  // Current streams use these as their messaging secrets, so a changed value stops PXE from finding messages that were
  // already sent using them. They are computed from a pre messaging secret and its kind, so they never share tags with
  // the legacy streams above.
  describe('pinned current stream secrets', () => {
    const app = AztecAddress.fromNumberUnsafe(42);

    it('keeps the address-derived secret in both directions', async () => {
      const aliceSecretKey = new Fr(1);
      const alice = await CompleteAddress.fromSecretKeyAndPartialAddress(aliceSecretKey, new Fr(2));
      const bobSecretKey = new Fr(3);
      const bob = await CompleteAddress.fromSecretKeyAndPartialAddress(bobSecretKey, new Fr(4));

      const toBob = await MessagingSecret.computeAddressDerived({
        localAddress: alice,
        localIvsk: deriveMasterIncomingViewingSecretKey(aliceSecretKey),
        externalAddress: bob.address,
        app,
        recipient: bob.address,
      });
      const toAlice = await MessagingSecret.computeAddressDerived({
        localAddress: bob,
        localIvsk: deriveMasterIncomingViewingSecretKey(bobSecretKey),
        externalAddress: alice.address,
        app,
        recipient: alice.address,
      });

      expect(toBob).toEqual(
        new MessagingSecret(
          Fr.fromString('0x0454cb1e98bb4861a0543869550a7ebe19d41f0269439543a68bd6c4098011b2'),
          app,
          OnchainDeliveryMode.UNCONSTRAINED,
        ),
      );
      expect(toAlice).toEqual(
        new MessagingSecret(
          Fr.fromString('0x071b31d07bf2fa7a0b954a9ec05ffd5fed13a0429783752af6e4d6e811bb6746'),
          app,
          OnchainDeliveryMode.UNCONSTRAINED,
        ),
      );
    });

    it('keeps the recipient tsk secret for each recipient of a shared key', async () => {
      const tsk = new GrumpkinScalar(5n);
      const alice = AztecAddress.fromNumberUnsafe(43);
      const bob = AztecAddress.fromNumberUnsafe(44);

      expect(await MessagingSecret.computeFromRecipientTsk(tsk, app, alice, OnchainDeliveryMode.CONSTRAINED)).toEqual(
        new MessagingSecret(
          Fr.fromString('0x056cf8931a6d18362fc314056e75e416a2c5a25df6439303726afa9fa334c2e3'),
          app,
          OnchainDeliveryMode.CONSTRAINED,
        ),
      );
      expect(await MessagingSecret.computeFromRecipientTsk(tsk, app, bob, OnchainDeliveryMode.CONSTRAINED)).toEqual(
        new MessagingSecret(
          Fr.fromString('0x076a6e4ca0b66e5660ab887131e4bef865b0f6123d6aff76570bcdfe936f5719'),
          app,
          OnchainDeliveryMode.CONSTRAINED,
        ),
      );
    });

    it('keeps the arbitrary secret in both directions', async () => {
      const alice = AztecAddress.fromNumberUnsafe(43);
      const bob = AztecAddress.fromNumberUnsafe(44);

      expect(await MessagingSecret.computeFromArbitrarySecret(Grumpkin.generator, app, alice)).toEqual(
        new MessagingSecret(
          Fr.fromString('0x1e751b136169ee101583d527673661dc3a6cd9e6b71ab60a9aeb7ab3dbb1b777'),
          app,
          OnchainDeliveryMode.UNCONSTRAINED,
        ),
      );
      expect(await MessagingSecret.computeFromArbitrarySecret(Grumpkin.generator, app, bob)).toEqual(
        new MessagingSecret(
          Fr.fromString('0x2e542cbe76e60a0676f74a6e21a763ef883c3bda03000ffc2dd645bf45180922'),
          app,
          OnchainDeliveryMode.UNCONSTRAINED,
        ),
      );
    });
  });

  describe('computeFromArbitrarySecret', () => {
    it('is a deterministic function of the point, app and recipient', async () => {
      const point = await Point.random();
      const app = await AztecAddress.random();
      const recipient = await AztecAddress.random();

      const a = await MessagingSecret.computeFromArbitrarySecret(point, app, recipient);
      const b = await MessagingSecret.computeFromArbitrarySecret(point, app, recipient);
      expect(b.secret).toEqual(a.secret);

      const otherApp = await MessagingSecret.computeFromArbitrarySecret(point, await AztecAddress.random(), recipient);
      expect(otherApp.secret).not.toEqual(a.secret);

      const otherRecipient = await MessagingSecret.computeFromArbitrarySecret(point, app, await AztecAddress.random());
      expect(otherRecipient.secret).not.toEqual(a.secret);
    });
  });

  describe('computeRecipientTskPreMessagingSecret', () => {
    it('separates the pre messaging secret with the separator derived from its name', async () => {
      const tsk = GrumpkinScalar.random();
      const app = await AztecAddress.random();
      const recipient = await AztecAddress.random();

      const tskApp = await computeAppTaggingSecretKey(tsk, app);
      expect(await computeRecipientTskPreMessagingSecret(tsk, app, recipient)).toEqual(
        await poseidon2HashWithSeparator(
          [tskApp, recipient],
          await domainSeparatorOf('recipient_tsk_pre_messaging_secret'),
        ),
      );
    });
  });

  describe('computeFromRecipientTsk', () => {
    it('derives a different secret for each account sharing a tagging key', async () => {
      const tsk = GrumpkinScalar.random();
      const app = await AztecAddress.random();

      const a = await MessagingSecret.computeFromRecipientTsk(
        tsk,
        app,
        await AztecAddress.random(),
        OnchainDeliveryMode.UNCONSTRAINED,
      );
      const b = await MessagingSecret.computeFromRecipientTsk(
        tsk,
        app,
        await AztecAddress.random(),
        OnchainDeliveryMode.UNCONSTRAINED,
      );

      expect(b.secret).not.toEqual(a.secret);
    });

    // Aztec.nr derives the same secret for both delivery modes, so the mode must only label the tag stream.
    it('derives the same secret for each delivery mode', async () => {
      const tsk = GrumpkinScalar.random();
      const app = await AztecAddress.random();
      const recipient = await AztecAddress.random();

      const unconstrained = await MessagingSecret.computeFromRecipientTsk(
        tsk,
        app,
        recipient,
        OnchainDeliveryMode.UNCONSTRAINED,
      );
      const constrained = await MessagingSecret.computeFromRecipientTsk(
        tsk,
        app,
        recipient,
        OnchainDeliveryMode.CONSTRAINED,
      );

      expect(constrained).toEqual(new MessagingSecret(unconstrained.secret, app, OnchainDeliveryMode.CONSTRAINED));
    });
  });

  describe('computeAddressDerived', () => {
    let app: AztecAddress;
    let sender: CompleteAddress;
    let senderIvsk: Fq;
    let recipient: CompleteAddress;
    let recipientIvsk: Fq;

    beforeEach(async () => {
      app = await AztecAddress.random();

      const senderSecretKey = Fr.random();
      sender = await CompleteAddress.fromSecretKeyAndPartialAddress(senderSecretKey, Fr.random());
      senderIvsk = deriveMasterIncomingViewingSecretKey(senderSecretKey);

      const recipientSecretKey = Fr.random();
      recipient = await CompleteAddress.fromSecretKeyAndPartialAddress(recipientSecretKey, Fr.random());
      recipientIvsk = deriveMasterIncomingViewingSecretKey(recipientSecretKey);
    });

    it('derives the same secret on the sending and the receiving side', async () => {
      const onSendingSide = await MessagingSecret.computeAddressDerived({
        localAddress: sender,
        localIvsk: senderIvsk,
        externalAddress: recipient.address,
        app,
        recipient: recipient.address,
      });
      const onReceivingSide = await MessagingSecret.computeAddressDerived({
        localAddress: recipient,
        localIvsk: recipientIvsk,
        externalAddress: sender.address,
        app,
        recipient: recipient.address,
      });

      expect(onSendingSide).toBeDefined();
      expect(onReceivingSide).toEqual(onSendingSide);
    });

    it('derives a different secret for each direction', async () => {
      const toRecipient = await MessagingSecret.computeAddressDerived({
        localAddress: sender,
        localIvsk: senderIvsk,
        externalAddress: recipient.address,
        app,
        recipient: recipient.address,
      });
      const toSender = await MessagingSecret.computeAddressDerived({
        localAddress: sender,
        localIvsk: senderIvsk,
        externalAddress: recipient.address,
        app,
        recipient: sender.address,
      });

      expect(toRecipient!.secret).not.toEqual(toSender!.secret);
    });

    // Both sides of the Diffie-Hellman exchange compute the same shared point, so a registered arbitrary secret can
    // equal the point an address-derived secret comes from. Their kinds still keep the two streams apart.
    it('keeps a directly registered shared point apart from the ECDH-derived sender secret', async () => {
      const pointFromRecipient = await computeAddressDerivedSharedSecretPoint(recipient, recipientIvsk, sender.address);

      const secretViaEcdh = await MessagingSecret.computeAddressDerived({
        localAddress: sender,
        localIvsk: senderIvsk,
        externalAddress: recipient.address,
        app,
        recipient: recipient.address,
      });
      const secretViaRegistration = await MessagingSecret.computeFromArbitrarySecret(
        pointFromRecipient!,
        app,
        recipient.address,
      );

      expect(secretViaRegistration.secret).not.toEqual(secretViaEcdh!.secret);
    });

    it('returns undefined for an invalid external address', async () => {
      const invalidAddress = makeInvalidAztecAddress();

      const secret = await MessagingSecret.computeAddressDerived({
        localAddress: sender,
        localIvsk: senderIvsk,
        externalAddress: invalidAddress,
        app,
        recipient: invalidAddress,
      });

      expect(secret).toBeUndefined();
    });
  });

  describe('fromString', () => {
    it('round-trips an unconstrained secret', async () => {
      const original = await randomMessagingSecret(OnchainDeliveryMode.UNCONSTRAINED);
      const parsed = MessagingSecret.fromString(original.toString());

      expect(parsed).toBeInstanceOf(MessagingSecret);
      expect(parsed.deliveryMode).toBe(OnchainDeliveryMode.UNCONSTRAINED);
      expect(parsed.toString()).toBe(original.toString());
    });

    it('round-trips a constrained secret', async () => {
      const original = await randomMessagingSecret(OnchainDeliveryMode.CONSTRAINED);
      const parsed = MessagingSecret.fromString(original.toString());

      expect(parsed).toBeInstanceOf(MessagingSecret);
      expect(parsed.deliveryMode).toBe(OnchainDeliveryMode.CONSTRAINED);
      expect(parsed.toString()).toBe(original.toString());
    });

    it('rejects a string that is not three-part', async () => {
      const original = await randomMessagingSecret(OnchainDeliveryMode.UNCONSTRAINED);

      expect(() => MessagingSecret.fromString(`${original.secret.toString()}:${original.app.toString()}`)).toThrow(
        /Invalid MessagingSecret string/,
      );
    });

    it('rejects unknown delivery mode prefixes', async () => {
      const original = await randomMessagingSecret(OnchainDeliveryMode.UNCONSTRAINED);

      expect(() =>
        MessagingSecret.fromString(`invalid:${original.secret.toString()}:${original.app.toString()}`),
      ).toThrow(/Invalid MessagingSecret delivery mode/);
    });
  });

  describe('SiloedTag.compute', () => {
    it('matches the manual constrained-tag formula for a constrained secret', async () => {
      const secret = await randomMessagingSecret(OnchainDeliveryMode.CONSTRAINED);
      const index = 7;

      const computed = await SiloedTag.compute({ extendedSecret: secret, index });

      const expectedInner = await poseidon2Hash([secret.secret, new Fr(index)]);
      const expectedLogTag = await computeLogTag(expectedInner, DomainSeparator.CONSTRAINED_MSG_LOG_TAG);
      const expectedSiloed = await computeSiloedPrivateLogFirstField(secret.app, expectedLogTag);

      expect(computed.value.toString()).toEqual(expectedSiloed.toString());
    });

    it('matches the unconstrained-tag formula for an unconstrained secret', async () => {
      const secret = await randomMessagingSecret(OnchainDeliveryMode.UNCONSTRAINED);
      const index = 7;

      const computed = await SiloedTag.compute({ extendedSecret: secret, index });

      const expectedInner = await poseidon2Hash([secret.secret, new Fr(index)]);
      const expectedLogTag = await computeLogTag(expectedInner, DomainSeparator.UNCONSTRAINED_MSG_LOG_TAG);
      const expectedSiloed = await computeSiloedPrivateLogFirstField(secret.app, expectedLogTag);

      expect(computed.value.toString()).toEqual(expectedSiloed.toString());
    });

    it('produces different tags for the two flavors even when the underlying Fr matches', async () => {
      const constrained = await randomMessagingSecret(OnchainDeliveryMode.CONSTRAINED);
      const unconstrained = new MessagingSecret(constrained.secret, constrained.app, OnchainDeliveryMode.UNCONSTRAINED);

      const unconstrainedTag = await SiloedTag.compute({ extendedSecret: unconstrained, index: 0 });
      const constrainedTag = await SiloedTag.compute({ extendedSecret: constrained, index: 0 });

      expect(unconstrainedTag.value.toString()).not.toEqual(constrainedTag.value.toString());
    });
  });
});

// Contracts compute these in aztec-nr when they send, and PXE computes them here to find the messages, so aztec-nr's
// tests pin the same values for the same inputs.
describe('pinned aztec-nr derivations', () => {
  it('computeMessagingSecret', async () => {
    expect(await computeMessagingSecret(MessagingSecretKind.RECIPIENT_TSK, new Fr(7))).toEqual(
      Fr.fromString('0x193d120d8af0a7167e356307f160bb3345984268548ee8259c3bf803fe9892fb'),
    );
  });

  it('computeHybridPreMessagingSecret', async () => {
    expect(await computeHybridPreMessagingSecret(new Fr(7), AztecAddress.fromNumberUnsafe(42))).toEqual(
      Fr.fromString('0x0bcbcdd9adc94927209cbb886f68a35ddf8f876f5b35d26931ec44cbd01e661f'),
    );
  });
});

describe('computeMessagingSecret', () => {
  it('separates messaging secrets with the separator derived from its name', async () => {
    expect(await computeMessagingSecret(MessagingSecretKind.HYBRID, new Fr(7))).toEqual(
      await poseidon2HashWithSeparator(
        [new Fr(MessagingSecretKind.HYBRID), new Fr(7)],
        await domainSeparatorOf('messaging_secret'),
      ),
    );
  });
});

describe('computeHybridPreMessagingSecret', () => {
  const hybridSharedSecret = new Fr(7);
  const app = AztecAddress.fromNumberUnsafe(42);

  it('separates the pre messaging secret with the separator derived from its name', async () => {
    expect(await computeHybridPreMessagingSecret(hybridSharedSecret, app)).toEqual(
      await poseidon2HashWithSeparator(
        [hybridSharedSecret, app],
        await domainSeparatorOf('hybrid_pre_messaging_secret'),
      ),
    );
  });
});

/** A domain separator is the low 32 bits of the hash of its prefixed name. */
async function domainSeparatorOf(name: string): Promise<number> {
  const nameHash = await poseidon2HashBytes(Buffer.from(`az_dom_sep__${name}`));
  return Number(nameHash.toBigInt() & 0xffffffffn);
}
