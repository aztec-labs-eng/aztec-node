use crate::protocol::{address::{AztecAddress, PartialAddress}, public_keys::PublicKeys};

/// Returns the public keys and partial address of an account.
///
/// Fails if the account's public keys are not registered or the account is not in the execution's scopes.
pub unconstrained fn get_public_keys_and_partial_address(address: AztecAddress) -> (PublicKeys, PartialAddress) {
    try_get_public_keys_and_partial_address(address).expect(
        f"Public keys not registered for account {address}, or the account is not in the execution's scopes",
    )
}

/// Master public keys are [classical](crate::keys::post_quantum#post-quantum-and-classical-secrets), but their
/// `hash_public_key` digests are post-quantum, so five of the six are exposed only as digests. Sharing one of those
/// public keys would make its secret key classical. A digest is still enough to prove which master key an app-siloed
/// secret key derives from.
///
/// `ivpk_m` is sent as its affine coordinates because an address is the x-coordinate of `pre_address * G + ivpk_m`, so
/// a circuit needs the point to check that the keys belong to an address. This point is assumed to be non-infinite.
/// Hiding it would add little: the address identifies a point too, and breaking that one is enough to compute the
/// secrets established with the address alone, which are therefore classical.
#[oracle(aztec_utl_getPublicKeysAndPartialAddress)]
unconstrained fn get_public_keys_and_partial_address_oracle(
    _address: AztecAddress,
) -> Option<(PublicKeys, PartialAddress)> {}

/// Returns the public keys and partial address of an account.
///
/// Returns `None` if the account's public keys are not registered or the account is not in the execution's scopes.
pub unconstrained fn try_get_public_keys_and_partial_address(
    address: AztecAddress,
) -> Option<(PublicKeys, PartialAddress)> {
    get_public_keys_and_partial_address_oracle(address)
}
