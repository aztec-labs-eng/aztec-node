//! Tests that a custom sync finds only the messages of the messaging secret kinds it selects.
mod test;

use ::aztec::{
    facts::{
        custom_type_id, deserialize_payload, FactScope, get_fact_collection, record_non_retractable_fact,
        serialize_payload,
    },
    messages::{
        discovery::{
            ComputeNoteHash, ComputeNoteNullifier, CustomMessageHandler, do_sync_state_with_secrets,
            sync_secrets_options::SyncSecretsOptions,
        },
        processing::offchain::OffchainInboxSync,
    },
    protocol::{address::AztecAddress, traits::{Deserialize, Serialize}},
};
use ::aztec::macros::aztec;

/// Type of the collection with the [`SelectedSecretKinds`] the sync searches with.
///
/// Each account has a single collection of this type.
///
/// ## Facts
///
/// - `SECRET_KINDS_SELECTED`: a test selected kinds of secret.
///
/// ## States
///
/// - **Selected**: the collection has a single `SECRET_KINDS_SELECTED` fact.
///
/// ## Termination
///
/// The collection is never deleted, as a test does not change its selection.
///
/// ## Scope
///
/// The collection is in the scope of the account whose sync uses the selection.
global SELECTED_SECRET_KINDS_TYPE_ID: Field = custom_type_id("SELECTED_SECRET_KINDS");

/// Collection ID of the single collection of type `SELECTED_SECRET_KINDS_TYPE_ID`.
global SELECTED_SECRET_KINDS_COLLECTION_ID: Field = 0;

/// A test selected kinds of secret. Its payload is the [`SelectedSecretKinds`], and it is not retractable, since it
/// does not come from the chain.
global SECRET_KINDS_SELECTED: Field = custom_type_id("SECRET_KINDS_SELECTED");

/// The kinds of messaging secret a test makes the sync search with.
#[derive(Deserialize, Serialize)]
pub struct SelectedSecretKinds {
    pub recipient_tsk: bool,
    pub address_derived: bool,
}

#[aztec(::aztec::macros::AztecConfig::new().custom_sync_state(crate::sync_with_selected_secret_kinds))]
contract SyncSecretsTest {
    use aztec::ephemeral::EphemeralArray;
    use aztec::macros::{functions::external, storage::storage};
    use aztec::messages::delivery::MessageDelivery;
    use aztec::note::note_viewer_options::NoteViewerOptions;
    use aztec::protocol::address::AztecAddress;
    use aztec::state_vars::{Owned, PrivateSet};
    use field_note::FieldNote;

    #[storage]
    struct Storage<Context> {
        notes: Owned<PrivateSet<FieldNote, Context>, Context>,
    }

    #[external("private")]
    fn create_note_via_recipient_tsk_secret(owner: AztecAddress, value: Field) {
        self.storage.notes.at(owner).insert(FieldNote { value }).deliver(MessageDelivery::onchain_unconstrained()
            .via_recipient_tsk_secret());
    }

    #[external("private")]
    fn create_note_via_address_derived_secret(owner: AztecAddress, value: Field) {
        self.storage.notes.at(owner).insert(FieldNote { value }).deliver(MessageDelivery::onchain_unconstrained()
            .via_address_derived_secret());
    }

    #[external("utility")]
    unconstrained fn get_note_values(owner: AztecAddress) -> EphemeralArray<Field> {
        self.storage.notes.at(owner).view_notes(NoteViewerOptions::new()).map(|note| note.value)
    }
}

/// Makes the sync of `contract_address` for `scope` search with `selected_kinds`.
unconstrained fn select_secret_kinds(
    contract_address: AztecAddress,
    scope: AztecAddress,
    selected_kinds: SelectedSecretKinds,
) {
    record_non_retractable_fact(
        contract_address,
        FactScope::account(scope),
        SELECTED_SECRET_KINDS_TYPE_ID,
        SELECTED_SECRET_KINDS_COLLECTION_ID,
        SECRET_KINDS_SELECTED,
        serialize_payload(selected_kinds),
    );
}

/// Searches with the kinds of messaging secret the test selected, or with none if it selected nothing.
unconstrained fn sync_with_selected_secret_kinds(
    contract_address: AztecAddress,
    compute_note_hash: ComputeNoteHash,
    compute_note_nullifier: ComputeNoteNullifier,
    process_custom_message: Option<CustomMessageHandler>,
    offchain_inbox_sync: Option<OffchainInboxSync>,
    scope: AztecAddress,
) {
    let selected_kinds = get_fact_collection(
        contract_address,
        FactScope::account(scope),
        SELECTED_SECRET_KINDS_TYPE_ID,
        SELECTED_SECRET_KINDS_COLLECTION_ID,
    )
        .map_or(SelectedSecretKinds { recipient_tsk: false, address_derived: false }, |collection| {
            deserialize_payload(collection.facts.get(0).payload)
        });

    let mut sync_secrets = SyncSecretsOptions::new();
    if selected_kinds.recipient_tsk {
        sync_secrets = sync_secrets.with_recipient_tsk();
    }
    if selected_kinds.address_derived {
        sync_secrets = sync_secrets.with_address_derived();
    }

    do_sync_state_with_secrets(
        contract_address,
        compute_note_hash,
        compute_note_nullifier,
        process_custom_message,
        offchain_inbox_sync,
        scope,
        sync_secrets,
    );
}
