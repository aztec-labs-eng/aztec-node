use crate::sync::discovered_handshakes::{DiscoveredHandshake, record_discovered_handshake};
use aztec::{
    context::PrivateContext,
    ephemeral::EphemeralArray,
    keys::ecdh_shared_secret::{create_app_siloed_ecdh_shared_secret, get_app_siloed_ecdh_shared_secret},
    messages::{
        delivery::handshake::HandshakeDetails, encoding::MESSAGE_CIPHERTEXT_SIZE_IN_FIELDS,
        processing::log_retrieval_response::LogRetrievalResponse,
    },
    oracle::random::random,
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
///
/// ## Implementation Details
///
/// The log holds the x-coordinate of the handshake's ephemeral public key, followed by random fields that give it the
/// length of the logs of other messages. Its tag already tells anyone who knows the recipient's address what it is, so
/// there is nothing to encrypt.
pub struct NonInteractiveHandshakeMessage {
    recipient: AztecAddress,
    eph_pk_x: Field,
}

impl NonInteractiveHandshakeMessage {
    /// Creates the message for the non-interactive handshake with `recipient` whose ephemeral public key is `eph_pk_x`.
    pub fn new(recipient: AztecAddress, eph_pk_x: Field) -> Self {
        Self { recipient, eph_pk_x }
    }

    /// Emits the message in a private log.
    pub fn emit(self, context: &mut PrivateContext) {
        // Safety: the random fields only pad the log, and nobody reads them.
        let padding = unsafe { [0; MESSAGE_CIPHERTEXT_SIZE_IN_FIELDS].map(|_| random()) };

        context.emit_private_log_unsafe(
            compute_non_interactive_handshake_log_tag(self.recipient),
            BoundedVec::from_array([self.eph_pk_x].concat(padding)),
        );
    }
}

/// Creates a non-interactive handshake with `recipient`.
///
/// Returns the message the recipient discovers it from and its handshake secret. `contract_address` is the address of
/// the contract that emits the message.
pub(crate) fn create_non_interactive_handshake(
    recipient: AztecAddress,
    contract_address: AztecAddress,
) -> (NonInteractiveHandshakeMessage, Field) {
    // The recipient's PXE reveals an ECDH shared secret only siloed to the contract that asks for it, so siloing it to
    // the contract that emits the message is what lets the recipient's side of that contract derive the same handshake
    // secret.
    let ecdh_shared_secret = create_app_siloed_ecdh_shared_secret(recipient, contract_address);

    (NonInteractiveHandshakeMessage::new(recipient, ecdh_shared_secret.eph_pk.x), ecdh_shared_secret.secret)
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
/// `logs` holds every log to `recipient` under the tag of [`NonInteractiveHandshakeMessage`]s. Messages whose
/// ephemeral public key `recipient` cannot derive a secret from are skipped. `contract_address` is the address of the
/// contract that emitted the messages.
pub(crate) unconstrained fn process_non_interactive_handshake_messages(
    recipient: AztecAddress,
    contract_address: AztecAddress,
    logs: EphemeralArray<LogRetrievalResponse>,
) {
    logs.for_each(|_i, log| {
        // The handshake secret is the handshake's ECDH secret siloed to the registry, which is what PXE derives for
        // the registry's own requests.
        let _ = get_app_siloed_ecdh_shared_secret(recipient, log.log_payload.get(0), contract_address)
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

mod test {
    use crate::sync::discovered_handshakes::{DiscoveredHandshake, get_all_discovered_handshakes};
    use super::process_non_interactive_handshake_messages;
    use aztec::{
        ephemeral::EphemeralArray,
        keys::ecdh_shared_secret::create_app_siloed_ecdh_shared_secret,
        messages::{
            delivery::handshake::HandshakeDetails, encoding::MESSAGE_CIPHERTEXT_SIZE_IN_FIELDS,
            processing::log_retrieval_response::LogRetrievalResponse,
        },
        protocol::address::AztecAddress,
        test::helpers::test_environment::TestEnvironment,
    };

    global TX_HASH: Field = 1;
    global OTHER_TX_HASH: Field = 2;

    /// The log of a message whose ephemeral public key has x-coordinate `eph_pk_x`, as the node returns it, emitted in
    /// `tx_hash`.
    fn retrieved_log(eph_pk_x: Field, tx_hash: Field) -> LogRetrievalResponse {
        LogRetrievalResponse {
            log_payload: BoundedVec::from_array([eph_pk_x].concat([0; MESSAGE_CIPHERTEXT_SIZE_IN_FIELDS])),
            tx_hash,
            unique_note_hashes_in_tx: BoundedVec::new(),
            first_nullifier_in_tx: tx_hash,
            block_number: tx_hash as u32,
            block_timestamp: 1,
            block_hash: tx_hash,
        }
    }

    /// Processes the messages whose logs the node returns as `logs`, and returns the handshakes `recipient` discovered.
    unconstrained fn discover<let N: u32>(
        env: TestEnvironment,
        registry_address: AztecAddress,
        recipient: AztecAddress,
        logs: [LogRetrievalResponse; N],
    ) -> BoundedVec<DiscoveredHandshake, N> {
        env.utility_context_at(registry_address, |_| {
            process_non_interactive_handshake_messages(
                recipient,
                registry_address,
                EphemeralArray::from_array(logs),
            );

            let handshakes = get_all_discovered_handshakes(registry_address, recipient);
            let mut discovered = BoundedVec::new();
            for i in 0..handshakes.len() {
                discovered.push(handshakes.get(i));
            }
            discovered
        })
    }

    #[test]
    unconstrained fn a_message_with_an_invalid_ephemeral_public_key_is_skipped() {
        let mut env = TestEnvironment::new();
        let recipient = env.create_light_account();
        let registry_address = env.deploy("HandshakeRegistry").without_initializer();
        let handshake_secret = env.utility_context_at(registry_address, |_| {
            create_app_siloed_ecdh_shared_secret(recipient, registry_address)
        });

        // x = 3 is a non-residue for the curve, so it is the x-coordinate of no point.
        let logs = [retrieved_log(3, TX_HASH), retrieved_log(handshake_secret.eph_pk.x, OTHER_TX_HASH)];
        assert_eq(
            discover(env, registry_address, recipient, logs),
            BoundedVec::from_array([
                DiscoveredHandshake {
                    handshake_secret: handshake_secret.secret,
                    details: HandshakeDetails::non_interactive(),
                },
            ]),
        );
    }
}
