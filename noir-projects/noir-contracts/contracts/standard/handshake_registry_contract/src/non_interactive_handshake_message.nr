use crate::sync::discovered_handshakes::{DiscoveredHandshake, record_discovered_handshake};
use aztec::{
    context::PrivateContext,
    ephemeral::EphemeralArray,
    messages::{
        delivery::handshake::HandshakeDetails, encoding::MESSAGE_CIPHERTEXT_LEN, encryption::aes128,
        processing::log_retrieval_response::LogRetrievalResponse,
    },
    oracle::shared_secret::get_shared_secret,
    protocol::{
        address::AztecAddress, constants::DOM_SEP__NON_INTERACTIVE_HANDSHAKE_LOG_TAG, hash::compute_log_tag,
        traits::ToField,
    },
    utils::point::point_from_x_coord_and_sign,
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
            compute_non_interactive_handshake_log_tag(self.recipient),
            BoundedVec::from_array(self.ciphertext),
        );
    }
}

/// Computes the tag of the logs of the [`NonInteractiveHandshakeMessage`]s to `recipient`.
pub(crate) fn compute_non_interactive_handshake_log_tag(recipient: AztecAddress) -> Field {
    compute_log_tag(
        recipient.to_field(),
        DOM_SEP__NON_INTERACTIVE_HANDSHAKE_LOG_TAG,
    )
}

/// Records `recipient`'s handshake of each [`NonInteractiveHandshakeMessage`] among `logs`, as originating at the block
/// that included it.
///
/// `logs` holds every log to `recipient` under the tag of [`NonInteractiveHandshakeMessage`]s. Messages that cannot be
/// decrypted are skipped. `contract_address` is the address of the contract that emitted the messages.
pub(crate) unconstrained fn process_non_interactive_handshake_messages(
    recipient: AztecAddress,
    contract_address: AztecAddress,
    logs: EphemeralArray<LogRetrievalResponse>,
) {
    logs.for_each(|_i, log| {
        let ciphertext = aztec::utils::array::subbvec(log.log_payload, 0);

        let _ = aes128::decrypt_with_ecdh_secret(ciphertext, recipient, contract_address)
            .and_then(|pt| point_from_x_coord_and_sign(pt.get(0), true))
            // The handshake secret is the handshake's ECDH secret siloed to the registry, which is what PXE derives
            // for the registry's own requests.
            .and_then(|eph_pk| get_shared_secret(recipient, eph_pk, contract_address))
            .map(|handshake_secret| record_discovered_handshake(
                contract_address,
                recipient,
                // We know the handshake is a non-interactive one because we've validated that it originated from a
                // log tagged using the appropriate domain separator.
                DiscoveredHandshake { handshake_secret, details: HandshakeDetails::non_interactive() },
                log.block_reference(),
            ));
    });
}
