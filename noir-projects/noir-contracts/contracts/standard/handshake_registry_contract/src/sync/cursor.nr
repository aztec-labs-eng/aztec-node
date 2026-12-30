use crate::sync::rewindable_register::RewindableRegister;
use aztec::{
    facts::{custom_type_id, delete_fact_collection, FactScope},
    oracle::block_reference::BlockReference,
    protocol::{abis::block_header::BlockHeader, address::AztecAddress, traits::Hash},
};

/// Type of the collection with the anchor block of a recipient's last completed handshake sync.
///
/// Each recipient has a single collection of this type, which a [`RewindableRegister`] manages.
///
/// ## Facts
///
/// - `REWINDABLE_REGISTER_VALUE`: a sync was completed. Its payload is the sync's anchor block number, and its origin
///   block is that block.
///
/// ## States
///
/// - **Synced**: the collection has a `REWINDABLE_REGISTER_VALUE` fact for each completed sync, and the cursor is the
///   newest of them. Each completed sync records another fact, and discards those older than the newest finalized one.
///
/// ## Termination
///
/// The collection is never deleted, since the next sync needs the cursor.
///
/// ## Scope
///
/// The collection is in the scope of the recipient, which is the only one that searches for its handshakes.
global SYNC_CURSOR_TYPE_ID: Field = custom_type_id("SYNC_CURSOR");

/// Collection id of the single collection of type `SYNC_CURSOR_TYPE_ID`.
global SYNC_CURSOR_COLLECTION_ID: Field = 0;

/// Reorg-aware cursor tracking the anchor block of a recipient's last completed handshake sync.
pub(crate) struct SyncCursor {
    contract_address: AztecAddress,
    scope: AztecAddress,
}

impl SyncCursor {
    /// Returns the cursor of `scope`'s handshake sync in the given contract.
    pub(crate) unconstrained fn at(contract_address: AztecAddress, scope: AztecAddress) -> Self {
        Self { contract_address, scope }
    }

    /// Returns the first block the next scan must cover, or `None` to scan from genesis.
    ///
    /// The next scan starts one past the last completed sync's anchor block. `None` means no sync ever completed, or
    /// a reorg rolled back every recorded one.
    pub(crate) unconstrained fn next_block_to_scan(self) -> Option<u32> {
        self.register().read().map(|anchor| anchor + 1)
    }

    /// Records a completed sync at the given anchor block.
    ///
    /// The cursor originates at the anchor block itself, so a reorg pruning that block rolls the cursor back to the
    /// last surviving sync and the pruned range gets covered again.
    pub(crate) unconstrained fn advance(self, anchor_block_header: BlockHeader) {
        self.register().write(
            anchor_block_header.block_number(),
            BlockReference { block_number: anchor_block_header.block_number(), block_hash: anchor_block_header.hash() },
        );
    }

    /// Forgets every recorded sync, as if none had ever completed. Only used by tests, to emulate a reorg retracting
    /// every recorded sync.
    pub(crate) unconstrained fn clear(self) {
        delete_fact_collection(
            self.contract_address,
            FactScope::account(self.scope),
            SYNC_CURSOR_TYPE_ID,
            SYNC_CURSOR_COLLECTION_ID,
        );
    }

    unconstrained fn register(self) -> RewindableRegister<u32> {
        RewindableRegister::at(
            self.contract_address,
            self.scope,
            SYNC_CURSOR_TYPE_ID,
            SYNC_CURSOR_COLLECTION_ID,
        )
    }
}
