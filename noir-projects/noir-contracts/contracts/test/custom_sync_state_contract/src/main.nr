// Tests the custom_sync_state AztecConfig option by registering a hook that counts how many times
// sync_state is called and then forwards to do_sync_state.
mod test;

use ::aztec::{
    facts::{custom_type_id, FactScope, get_fact_collection, record_non_retractable_fact, serialize_payload},
    messages::{
        discovery::{ComputeNoteHash, ComputeNoteNullifier, CustomMessageHandler, do_sync_state},
        processing::offchain::OffchainInboxSync,
    },
    protocol::address::AztecAddress,
};
use ::aztec::macros::aztec;

/// Type of the collection with the syncs performed for an account.
///
/// Each account has a single collection of this type.
///
/// ## Facts
///
/// - `SYNC_PERFORMED`: a sync was performed.
///
/// ## States
///
/// - **Synced**: the collection has a `SYNC_PERFORMED` fact for each sync. Each sync records another fact.
///
/// ## Termination
///
/// The collection is never deleted, as tests count all syncs.
///
/// ## Scope
///
/// The collection is in the scope of the account the syncs were performed for.
global SYNCS_TYPE_ID: Field = custom_type_id("SYNCS");

/// Collection ID of the single collection of type `SYNCS_TYPE_ID`.
global SYNCS_COLLECTION_ID: Field = 0;

/// A sync was performed. Its payload is the number of syncs performed before it, which makes each fact different, and
/// it is not retractable, since it does not come from the chain.
global SYNC_PERFORMED: Field = custom_type_id("SYNC_PERFORMED");

#[aztec(::aztec::macros::AztecConfig::new().custom_sync_state(crate::my_custom_sync))]
contract CustomSyncState {
    use aztec::macros::{functions::{external, initializer}, storage::storage};
    use aztec::messages::delivery::MessageDelivery;
    use aztec::protocol::address::AztecAddress;
    use aztec::state_vars::{Owned, PrivateImmutable};
    use field_note::FieldNote;

    #[storage]
    struct Storage<Context> {
        value: Owned<PrivateImmutable<FieldNote, Context>, Context>,
    }

    #[external("private")]
    #[initializer]
    fn constructor(owner: AztecAddress, value: Field) {
        let note = FieldNote { value };
        self.storage.value.at(owner).initialize(note).deliver(MessageDelivery::onchain_unconstrained());
    }

    #[external("utility")]
    unconstrained fn read_value(owner: AztecAddress) -> pub Field {
        self.storage.value.at(owner).view_note().value
    }
}

/// Returns how many times `sync_state` has been invoked for `scope`.
unconstrained fn get_sync_count(contract_address: AztecAddress, scope: AztecAddress) -> u32 {
    get_fact_collection(
        contract_address,
        FactScope::account(scope),
        SYNCS_TYPE_ID,
        SYNCS_COLLECTION_ID,
    )
        .map_or(0, |collection| collection.facts.len())
}

/// Counts how many times `sync_state` is invoked by recording a fact each time, then forwards to [`do_sync_state`] so
/// that normal note discovery still happens.
unconstrained fn my_custom_sync(
    contract_address: AztecAddress,
    compute_note_hash: ComputeNoteHash,
    compute_note_nullifier: ComputeNoteNullifier,
    process_custom_message: Option<CustomMessageHandler>,
    offchain_inbox_sync: Option<OffchainInboxSync>,
    scope: AztecAddress,
) {
    record_non_retractable_fact(
        contract_address,
        FactScope::account(scope),
        SYNCS_TYPE_ID,
        SYNCS_COLLECTION_ID,
        SYNC_PERFORMED,
        serialize_payload(get_sync_count(contract_address, scope)),
    );
    do_sync_state(
        contract_address,
        compute_note_hash,
        compute_note_nullifier,
        process_custom_message,
        offchain_inbox_sync,
        scope,
    );
}
