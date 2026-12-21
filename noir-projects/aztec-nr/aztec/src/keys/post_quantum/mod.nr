//! Post-quantum public keys, and the registry accounts publish them in.

pub mod mlkem768;
pub mod p521;
pub mod registry;

use crate::protocol::traits::{Deserialize, Serialize};
use mlkem768::KemPublicKey;
use p521::P521PublicKey;

/// An account's post-quantum public key.
///
/// It holds the keys that senders establish a hybrid shared secret with the account with, using
/// [`create_app_siloed_hybrid_shared_secret`](super::hybrid_shared_secret::create_app_siloed_hybrid_shared_secret).
/// Read an account's key with [`get_post_quantum_public_key`](registry::get_post_quantum_public_key).
#[derive(Deserialize, Eq, Serialize)]
pub struct PostQuantumPublicKey {
    /// The key senders encapsulate to.
    pub kem_public_key: KemPublicKey,
    /// The key senders perform an ECDH exchange with.
    pub p521_public_key: P521PublicKey,
}
