//! Message encoding, encryption, delivery and processing.
//!
//! Messages are content that is sent to a recipient, and can be emitted either onchain as a private log, or as an
//! offchain message.
//!
//! ## Message Layout
//!
//! A message is encrypted into an [`EncryptedMessage`](crate::messages::encryption::EncryptedMessage): a ciphertext,
//! and the salt that its recipient needs to decrypt it.
//!
//! A message delivered onchain is a private log whose tag derives from the
//! [messaging secret](crate::messages::delivery::messaging_secret_derivation) it is encrypted with:
//!
//! ```text
//! [ tag (1) | salt (1) | ciphertext (14) ]
//! ```
//!
//! A message delivered offchain is a payload of
//! [`OFFCHAIN_MESSAGE_PAYLOAD_LEN`](crate::messages::offchain_messages::OFFCHAIN_MESSAGE_PAYLOAD_LEN) fields:
//!
//! ```text
//! [ masking_key_x (1) | masked key_share (39) | masked salt (1) | ciphertext (14) ]
//! ```
//!
//! The masking key is the ephemeral public key of the masking secret, an
//! [app-siloed ECDH shared secret](crate::keys::ecdh_shared_secret::AppSiloedEcdhSharedSecret) with the recipient. The
//! key share is the [`HybridKeyShare`](crate::keys::hybrid_shared_secret::HybridKeyShare) of the hybrid shared secret
//! that the messaging secret derives from, or zeros if the messaging secret derives from the masking secret instead
//! (e.g. because the recipient has not registered a post-quantum public key).
//!
//! ## Privacy
//!
//! To anyone who does not know its secrets, a message is its tag if delivered onchain, followed by the x-coordinate of
//! a random-looking point, followed by fields that look uniformly random. These are all either
//! [masked](crate::messages::masking) or random-looking padding:
//!
//! - The ciphertext is masked as part of its encryption, both onchain and offchain, with a secret that derives from the
//!   messaging secret and the salt (see
//!   [`encrypt_with_messaging_secret`](crate::messages::encryption::aes256::encrypt_with_messaging_secret)). The
//!   padding derives from the same secret.
//! - The key share and the salt of a message delivered offchain are masked with the masking secret. Otherwise they
//!   would stand out: the fields of the key share all fit in 31 bytes, and the salt is the x-coordinate of a point,
//!   which only about half of all fields are. Masked, they look uniformly random, so later kinds of offchain messages
//!   can carry anything in their place.
//!
//! A message therefore does not reveal the length of its contents, nor whether it carries a key share. Someone able to
//! break the recipient's address key can however compute the masking secret, and with it tell whether there is one.

pub mod encryption;
pub mod masking;
pub mod discovery;
pub mod logs;
pub mod msg_type;
pub mod encoding;
pub mod delivery;
pub mod processing;
pub mod offchain_messages;
