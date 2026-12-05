use aztec::{
    context::PrivateContext,
    messages::{encoding::MESSAGE_CIPHERTEXT_LEN, encryption::aes128},
    protocol::{
        address::AztecAddress, constants::DOM_SEP__NON_INTERACTIVE_HANDSHAKE_LOG_TAG, hash::compute_log_tag,
        traits::ToField,
    },
};

/// The message from which a recipient discovers a non-interactive handshake.
///
/// The sender creates it with [`NonInteractiveHandshakeMessage::new`] and emits it with
/// [`NonInteractiveHandshakeMessage::emit`] when they establish the handshake. It is the non-interactive counterpart of
/// [`InteractiveHandshakeMessage`](crate::interactive_handshake_message::InteractiveHandshakeMessage),
/// which the recipient creates.
///
/// The recipient finds it by the tag of its log, which is derived from their address alone, as they share no secret
/// with the sender yet from which to derive it. In an interactive handshake, the recipient creates the message
/// themselves, so its tag can be derived from a secret only they know.
pub struct NonInteractiveHandshakeMessage {
    recipient: AztecAddress,
    ciphertext: [Field; MESSAGE_CIPHERTEXT_LEN],
}

impl NonInteractiveHandshakeMessage {
    /// Creates the message for the non-interactive handshake with `recipient` whose ephemeral public key is `eph_pk_x`.
    ///
    /// `contract_address` is the address of the contract that emits the message.
    pub fn new(recipient: AztecAddress, eph_pk_x: Field, contract_address: AztecAddress) -> Self {
        Self { recipient, ciphertext: aes128::encrypt_with_ecdh_secret([eph_pk_x], recipient, contract_address) }
    }

    /// Emits the message in a private log.
    pub fn emit(self, context: &mut PrivateContext) {
        context.emit_private_log_unsafe(
            compute_log_tag(
                self.recipient.to_field(),
                DOM_SEP__NON_INTERACTIVE_HANDSHAKE_LOG_TAG,
            ),
            BoundedVec::from_array(self.ciphertext),
        );
    }
}
