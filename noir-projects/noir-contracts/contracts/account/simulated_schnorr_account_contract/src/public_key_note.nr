use aztec::{macros::notes::note, protocol::traits::{Deserialize, Packable, Serialize}};

// Mirrors PublicKeyNote in schnorr_account_contract so the stub's auto-generated _compute_note_hash
// can decode the real account's signing_public_key note during simulation sync.
#[derive(Deserialize, Eq, Packable, Serialize)]
#[note]
pub struct PublicKeyNote {
    pub x: Field,
    pub y: Field,
}
