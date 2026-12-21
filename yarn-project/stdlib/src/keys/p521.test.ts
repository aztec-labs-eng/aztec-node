import { randomBytes } from '@aztec-labs/foundation/crypto/random';
import { GrumpkinScalar } from '@aztec-labs/foundation/curves/grumpkin';
import { Buffer } from 'buffer';

import { derivePostQuantumKeyPair } from './derivation.js';
import { P521_ECDH_SEED_SIZE_IN_BYTES, deriveP521SharedSecret, p521Ecdh } from './p521.js';
import { P521PublicKey } from './p521_public_key.js';

describe('P-521 ECDH', () => {
  const randomKeyPair = () => {
    const { publicKey, p521SecretKey } = derivePostQuantumKeyPair(GrumpkinScalar.random());
    return { publicKey: publicKey.p521PublicKey, secretKey: p521SecretKey };
  };
  const randomSeed = () => randomBytes(P521_ECDH_SEED_SIZE_IN_BYTES);

  it('lets the owner of the public key derive the shared secret of an exchange', () => {
    const { publicKey, secretKey } = randomKeyPair();

    const { sharedSecret, ephPk } = p521Ecdh(publicKey, randomSeed())!;

    expect(deriveP521SharedSecret(secretKey, ephPk)).toEqual(sharedSecret);
  });

  it('exchanges the same shared secret and ephemeral public key from the same seed', () => {
    const { publicKey } = randomKeyPair();
    const seed = randomSeed();

    const exchange = p521Ecdh(publicKey, seed)!;
    const sameExchange = p521Ecdh(publicKey, seed)!;

    expect(sameExchange.sharedSecret).toEqual(exchange.sharedSecret);
    expect(sameExchange.ephPk.toBuffer()).toEqual(exchange.ephPk.toBuffer());
  });

  it('exchanges a different shared secret and ephemeral public key from another seed', () => {
    const { publicKey } = randomKeyPair();

    const exchange = p521Ecdh(publicKey, randomSeed())!;
    const otherExchange = p521Ecdh(publicKey, randomSeed())!;

    expect(otherExchange.sharedSecret).not.toEqual(exchange.sharedSecret);
    expect(otherExchange.ephPk.toBuffer()).not.toEqual(exchange.ephPk.toBuffer());
  });

  it('derives an unrelated shared secret with the secret key of another pair', () => {
    const { sharedSecret, ephPk } = p521Ecdh(randomKeyPair().publicKey, randomSeed())!;

    expect(deriveP521SharedSecret(randomKeyPair().secretKey, ephPk)).not.toEqual(sharedSecret);
  });

  it('does not exchange with a key that is not on the curve', () => {
    // A compressed point's first byte is its parity, 0x02 or 0x03.
    const publicKey = P521PublicKey.fromBuffer(Buffer.alloc(P521PublicKey.SIZE_IN_BYTES, 0xff));

    expect(p521Ecdh(publicKey, randomSeed())).toBeUndefined();
  });

  it('derives no shared secret from an ephemeral public key that is not on the curve', () => {
    const ephPk = P521PublicKey.fromBuffer(Buffer.alloc(P521PublicKey.SIZE_IN_BYTES, 0xff));

    expect(deriveP521SharedSecret(randomKeyPair().secretKey, ephPk)).toBeUndefined();
  });

  it.each([P521_ECDH_SEED_SIZE_IN_BYTES - 1, P521_ECDH_SEED_SIZE_IN_BYTES + 1, 0])('rejects a %i-byte seed', length => {
    const { publicKey } = randomKeyPair();

    expect(() => p521Ecdh(publicKey, randomBytes(length))).toThrow(`got ${length} bytes`);
  });
});
