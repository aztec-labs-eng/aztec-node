use crate::messages::encoding::MESSAGE_CIPHERTEXT_SIZE_IN_FIELDS;
use crate::protocol::traits::{Deserialize, Serialize};

pub mod aes128;

/// The encrypted form of a message, which its recipient decrypts.
///
/// See the [message layout](crate::messages#message-layout) for how messages carry its fields.
#[derive(Deserialize, Eq, Serialize)]
pub struct EncryptedMessage {
    /// The salt of the encryption, which the recipient needs along with the
    /// [messaging secret](crate::messages::delivery::messaging_secret_derivation) to decrypt `ciphertext` (see
    /// [`encrypt_with_messaging_secret`](crate::messages::encryption::aes128::encrypt_with_messaging_secret)).
    pub salt: Field,
    pub ciphertext: [Field; MESSAGE_CIPHERTEXT_SIZE_IN_FIELDS],
}
