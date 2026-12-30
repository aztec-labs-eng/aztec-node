/// Makes `values`, the preimage of `hash`, available to [`get_hash_preimage`].
pub fn set_hash_preimage<let N: u32>(values: [Field; N], hash: Field) {
    // Safety: This oracle call returns nothing: we only call it for its side effects. It is therefore always safe to
    // call. When getting the values, however, the caller must check that they are indeed the preimage.
    unsafe { set_hash_preimage_oracle_wrapper(values, hash) };
}

unconstrained fn set_hash_preimage_oracle_wrapper<let N: u32>(values: [Field; N], hash: Field) {
    set_hash_preimage_oracle(values, hash);
}

/// Returns the values whose hash is `hash`.
///
/// Fails if the preimage of `hash` is not available.
pub unconstrained fn get_hash_preimage<let N: u32>(hash: Field) -> [Field; N] {
    get_hash_preimage_oracle(hash)
}

#[oracle(aztec_prv_setHashPreimage)]
unconstrained fn set_hash_preimage_oracle<let N: u32>(_values: [Field; N], _hash: Field) {}

#[oracle(aztec_prv_getHashPreimage)]
unconstrained fn get_hash_preimage_oracle<let N: u32>(_hash: Field) -> [Field; N] {}
