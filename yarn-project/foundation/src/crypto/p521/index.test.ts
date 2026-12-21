import { Buffer } from 'buffer';

import {
  P521_MIN_SEED_SIZE_IN_BYTES,
  P521_PUBLIC_KEY_SIZE_IN_BYTES,
  P521_SHARED_SECRET_SIZE_IN_BYTES,
  computeP521PublicKey,
  computeP521SharedSecret,
  deriveP521SecretKey,
} from './index.js';

describe('p521', () => {
  const seed = (byte: number) => Buffer.alloc(P521_MIN_SEED_SIZE_IN_BYTES, byte);

  it('derives the same secret key from the same seed', () => {
    expect(deriveP521SecretKey(seed(1))).toEqual(deriveP521SecretKey(seed(1)));
  });

  it('derives different secret keys from different seeds', () => {
    expect(deriveP521SecretKey(seed(1))).not.toEqual(deriveP521SecretKey(seed(2)));
  });

  it('derives a secret key from a seed longer than the minimum', () => {
    const longSeed = Buffer.alloc(P521_MIN_SEED_SIZE_IN_BYTES + 1, 1);
    expect(computeP521PublicKey(deriveP521SecretKey(longSeed))).toHaveLength(P521_PUBLIC_KEY_SIZE_IN_BYTES);
  });

  it('refuses a seed shorter than the minimum', () => {
    expect(() => deriveP521SecretKey(Buffer.alloc(P521_MIN_SEED_SIZE_IN_BYTES - 1))).toThrow(
      'A P-521 secret key seed is at least',
    );
  });

  it('computes compressed public keys', () => {
    const publicKey = computeP521PublicKey(deriveP521SecretKey(seed(1)));

    expect(publicKey).toHaveLength(P521_PUBLIC_KEY_SIZE_IN_BYTES);
    expect([0x02, 0x03]).toContain(publicKey[0]);
  });

  it('computes the same shared secret on both sides of an exchange', () => {
    const secretKey = deriveP521SecretKey(seed(1));
    const otherSecretKey = deriveP521SecretKey(seed(2));

    const sharedSecret = computeP521SharedSecret(secretKey, computeP521PublicKey(otherSecretKey));

    expect(sharedSecret).toHaveLength(P521_SHARED_SECRET_SIZE_IN_BYTES);
    expect(sharedSecret).toEqual(computeP521SharedSecret(otherSecretKey, computeP521PublicKey(secretKey)));
  });

  it('computes different shared secrets with different public keys', () => {
    const secretKey = deriveP521SecretKey(seed(1));

    expect(computeP521SharedSecret(secretKey, computeP521PublicKey(deriveP521SecretKey(seed(2))))).not.toEqual(
      computeP521SharedSecret(secretKey, computeP521PublicKey(deriveP521SecretKey(seed(3)))),
    );
  });

  it('refuses a secret key that is not below the group order', () => {
    // A secret key of all 0xff bytes is above the group order, which is below 2^521.
    const secretKey = Buffer.alloc(deriveP521SecretKey(seed(1)).length, 0xff);
    const publicKey = computeP521PublicKey(deriveP521SecretKey(seed(2)));

    expect(() => computeP521SharedSecret(secretKey, publicKey)).toThrow(
      'computeP521SharedSecret got an invalid P-521 secret key',
    );
  });

  it('computes no shared secret with a public key whose first byte is not a parity', () => {
    const publicKey = computeP521PublicKey(deriveP521SecretKey(seed(2)));
    // A compressed point's first byte is its parity, 0x02 or 0x03.
    publicKey[0] = 0x05;

    expect(computeP521SharedSecret(deriveP521SecretKey(seed(1)), publicKey)).toBeUndefined();
  });

  it('computes no shared secret with an x-coordinate that is not that of a point on the curve', () => {
    // y^2 = x^3 - 3x + b has no solution for x = 3 on P-521.
    const publicKey = Buffer.alloc(P521_PUBLIC_KEY_SIZE_IN_BYTES);
    publicKey[0] = 0x02;
    publicKey[P521_PUBLIC_KEY_SIZE_IN_BYTES - 1] = 3;

    expect(computeP521SharedSecret(deriveP521SecretKey(seed(1)), publicKey)).toBeUndefined();
  });
});
