import {
  P521_MIN_SEED_SIZE_IN_BYTES,
  computeP521PublicKey,
  computeP521SharedSecret,
  deriveP521SecretKey,
} from '@aztec-labs/foundation/crypto/p521';
import { Buffer } from 'buffer';

import { P521PublicKey } from './p521_public_key.js';
import { P521SharedSecret } from './p521_shared_secret.js';

/** Byte length of the seed of an exchange, which is all the randomness a P-521 ECDH exchange draws on. */
export const P521_ECDH_SEED_SIZE_IN_BYTES = P521_MIN_SEED_SIZE_IN_BYTES;

/** TypeScript counterpart of aztec-nr's `P521EcdhResult`. */
export type P521EcdhResult = {
  sharedSecret: P521SharedSecret;
  ephPk: P521PublicKey;
};

/**
 * Performs a P-521 ECDH exchange with `publicKey`, from an ephemeral key pair.
 *
 * The exchange is fully determined by `publicKey` and `seed`, from which the ephemeral key pair derives: the same two
 * always yield the same shared secret and ephemeral public key. The shared secret is therefore only secret if `seed`
 * is.
 *
 * Don't use the shared secret on its own: combine it with a KEM shared secret using `computeHybridSharedSecret`, whose
 * result stays secret even if P-521 is broken, for example with a quantum computer.
 *
 * @returns The exchange, or undefined if `publicKey` is not the encoding of a point on the curve.
 * @throws If `seed` is not {@link P521_ECDH_SEED_SIZE_IN_BYTES} bytes long.
 */
export function p521Ecdh(publicKey: P521PublicKey, seed: Buffer): P521EcdhResult | undefined {
  if (seed.length !== P521_ECDH_SEED_SIZE_IN_BYTES) {
    throw new Error(
      `A P-521 ECDH exchange seed is ${P521_ECDH_SEED_SIZE_IN_BYTES} bytes long, got ${seed.length} bytes`,
    );
  }

  const ephSk = deriveP521SecretKey(seed);
  const sharedSecret = deriveP521SharedSecret(ephSk, publicKey);
  if (!sharedSecret) {
    return undefined;
  }
  return { sharedSecret, ephPk: P521PublicKey.fromBuffer(computeP521PublicKey(ephSk)) };
}

/**
 * Computes the shared secret of a P-521 secret key and a public key.
 *
 * The owner of the public key a sender exchanged with using {@link p521Ecdh} recovers the exchange's shared secret by
 * passing their secret key and the exchange's ephemeral public key.
 *
 * Don't use the shared secret on its own, for the reason {@link p521Ecdh} gives.
 *
 * @returns The shared secret, or undefined if `publicKey` is not the encoding of a point on the curve.
 */
export function deriveP521SharedSecret(secretKey: Buffer, publicKey: P521PublicKey): P521SharedSecret | undefined {
  const sharedSecret = computeP521SharedSecret(secretKey, publicKey.toBuffer());
  return sharedSecret ? P521SharedSecret.fromBuffer(sharedSecret) : undefined;
}
