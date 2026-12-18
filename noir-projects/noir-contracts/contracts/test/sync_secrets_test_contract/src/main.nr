//! Tests that a custom sync finds only the messages of the messaging secret kinds it selects.
mod test;

use ::aztec::macros::aztec;
use ::aztec::{
    messages::{
        discovery::{
            ComputeNoteHash, ComputeNoteNullifier, CustomMessageHandler, do_sync_state_with_secrets,
            sync_secrets_options::SyncSecretsOptions,
        },
        processing::offchain::OffchainInboxSync,
    },
    oracle::capsules,
    protocol::{address::AztecAddress, hash::sha256_to_field, traits::{Deserialize, Serialize}},
};

/// Capsule slot of the [`SelectedSecretKinds`] the sync searches with.
global SELECTED_SECRET_KINDS_SLOT: Field = sha256_to_field("SELECTED_SECRET_KINDS".as_bytes());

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

/// Searches with the kinds of messaging secret the test stored in a capsule, or with none if it stored nothing.
unconstrained fn sync_with_selected_secret_kinds(
    contract_address: AztecAddress,
    compute_note_hash: ComputeNoteHash,
    compute_note_nullifier: ComputeNoteNullifier,
    process_custom_message: Option<CustomMessageHandler>,
    offchain_inbox_sync: Option<OffchainInboxSync>,
    scope: AztecAddress,
) {
    let selected_kinds = capsules::load(contract_address, crate::SELECTED_SECRET_KINDS_SLOT, scope).unwrap_or(
        SelectedSecretKinds { recipient_tsk: false, address_derived: false },
    );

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
