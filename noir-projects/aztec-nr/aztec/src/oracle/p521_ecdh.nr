use crate::keys::post_quantum::p521::{P521_ECDH_SEED_SIZE_IN_BYTES, P521PublicKey, P521SharedSecret};
use crate::oracle::random::random_bytes;

/// What a P-521 ECDH exchange between a fresh ephemeral key pair and a recipient's public key yields.
///
/// The recipient recovers the shared secret from the ephemeral public key with their secret key. PXE does that for them
/// only as part of a hybrid shared secret, with
/// [`get_hybrid_shared_secret`](crate::oracle::hybrid_shared_secret::get_hybrid_shared_secret).
#[derive(Eq)]
pub(crate) struct P521EcdhResult {
    /// The shared secret of the ephemeral key pair and the recipient's public key.
    pub(crate) shared_secret: P521SharedSecret,
    /// The public key of the ephemeral key pair.
    pub(crate) eph_pk: P521PublicKey,
}

#[oracle(aztec_utl_p521Ecdh)]
unconstrained fn p521_ecdh_oracle(
    public_key: P521PublicKey,
    seed: [u8; P521_ECDH_SEED_SIZE_IN_BYTES],
) -> Option<P521EcdhResult> {}

/// Performs a P-521 ECDH exchange with `public_key`, from a fresh ephemeral key pair.
///
/// Returns the exchange's [`P521SharedSecret`] together with the ephemeral public key the owner of `public_key` can use
/// to recover it. Every call yields a different secret and ephemeral public key.
///
/// Returns `None` if `public_key` is not a valid P-521 public key.
pub(crate) unconstrained fn p521_ecdh(public_key: P521PublicKey) -> Option<P521EcdhResult> {
    // The oracle draws no randomness of its own: the seed fully determines the exchange.
    p521_ecdh_oracle(public_key, random_bytes())
}
