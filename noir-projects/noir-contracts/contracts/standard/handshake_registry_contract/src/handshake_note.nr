use crate::handshake_secret::compute_handshake_pre_messaging_secret;
use aztec::{
    macros::notes::note,
    messages::delivery::handshake::{AppSiloedHandshakeSecrets, HandshakeDetails},
    note::{constants::MAX_NOTES_PER_PAGE, note_getter::view_notes, note_viewer_options::NoteViewerOptions},
    protocol::{
        address::AztecAddress,
        constants::DOM_SEP__CONSTRAINED_MSG_SENDER_SECRET,
        hash::poseidon2_hash_with_separator,
        traits::{Deserialize, Packable, Serialize, ToField},
    },
};

/// A record of a handshake established by the note's owner (the sender).
///
/// Stored in [`crate::HandshakeRegistry`]'s `handshakes` state. The registry only hands out the app-siloed forms of its
/// secrets.
#[derive(Deserialize, Eq, Packable, Serialize)]
#[note]
pub struct HandshakeNote {
    /// The handshake's secret, which the recipient can also derive.
    handshake_secret: Field,
    /// The random secret the [sender-only secret][AppSiloedHandshakeSecrets::sender_only] derives from, generated when
    /// the handshake is stored and never shared with the recipient.
    sender_secret: Field,
    details: HandshakeDetails,
    /// The number of the anchor block of the transaction that created the handshake.
    anchor_block_number: u32,
}

impl HandshakeNote {
    pub(crate) fn new(
        handshake_secret: Field,
        sender_secret: Field,
        details: HandshakeDetails,
        anchor_block_number: u32,
    ) -> Self {
        Self { handshake_secret, sender_secret, details, anchor_block_number }
    }

    pub(crate) fn details(self) -> HandshakeDetails {
        self.details
    }

    /// Returns the [app-siloed handshake secrets][AppSiloedHandshakeSecrets] for `caller`, so that each contract gets
    /// different values for the same note.
    pub(crate) fn app_siloed_secrets_for(self, caller: AztecAddress) -> AppSiloedHandshakeSecrets {
        AppSiloedHandshakeSecrets {
            pre_messaging_secret: compute_handshake_pre_messaging_secret(self.handshake_secret, caller),
            sender_only: poseidon2_hash_with_separator(
                [self.sender_secret, caller.to_field()],
                DOM_SEP__CONSTRAINED_MSG_SENDER_SECRET,
            ),
        }
    }
}

/// Returns the handshake secret of the handshake among `owner`'s notes at `storage_slot` whose app-siloed secrets for
/// `caller` are `secrets`, if any.
pub(crate) unconstrained fn find_handshake_secret(
    storage_slot: Field,
    owner: AztecAddress,
    caller: AztecAddress,
    secrets: AppSiloedHandshakeSecrets,
) -> Option<Field> {
    let mut handshake_secret = Option::none();
    let mut offset: u32 = 0;
    let mut has_more = true;
    while has_more & handshake_secret.is_none() {
        let notes: BoundedVec<HandshakeNote, MAX_NOTES_PER_PAGE> = view_notes(
            storage_slot,
            NoteViewerOptions::new().set_owner(owner).set_offset(offset),
        );
        for i in 0..notes.len() {
            let note = notes.get(i);
            if note.app_siloed_secrets_for(caller) == secrets {
                // Each handshake secret is stored at most once, so at most one note matches.
                handshake_secret = Option::some(note.handshake_secret);
                break;
            }
        }
        offset += notes.len();
        has_more = notes.len() == MAX_NOTES_PER_PAGE;
    }
    handshake_secret
}
