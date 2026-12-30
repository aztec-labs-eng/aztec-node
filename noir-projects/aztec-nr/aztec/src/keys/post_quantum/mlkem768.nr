use crate::{protocol::traits::{Deserialize, Packable, Serialize}, utils::math::div_ceil};

/// Size of a [`KemPublicKey`] in bytes, which is that of an ML-KEM-768 public key.
global KEM_PUBLIC_KEY_SIZE_IN_BYTES: u32 = 1184;

/// Size of a [`KemPublicKey`] in fields: one per 31-byte chunk of the key, since 31 bytes is the most a field holds
/// whole.
global KEM_PUBLIC_KEY_SIZE_IN_FIELDS: u32 = div_ceil(KEM_PUBLIC_KEY_SIZE_IN_BYTES, 31);

/// An ML-KEM-768 public key.
///
/// It is the part of a [`PostQuantumPublicKey`](crate::keys::post_quantum::PostQuantumPublicKey) that senders
/// encapsulate to in order to establish a KEM shared secret with the account.
///
/// The fields hold the key's bytes in 31-byte chunks.
#[derive(Deserialize, Eq, Packable, Serialize)]
pub struct KemPublicKey {
    pub fields: [Field; KEM_PUBLIC_KEY_SIZE_IN_FIELDS],
}

/// Size of a [`KemSharedSecret`] in bytes, which is that of an ML-KEM-768 shared secret.
global KEM_SHARED_SECRET_SIZE_IN_BYTES: u32 = 32;

/// Size of a [`KemSharedSecret`] in fields: one per 31-byte chunk of the secret.
global KEM_SHARED_SECRET_SIZE_IN_FIELDS: u32 = div_ceil(KEM_SHARED_SECRET_SIZE_IN_BYTES, 31);

/// The secret an ML-KEM-768 encapsulation establishes.
///
/// Only known by whoever encapsulated to a [`KemPublicKey`] and the account the key belongs to (via [`KemCiphertext`]).
#[derive(Eq)]
pub(crate) struct KemSharedSecret {
    pub(crate) fields: [Field; KEM_SHARED_SECRET_SIZE_IN_FIELDS],
}

/// Size in bytes of the seed of an encapsulation, which is all the randomness an ML-KEM-768 encapsulation draws on.
pub(crate) global KEM_ENCAPSULATION_SEED_SIZE_IN_BYTES: u32 = 32;

/// Size of a [`KemCiphertext`] in bytes, which is that of an ML-KEM-768 ciphertext.
global KEM_CIPHERTEXT_SIZE_IN_BYTES: u32 = 1088;

/// Size of a [`KemCiphertext`] in fields: one per 31-byte chunk of the ciphertext.
global KEM_CIPHERTEXT_SIZE_IN_FIELDS: u32 = div_ceil(KEM_CIPHERTEXT_SIZE_IN_BYTES, 31);

/// The ciphertext of an ML-KEM-768 encapsulation.
///
/// The owner of the [`KemPublicKey`] can perform decapsulation on this to recover [`KemSharedSecret`].
///
/// The secret is [post-quantum](crate::keys::post_quantum#post-quantum-and-classical-secrets), so the ciphertext can
/// be sent over a public channel: it reveals nothing about the secret to anyone else.
#[derive(Eq, Packable)]
pub struct KemCiphertext {
    pub fields: [Field; KEM_CIPHERTEXT_SIZE_IN_FIELDS],
}
