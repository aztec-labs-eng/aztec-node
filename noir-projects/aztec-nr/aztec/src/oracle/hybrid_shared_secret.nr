use crate::keys::{hybrid_shared_secret::HybridKeyShare, post_quantum::mlkem768::KemCiphertext};
use crate::protocol::{address::AztecAddress, point::EmbeddedCurvePoint};

#[oracle(aztec_utl_getHybridSharedSecret)]
unconstrained fn get_hybrid_shared_secret_oracle(
    address: AztecAddress,
    eph_pk: EmbeddedCurvePoint,
    kem_ciphertext: KemCiphertext,
    contract_address: AztecAddress,
) -> Option<Field> {}

/// Returns `address`'s app-siloed hybrid shared secret for `key_share`.
///
/// This is the `secret` of the
/// [`AppSiloedHybridSharedSecret`](crate::keys::hybrid_shared_secret::AppSiloedHybridSharedSecret) whose key share is
/// `key_share`, if it was created with `address`, their post-quantum public key and `contract_address`. Recipients
/// recover the key share from a message with
/// [`unmask_hybrid_key_share`](crate::keys::hybrid_shared_secret::unmask_hybrid_key_share).
///
/// The returned Field is computed from the key share's `eph_pk` and `kem_ciphertext` as:
///
/// ```text
/// S      = address_secret * eph_pk                                (raw ECDH point)
/// K      = decapsulate(post_quantum_secret_key, kem_ciphertext)   (KEM shared secret)
/// P      = address_secret * G                                     (address point)
/// hybrid = h(DOM_SEP, K, S.x, S.y, eph_pk.x, eph_pk.y, P.x, P.y)  (hybrid shared secret)
/// secret = h(DOM_SEP, hybrid, contract)                           (app-siloed hybrid shared secret)
/// ```
///
/// where `contract` is `contract_address`, which must be the address of the calling contract.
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
