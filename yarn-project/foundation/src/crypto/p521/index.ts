import { getMinHashLength, mapHashToField } from '@noble/curves/abstract/modular';
import { p521 } from '@noble/curves/p521';
import { shake256 } from '@noble/hashes/sha3';
import { Buffer } from 'buffer';

/** Byte length of a P-521 public key in SEC1 compressed form. */
export const P521_PUBLIC_KEY_SIZE_IN_BYTES = 67;

/** Byte length of a P-521 shared secret, which is the x-coordinate of the shared point. */
export const P521_SHARED_SECRET_SIZE_IN_BYTES = 66;

/**
 * Minimum byte length of the seeds {@link deriveP521SecretKey} takes: 256 bits, the security level NIST assigns P-521
 * (breaking the curve takes about 2^260 operations), so that guessing a seed is no easier than breaking the curve.
 */
export const P521_MIN_SEED_SIZE_IN_BYTES = 32;

/**
 * Derives a P-521 secret key from `seed`, which must be secret and random.
 *
 * The same seed always yields the same key.
 *
 * @throws If `seed` is shorter than {@link P521_MIN_SEED_SIZE_IN_BYTES}.
 */
export function deriveP521SecretKey(seed: Buffer): Buffer {
  if (seed.length < P521_MIN_SEED_SIZE_IN_BYTES) {
    throw new Error(
      `A P-521 secret key seed is at least ${P521_MIN_SEED_SIZE_IN_BYTES} bytes long, got ${seed.length}`,
    );
  }
  // A secret key reduced from just as many bytes as the group order is biased, so the seed is first expanded to enough
  // bytes that the reduction's bias is negligible.
  const expanded = shake256(seed, { dkLen: getMinHashLength(p521.CURVE.n) });
  return Buffer.from(mapHashToField(expanded, p521.CURVE.n));
}

/** Computes the public key of a P-521 secret key, in SEC1 compressed form. */
export function computeP521PublicKey(secretKey: Buffer): Buffer {
  return Buffer.from(p521.getPublicKey(secretKey, true));
}

/**
 * Computes the P-521 shared secret of a secret key and a public key, the x-coordinate of their shared point.
 *
 * @param publicKey - The public key, in SEC1 compressed form.
 * @returns The shared secret, or undefined if `publicKey` is not the encoding of a point on the curve.
 */
export function computeP521SharedSecret(secretKey: Buffer, publicKey: Buffer): Buffer | undefined {
  if (!p521.utils.isValidPrivateKey(secretKey)) {
    throw new Error(`computeP521SharedSecret got an invalid P-521 secret key of ${secretKey.length} bytes`);
  }
  let sharedPoint: Uint8Array;
  try {
    sharedPoint = p521.getSharedSecret(secretKey, publicKey, true);
  } catch {
    // The library only reports an invalid public key by throwing.
    return undefined;
  }
  // The compressed point is its parity byte followed by its x-coordinate.
  return Buffer.from(sharedPoint.subarray(1));
}
