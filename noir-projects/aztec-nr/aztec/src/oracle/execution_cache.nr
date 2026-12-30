use crate::oracle::hash_preimages::{get_hash_preimage, set_hash_preimage};

#[deprecated("use aztec::oracle::hash_preimages::set_hash_preimage")]
pub fn store<let N: u32>(values: [Field; N], hash: Field) {
    set_hash_preimage(values, hash);
}

#[deprecated("use aztec::oracle::hash_preimages::get_hash_preimage")]
pub unconstrained fn load<let N: u32>(hash: Field) -> [Field; N] {
    get_hash_preimage(hash)
}
