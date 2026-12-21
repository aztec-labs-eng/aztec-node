use crate::keys::{hybrid_shared_secret::HybridKeyShare, post_quantum::{mlkem768::KemCiphertext, p521::P521PublicKey}};
use crate::protocol::address::AztecAddress;

#[oracle(aztec_utl_getHybridSharedSecret)]
unconstrained fn get_hybrid_shared_secret_oracle(
    address: AztecAddress,
    eph_pk: P521PublicKey,
    kem_ciphertext: KemCiphertext,
    contract_address: AztecAddress,
) -> Option<Field> {}

/// Returns `address`'s app-siloed hybrid shared secret for `key_share`.
///
/// This is the `secret` of the
/// [`AppSiloedHybridSharedSecret`](crate::keys::hybrid_shared_secret::AppSiloedHybridSharedSecret) whose key share is
/// `key_share`, if it was created with `address`, their post-quantum public key and `contract_address`.
///
/// The returned Field is computed from the key share's `eph_pk` and `kem_ciphertext` as:
///
/// ```text
/// K      = decapsulate(kem_secret_key, kem_ciphertext)  (KEM shared secret)
/// S      = (p521_secret_key * eph_pk).x                 (P-521 shared secret)
/// P      = p521_secret_key * G                          (P-521 public key)
/// hybrid = h(DOM_SEP, K, S, eph_pk, P)                  (hybrid shared secret)
/// secret = h(DOM_SEP, hybrid, contract)                 (app-siloed hybrid shared secret)
/// ```
///
/// where `kem_secret_key` and `p521_secret_key` are the secret keys of `address`'s post-quantum public key, `S`,
/// `eph_pk` and `P` are hashed as their 31-byte chunks, and `contract` is `contract_address`, which must be the address
/// of the calling contract.
///
/// Returns `Option::none()` when the PXE does not hold `address`'s keys in scope, or when `key_share` is malformed, and
/// therefore cannot derive the secret.
pub unconstrained fn get_hybrid_shared_secret(
    address: AztecAddress,
    key_share: HybridKeyShare,
    contract_address: AztecAddress,
) -> Option<Field> {
    get_hybrid_shared_secret_oracle(
        address,
        key_share.eph_pk,
        key_share.kem_ciphertext,
        contract_address,
    )
}
