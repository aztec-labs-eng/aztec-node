use crate::ephemeral::EphemeralArray;
use crate::oracle::block_reference::BlockReference;
use crate::protocol::{constants::MAX_NOTE_HASHES_PER_TX, traits::{Deserialize, Serialize}};

/// The resolved on-chain context of a transaction.
#[derive(Serialize, Deserialize, Eq)]
pub struct ResolvedTx {
    pub tx_hash: Field,
    /// The ordered note hashes created by `tx_hash`
    pub unique_note_hashes_in_tx: BoundedVec<Field, MAX_NOTE_HASHES_PER_TX>,
    pub first_nullifier_in_tx: Field,
    pub block_number: u32,
    pub block_hash: Field,
}

impl ResolvedTx {
    /// The block in which `tx_hash` was included.
    pub fn block_reference(self) -> BlockReference {
        BlockReference { block_number: self.block_number, block_hash: self.block_hash }
    }
}

/// Resolves the on-chain context of each tx hash.
pub(crate) unconstrained fn get_resolved_txs(requests: EphemeralArray<Field>) -> EphemeralArray<Option<ResolvedTx>> {
    get_resolved_txs_oracle(requests)
}

#[oracle(aztec_utl_getResolvedTxs)]
unconstrained fn get_resolved_txs_oracle(requests: EphemeralArray<Field>) -> EphemeralArray<Option<ResolvedTx>> {}
