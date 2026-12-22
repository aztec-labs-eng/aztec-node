use crate::{protocol::traits::{Deserialize, Packable, Serialize}, utils::math::div_ceil};

/// Size of a [`P521PublicKey`] in bytes, which is that of a P-521 public key in SEC1 compressed form.
global P521_PUBLIC_KEY_SIZE_IN_BYTES: u32 = 67;

/// Size of a [`P521PublicKey`] in fields: one per 31-byte chunk of the key, since 31 bytes is the most a field holds
/// whole.
global P521_PUBLIC_KEY_SIZE_IN_FIELDS: u32 = div_ceil(P521_PUBLIC_KEY_SIZE_IN_BYTES, 31);

/// A P-521 public key, in SEC1 compressed form.
#[derive(Deserialize, Eq, Packable, Serialize)]
pub struct P521PublicKey {
    /// The key's bytes in 31-byte chunks.
    pub fields: [Field; P521_PUBLIC_KEY_SIZE_IN_FIELDS],
}

/// Size of a [`P521SharedSecret`] in bytes, which is that of the x-coordinate of a P-521 point.
global P521_SHARED_SECRET_SIZE_IN_BYTES: u32 = 66;

/// Size of a [`P521SharedSecret`] in fields: one per 31-byte chunk of the secret.
global P521_SHARED_SECRET_SIZE_IN_FIELDS: u32 = div_ceil(P521_SHARED_SECRET_SIZE_IN_BYTES, 31);

/// The secret a P-521 ECDH exchange establishes: the x-coordinate of the shared point.
///
/// Only known by whoever exchanged with a [`P521PublicKey`] and the account the key belongs to (via the exchange's
/// ephemeral public key).
#[derive(Eq)]
pub(crate) struct P521SharedSecret {
    pub(crate) fields: [Field; P521_SHARED_SECRET_SIZE_IN_FIELDS],
}

/// Size in bytes of the seed of an exchange, which is all the randomness a P-521 ECDH exchange draws on.
///
/// 32 bytes is 256 bits, the security level NIST assigns P-521 (breaking the curve takes about 2^260 operations), so
/// guessing a seed is no easier than breaking the curve.
pub(crate) global P521_ECDH_SEED_SIZE_IN_BYTES: u32 = 32;
