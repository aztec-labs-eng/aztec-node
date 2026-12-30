use crate::protocol::{address::{AztecAddress, PartialAddress}, public_keys::PublicKeys};

// TODO(F-498): review naming consistency
/// Returns the public keys and partial address of an account.
///
/// Fails if the account's public keys are not registered or the account is not in the execution's scopes.
pub unconstrained fn get_public_keys_and_partial_address(address: AztecAddress) -> (PublicKeys, PartialAddress) {
    try_get_public_keys_and_partial_address(address).expect(
        f"Public keys not registered for account {address}, or the account is not in the execution's scopes",
    )
}

/// Five of the six master public keys are exposed only as their `hash_public_key` digests. Someone able to break
/// elliptic curve keys, for example with a quantum computer, could obtain the secret key of a public key they learn,
/// but not from its hash. The hash is still enough to prove which master key an app-siloed secret key derives from.
///
/// `ivpk_m` is sent as its affine coordinates because an address is the x-coordinate of `pre_address * G + ivpk_m`, so
/// a circuit needs the point to check that the keys belong to an address. This point is assumed to be non-infinite.
/// The incoming viewing key therefore offers no protection against a quantum computer, which is why accounts have a
/// separate [`PostQuantumPublicKey`](crate::keys::post_quantum::PostQuantumPublicKey). Hiding the point would add
/// little: the address identifies a point too, and breaking that one would be enough to read messages encrypted only
/// to the address.
#[oracle(aztec_utl_getPublicKeysAndPartialAddress)]
unconstrained fn get_public_keys_and_partial_address_oracle(
    _address: AztecAddress,
) -> Option<(PublicKeys, PartialAddress)> {}

// TODO(F-498): review naming consistency
/// Returns the public keys and partial address of an account.
///
/// Returns `None` if the account's public keys are not registered or the account is not in the execution's scopes.
pub unconstrained fn try_get_public_keys_and_partial_address(
    address: AztecAddress,
) -> Option<(PublicKeys, PartialAddress)> {
    get_public_keys_and_partial_address_oracle(address)
}
