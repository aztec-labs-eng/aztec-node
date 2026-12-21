import { DomainSeparator } from '@aztec-labs/constants';
import { Grumpkin } from '@aztec-labs/foundation/crypto/grumpkin';
import { poseidon2HashWithSeparator } from '@aztec-labs/foundation/crypto/poseidon';
import type { Fq, Fr } from '@aztec-labs/foundation/curves/bn254';
import { GrumpkinScalar, type Point } from '@aztec-labs/foundation/curves/grumpkin';

import type { AztecAddress } from '../aztec-address/index.js';
import type { CompleteAddress } from '../contract/complete_address.js';
import { computeAddressSecret, computePreaddress } from '../keys/derivation.js';
import type { KemSharedSecret } from '../keys/kem_shared_secret.js';
import type { P521PublicKey } from '../keys/p521_public_key.js';
import type { P521SharedSecret } from '../keys/p521_shared_secret.js';
import type { PublicKey } from '../keys/public_key.js';

/** Domain separator for hybrid shared secrets. Mirrors the separator of the same name in aztec-nr. */
const DOM_SEP__HYBRID_SHARED_SECRET = 2111733946;

/** Domain separator for app-siloed hybrid shared secrets. Mirrors the separator of the same name in aztec-nr. */
const DOM_SEP__APP_SILOED_HYBRID_SHARED_SECRET = 634416668;

/**
 * Derives the raw ECDH shared secret point `S = secretKey * publicKey`.
 *
 * @throws If the publicKey is zero.
 */
export function deriveEcdhSharedSecretPoint(secretKey: GrumpkinScalar, publicKey: PublicKey): Promise<Point> {
  if (publicKey.isZero()) {
    throw new Error(
      `Attempting to derive a shared secret with a zero public key. You have probably passed a zero public key in your Noir code somewhere thinking that the note won't be broadcast... but it was.`,
    );
  }
  return Grumpkin.mul(publicKey, secretKey);
}

/**
 * Derives an app-siloed ECDH shared secret from keys: ECDHs `S = secretKey * publicKey` via
 * {@link deriveEcdhSharedSecretPoint}, then app-silos it via {@link computeAppSiloedSharedSecretFromPoint}.
 *
 * @param secretKey - The secret key used to derive shared secret.
 * @param publicKey - The public key used to derive shared secret.
 * @param contractAddress - The address of the calling contract, used for app-siloing.
 * @returns The app-siloed shared secret as a Field.
 * @throws If the publicKey is zero.
 */
export async function appSiloEcdhSharedSecret(
  secretKey: GrumpkinScalar,
  publicKey: PublicKey,
  contractAddress: AztecAddress,
): Promise<Fr> {
  const rawSharedSecret = await deriveEcdhSharedSecretPoint(secretKey, publicKey);
  return computeAppSiloedSharedSecretFromPoint(rawSharedSecret, contractAddress);
}

/**
 * App-silos a shared secret point: `s_app = h(DOM_SEP__APP_SILOED_ECDH_SHARED_SECRET, S.x, S.y, app)`.
 *
 * Mirrors `compute_app_siloed_shared_secret_from_point` in aztec-nr.
 *
 * @param point - The raw shared secret point `S`.
 * @param app - The contract address to silo to.
 */
export function computeAppSiloedSharedSecretFromPoint(point: Point, app: AztecAddress): Promise<Fr> {
  // The separator name is ECDH-specific, but this silos any shared secret point, not only ECDH ones.
  return poseidon2HashWithSeparator([point.x, point.y, app], DomainSeparator.APP_SILOED_ECDH_SHARED_SECRET);
}

/** @deprecated Use {@link computeAppSiloedSharedSecretFromPoint}. */
export const appSiloEcdhSharedSecretPoint = computeAppSiloedSharedSecretFromPoint;

/**
 * Computes the shared secret point between a local address (i.e. one for which the privacy keys are known) and
 * an external one via a Diffie-Hellman key exchange.
 *
 * Returns undefined if `externalAddress` is an invalid address.
 */
export async function computeAddressDerivedSharedSecretPoint(
  localAddress: CompleteAddress,
  localIvsk: Fq,
  externalAddress: AztecAddress,
): Promise<Point | undefined> {
  // An invalid address has no corresponding address point
  if (!(await externalAddress.isValid())) {
    return undefined;
  }

  const externalAddressPoint = await externalAddress.toAddressPoint();

  const localPreaddress = await computePreaddress(await localAddress.publicKeys.hash(), localAddress.partialAddress);
  const localAddressSecret = await computeAddressSecret(localPreaddress, localIvsk);

  // For a given local address A and external address B, the shared secret point S is (h_A + ivsk_A) * Addr_Point_B
  // (conceptually, in reality we don't use h_A + ivsk_A directly but rather the actual address secret, which is the
  // same but with an optional sign adjustment to prevent A's address point from having a negative y-coordinate).
  return Grumpkin.mul(externalAddressPoint, localAddressSecret);
}

/** @deprecated Use {@link computeAddressDerivedSharedSecretPoint}. */
export const computeSharedTaggingSecret = computeAddressDerivedSharedSecretPoint;

/**
 * Combines a KEM shared secret with a P-521 shared secret.
 *
 * The resulting hybrid shared secret is secret for as long as either of the two is. It is
 * `h(DOM_SEP__HYBRID_SHARED_SECRET, kemSharedSecret, p521SharedSecret, ephPk, recipientPublicKey)`, with each of them
 * hashed as 31-byte chunks.
 *
 * Mirrors `compute_hybrid_shared_secret` in aztec-nr.
 *
 * `ephPk` and `recipientPublicKey` are the sender's ephemeral public key and the recipient's P-521 public key, the two
 * public keys of the exchange that yields `p521SharedSecret`.
 */
export function computeHybridSharedSecret(
  kemSharedSecret: KemSharedSecret,
  p521SharedSecret: P521SharedSecret,
  ephPk: P521PublicKey,
  recipientPublicKey: P521PublicKey,
): Promise<Fr> {
  return poseidon2HashWithSeparator(
    [
      ...kemSharedSecret.toFields(),
      ...p521SharedSecret.toFields(),
      ...ephPk.toFields(),
      ...recipientPublicKey.toFields(),
    ],
    DOM_SEP__HYBRID_SHARED_SECRET,
  );
}

/**
 * App-silos a hybrid shared secret: `h(DOM_SEP__APP_SILOED_HYBRID_SHARED_SECRET, hybridSharedSecret, app)`.
 *
 * Mirrors `compute_app_siloed_hybrid_shared_secret` in aztec-nr.
 */
export function computeAppSiloedHybridSharedSecret(hybridSharedSecret: Fr, app: AztecAddress): Promise<Fr> {
  return poseidon2HashWithSeparator([hybridSharedSecret, app], DOM_SEP__APP_SILOED_HYBRID_SHARED_SECRET);
}

/**
 * Protects a handshake's shared secret from being forged by the recipient: `S' = hash(ephPk, recipientPoint) * S`.
 *
 * Older handshake registries store the result as the secret of a handshake.
 *
 * @param secret - The raw shared secret `S` to protect.
 * @param ephPk - The handshake's ephemeral public key.
 * @param recipientPoint - The recipient's address point.
 */
export async function protectFromForgery(secret: Point, ephPk: Point, recipientPoint: Point): Promise<Point> {
  const scalar = await poseidon2HashWithSeparator(
    [ephPk.x, ephPk.y, recipientPoint.x, recipientPoint.y],
    DomainSeparator.HANDSHAKE_FORGERY_PROTECTION,
  );
  return Grumpkin.mul(secret, new GrumpkinScalar(scalar.toBigInt()));
}
