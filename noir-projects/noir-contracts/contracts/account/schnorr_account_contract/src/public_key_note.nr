use aztec::{macros::notes::note, protocol::traits::{Deserialize, Packable, Serialize}};

// Stores a public key composed of two fields
// TODO: Do we need to include a nonce, in case we want to read/nullify/recreate with the same pubkey value?
#[derive(Deserialize, Eq, Packable, Serialize)]
#[note]
pub struct PublicKeyNote {
    pub x: Field,
    pub y: Field,
}
