use crate::{
    handshake_secret::{compute_handshake_secret_nullifier, compute_interactive_handshake_secret},
    recipient_signature::RecipientSignature,
    sync::discovered_handshakes::{DiscoveredHandshake, record_discovered_handshake},
};
use aztec::{
    context::PrivateContext,
    ephemeral::EphemeralArray,
    messages::{
        delivery::{
            handshake::HandshakeDetails, messaging_secret_derivation::get_recipient_tsk_messaging_secret,
            raw_tag_from_secret_and_index, unconstrained_log_tag_from_raw_tag,
        },
        encoding::{encode_message, MAX_MESSAGE_CONTENT_LEN},
        encryption::{aes256, EncryptedMessage},
        msg_type::custom_msg_type_id,
        processing::ResolvedTx,
    },
    oracle::{nullifiers::get_nullifier_statuses, random::random},
    protocol::{address::AztecAddress, logging::warn_log_format, traits::{Deserialize, Serialize, ToField}},
};

/// Message type of [`InteractiveHandshakeMessage`]. Its content is the shared secret of the handshake.
global INTERACTIVE_HANDSHAKE_MSG_TYPE_ID: u64 = custom_msg_type_id(0);

global U64_MAX: u64 = 0xffffffffffffffff;

/// The message from which a recipient discovers an interactive handshake they signed.
///
/// The recipient creates it with [`InteractiveHandshakeMessage::new`] and signs it, and the sender emits it with
/// [`InteractiveHandshakeMessage::emit`] when they establish the handshake. It is the interactive counterpart of
/// [`NonInteractiveHandshakeMessage`](crate::non_interactive_handshake_message::NonInteractiveHandshakeMessage), which
/// the sender creates.
///
/// The recipient finds it as they do the messages they send themselves with
/// [`via_recipient_tsk_secret`](aztec::messages::delivery::OnchainUnconstrainedDelivery::via_recipient_tsk_secret).
#[derive(Deserialize, Eq, Serialize)]
pub struct InteractiveHandshakeMessage {
    /// The expiration timestamp of the tagging index reservation the message was created with.
    expiration_timestamp: u64,
    /// The tag of the log that emits the message, before domain separation.
    pub(crate) raw_tag: Field,
    encrypted_message: EncryptedMessage,
}

impl InteractiveHandshakeMessage {
    /// Creates the message from which `recipient` discovers the interactive handshake with `shared_secret`.
    ///
    /// `index` and `expiration_timestamp` must come from a tagging index reservation that `recipient`'s wallet made in
    /// PXE for this contract.
    ///
    /// ## Privacy
    ///
    /// The message is safe to hand to the sender for them to publicly distribute: it is encrypted with, and its
    /// raw tag derived from, a messaging secret that only `recipient` can compute, so neither reveals anything to
    /// anyone else (including an attacker with a quantum computer). Each index must be used for a single message,
    /// however: messages that share one have the same tag, so anyone could tell that they share a recipient.
    ///
    /// ## Panics
    ///
    /// If PXE does not hold `recipient`'s keys or `recipient` is not in the execution's scopes.
    pub unconstrained fn new(
        recipient: AztecAddress,
        shared_secret: Field,
        index: u32,
        expiration_timestamp: u64,
    ) -> Self {
        let secret = get_recipient_tsk_messaging_secret(recipient);
        let encrypted_message = aes256::encrypt_with_messaging_secret(
            encode_message(INTERACTIVE_HANDSHAKE_MSG_TYPE_ID, 0, [shared_secret]),
            secret,
        );
        Self { expiration_timestamp, raw_tag: raw_tag_from_secret_and_index(secret, index), encrypted_message }
    }

    /// Creates a message that nobody discovers a handshake from.
    ///
    /// It looks like those that [`new`](Self::new) creates, but emitting it does not change the transaction's
    /// expiration timestamp.
    pub(crate) unconstrained fn random() -> Self {
        Self {
            expiration_timestamp: U64_MAX,
            raw_tag: random(),
            encrypted_message: aes256::encrypt_with_messaging_secret(
                encode_message(INTERACTIVE_HANDSHAKE_MSG_TYPE_ID, 0, [random()]),
                random(),
            ),
        }
    }

    /// Emits the message in a private log, in a transaction that expires by the message's expiration timestamp.
    pub fn emit(self, context: &mut PrivateContext) {
        context.set_expiration_timestamp(self.expiration_timestamp);
        // The recipient computed the raw tag, so its domain separation is applied here, by the registry: this way the
        // log's tag is always that of an unconstrained message, and a recipient cannot have the sender emit the tag of
        // a constrained message, which could interfere with a constrained sequence.
        context.emit_private_log_unsafe(
            unconstrained_log_tag_from_raw_tag(self.raw_tag),
            BoundedVec::from_array(
                [self.encrypted_message.salt].concat(self.encrypted_message.ciphertext),
            ),
        );
    }
}

/// Creates an interactive handshake with `recipient`, who signs it.
///
/// Returns the message the recipient discovers it from, which they create, and its handshake secret. If `recipient`
/// is not a valid address, nobody signs the handshake, and its secret is random.
///
/// ## Panics
///
/// If the recipient's signature does not verify.
pub(crate) fn create_interactive_handshake(
    context: &mut PrivateContext,
    recipient: AztecAddress,
) -> (InteractiveHandshakeMessage, Field) {
    let (shared_secret, message) = if recipient.is_valid() {
        // Safety: `verify` constrains the response: it binds the returned public keys to the recipient's address and
        // verifies the signature over an in-circuit message.
        let recipient_signature =
            unsafe { RecipientSignature::request(recipient, context.chain_id(), context.version()) };
        recipient_signature.verify(recipient, context.chain_id(), context.version(), context.this_address());
        (recipient_signature.shared_secret, recipient_signature.interactive_handshake_message)
    } else {
        // An invalid address has no keys to sign with. For the same reason that Aztec.nr delivers messages to an
        // invalid address with a random secret, we use one here instead of failing.
        warn_log_format(
            "Using a random secret for an interactive handshake with {0}, as its address is invalid",
            [recipient.to_field()],
        );
        // Safety: `recipient` is proven invalid, so nothing relies on the secret or the message.
        unsafe {
            (random(), InteractiveHandshakeMessage::random())
        }
    };

    (message, compute_interactive_handshake_secret(shared_secret, recipient))
}

/// Records the handshake of an [`InteractiveHandshakeMessage`].
///
/// This is the registry's [`CustomMessageHandler`](aztec::messages::discovery::CustomMessageHandler).
pub(crate) unconstrained fn process_interactive_handshake_message(
    contract_address: AztecAddress,
    msg_type_id: u64,
    _msg_metadata: u64,
    msg_content: BoundedVec<Field, MAX_MESSAGE_CONTENT_LEN>,
    resolved_tx: ResolvedTx,
    recipient: AztecAddress,
) {
    if msg_type_id == INTERACTIVE_HANDSHAKE_MSG_TYPE_ID {
        if msg_content.len() == 1 {
            let shared_secret = msg_content.get(0);
            // We validate the shared secret by recomputing the handshake secret and checking that its nullifier exists.
            // This in turn validates that this is a handshake established with `recipient`.
            let handshake_secret = compute_interactive_handshake_secret(shared_secret, recipient);
            let nullifier = compute_handshake_secret_nullifier(handshake_secret);
            let nullifier_status = get_nullifier_statuses(EphemeralArray::from_array([nullifier])).get(0);

            // The handshake was created in the same transaction and therefore block as the ones in which its nullifier
            // was emitted.
            if nullifier_status.origin_block.is_some() {
                record_discovered_handshake(
                    contract_address,
                    recipient,
                    // We know the handshake is an interactive one because we've validated that it's secret was created
                    // via `compute_interactive_handshake_secret`.
                    DiscoveredHandshake { handshake_secret, details: HandshakeDetails::interactive() },
                    nullifier_status.origin_block.unwrap(),
                );
            } else {
                warn_log_format(
                    "Ignoring interactive handshake message from tx {0}: the registry did not store its handshake, as the nullifier {1} of its handshake secret does not exist",
                    [resolved_tx.tx_hash, nullifier],
                );
            }
        } else {
            warn_log_format(
                "Ignoring interactive handshake message from tx {0}: its content has {1} fields instead of a single shared secret",
                [resolved_tx.tx_hash, msg_content.len() as Field],
            );
        }
    } else {
        warn_log_format(
            "Ignoring message of unknown type {0} and content length {1} from tx {2}",
            [msg_type_id as Field, msg_content.len() as Field, resolved_tx.tx_hash],
        );
    }
}

mod test {
    use crate::{
        handshake_secret::{compute_handshake_secret_nullifier, compute_interactive_handshake_secret},
        interactive_handshake_message::{
            INTERACTIVE_HANDSHAKE_MSG_TYPE_ID, InteractiveHandshakeMessage, process_interactive_handshake_message,
        },
        sync::discovered_handshakes::{DiscoveredHandshake, get_all_discovered_handshakes, origin_block_numbers},
    };
    use aztec::{
        context::{PrivateContext, UtilityContext},
        messages::{
            delivery::{
                do_private_message_delivery, handshake::HandshakeDetails, MessageDelivery,
                messaging_secret_derivation::get_recipient_tsk_messaging_secret,
            },
            discovery::process_message::process_message_ciphertext,
            encoding::MAX_MESSAGE_CONTENT_LEN,
            encryption::EncryptedMessage,
            logs::note::MAX_NOTE_PACKED_LEN,
            processing::ResolvedTx,
        },
        protocol::{address::AztecAddress, traits::Hash},
        test::helpers::test_environment::TestEnvironment,
        utils::{array, point::point_from_x_coord_and_sign},
    };
    use std::test::OracleMock;

    global SHARED_SECRET: Field = 1;
    global INDEX: u32 = 5;

    unconstrained fn setup() -> (TestEnvironment, AztecAddress, AztecAddress) {
        let mut env = TestEnvironment::new();
        let recipient = env.create_light_account();
        let registry_address = env.deploy("HandshakeRegistry").without_initializer();
        (env, registry_address, recipient)
    }

    unconstrained fn emit_message(context: &mut PrivateContext, recipient: AztecAddress) {
        let expiration_timestamp = context.get_anchor_block_header().timestamp() + 1;
        InteractiveHandshakeMessage::new(recipient, SHARED_SECRET, INDEX, expiration_timestamp).emit(context);
    }

    // Emits the nullifier the registry emits when it stores the interactive handshake with `recipient` over
    // `shared_secret`.
    unconstrained fn emit_handshake_secret_nullifier(
        context: &mut PrivateContext,
        recipient: AztecAddress,
        shared_secret: Field,
    ) {
        context.push_nullifier_unsafe(compute_handshake_secret_nullifier(compute_interactive_handshake_secret(
            shared_secret,
            recipient,
        )));
    }

    unconstrained fn process_message(
        registry_address: AztecAddress,
        recipient: AztecAddress,
        msg_type_id: u64,
        msg_content: BoundedVec<Field, MAX_MESSAGE_CONTENT_LEN>,
    ) {
        process_interactive_handshake_message(
            registry_address,
            msg_type_id,
            0,
            msg_content,
            resolved_tx(),
            recipient,
        );
    }

    unconstrained fn resolved_tx() -> ResolvedTx {
        let anchor_block_header = UtilityContext::new().block_header();
        ResolvedTx {
            tx_hash: 1,
            unique_note_hashes_in_tx: BoundedVec::new(),
            first_nullifier_in_tx: 2,
            block_number: anchor_block_header.block_number(),
            block_hash: anchor_block_header.hash(),
        }
    }

    // An interactive handshake message is not a note message, so processing it computes no note hashes or nullifiers.
    unconstrained fn no_note_hash(
        _packed_note: BoundedVec<Field, MAX_NOTE_PACKED_LEN>,
        _owner: AztecAddress,
        _storage_slot: Field,
        _note_type_id: Field,
        _contract_address: AztecAddress,
        _randomness: Field,
    ) -> Option<Field> {
        Option::none()
    }

    unconstrained fn no_note_nullifier(
        _unique_note_hash: Field,
        _packed_note: BoundedVec<Field, MAX_NOTE_PACKED_LEN>,
        _owner: AztecAddress,
        _storage_slot: Field,
        _note_type_id: Field,
        _contract_address: AztecAddress,
        _randomness: Field,
    ) -> Option<Field> {
        Option::none()
    }

    #[test]
    unconstrained fn emitted_message_has_the_tag_of_a_message_the_recipient_sends_themselves() {
        let (env, registry_address, recipient) = setup();

        env.private_context_at(registry_address, |context| {
            emit_message(context, recipient);

            // Emits a dummy message from the recipient to themselves with the recipient tsk derivation, at the same
            // index, to check that both logs have the same tag.
            let _ = OracleMock::mock("aztec_prv_getNextTaggingIndex").returns(INDEX);
            do_private_message_delivery(
                context,
                || [0],
                Option::none(),
                recipient,
                MessageDelivery::onchain_unconstrained().with_sender(recipient).via_recipient_tsk_secret(),
            );

            let logs = (*context).finish().private_logs;
            assert_eq(logs.length, 2);
            assert_eq(logs.array[0].inner.log.fields[0], logs.array[1].inner.log.fields[0]);
        });
    }

    #[test]
    unconstrained fn emitted_message_records_the_handshake_when_processed() {
        let (env, registry_address, recipient) = setup();

        // TXE does not publish the private logs of a private context, so the recipient processes the emitted log as
        // their sync does once it finds it.
        let (message, messaging_secret) = env.private_context_at(registry_address, |context| {
            emit_message(context, recipient);
            emit_handshake_secret_nullifier(context, recipient, SHARED_SECRET);

            // The log holds the tag, the salt and the ciphertext.
            let log = (*context).finish().private_logs.array[0].inner.log;
            let message = EncryptedMessage { salt: log.fields[1], ciphertext: array::subarray(log.fields, 2) };
            (message, get_recipient_tsk_messaging_secret(recipient))
        });

        env.utility_context_at(registry_address, |_| {
            process_message_ciphertext(
                registry_address,
                no_note_hash,
                no_note_nullifier,
                Option::some(process_interactive_handshake_message),
                message,
                messaging_secret,
                resolved_tx(),
                recipient,
            );

            let handshakes = get_all_discovered_handshakes(registry_address, recipient);
            assert_eq(handshakes.len(), 1);
            assert_eq(
                handshakes.get(0),
                DiscoveredHandshake {
                    handshake_secret: compute_interactive_handshake_secret(SHARED_SECRET, recipient),
                    details: HandshakeDetails::interactive(),
                },
            );
        });
    }

    #[test]
    unconstrained fn emit_bounds_the_transaction_expiration() {
        let (env, registry_address, recipient) = setup();

        env.private_context_at(registry_address, |context| {
            let expiration_timestamp = context.get_anchor_block_header().timestamp() + 1;
            InteractiveHandshakeMessage::new(recipient, SHARED_SECRET, INDEX, expiration_timestamp).emit(context);

            assert_eq((*context).finish().expiration_timestamp, expiration_timestamp);
        });
    }

    #[test]
    unconstrained fn emitting_a_random_message_does_not_change_the_transaction_expiration() {
        let (env, registry_address, _) = setup();

        env.private_context_at(registry_address, |context| {
            let expiration_timestamp = (*context).finish().expiration_timestamp;

            InteractiveHandshakeMessage::random().emit(context);

            assert_eq((*context).finish().expiration_timestamp, expiration_timestamp);
        });
    }

    #[test]
    unconstrained fn random_message_looks_like_a_real_one() {
        let (env, registry_address, recipient) = setup();

        env.private_context_at(registry_address, |context| {
            emit_message(context, recipient);
            InteractiveHandshakeMessage::random().emit(context);
            InteractiveHandshakeMessage::random().emit(context);

            let logs = (*context).finish().private_logs;
            assert_eq(logs.length, 3);
            for i in 1..logs.length {
                let log = logs.array[i].inner.log;
                assert_eq(log.length, logs.array[0].inner.log.length);
                // The field after the tag is the x-coordinate of a point in every message.
                assert(point_from_x_coord_and_sign(log.fields[1], true).is_some());
            }

            // A field that repeated across random messages would give them away.
            let log = logs.array[1].inner.log;
            let other_log = logs.array[2].inner.log;
            for i in 0..log.length {
                assert(log.fields[i] != other_log.fields[i]);
            }
        });
    }

    #[test]
    unconstrained fn records_a_stored_handshake() {
        let (env, registry_address, recipient) = setup();
        env.private_context_at(registry_address, |context| {
            emit_handshake_secret_nullifier(context, recipient, SHARED_SECRET)
        });

        env.utility_context_at(registry_address, |_| {
            process_message(
                registry_address,
                recipient,
                INTERACTIVE_HANDSHAKE_MSG_TYPE_ID,
                BoundedVec::from_array([SHARED_SECRET]),
            );

            let handshakes = get_all_discovered_handshakes(registry_address, recipient);
            assert_eq(handshakes.len(), 1);
            assert_eq(
                handshakes.get(0),
                DiscoveredHandshake {
                    handshake_secret: compute_interactive_handshake_secret(SHARED_SECRET, recipient),
                    details: HandshakeDetails::interactive(),
                },
            );
        });
    }

    #[test]
    unconstrained fn records_the_handshake_at_the_block_of_its_nullifier() {
        let (env, registry_address, recipient) = setup();
        env.private_context_at(registry_address, |context| {
            emit_handshake_secret_nullifier(context, recipient, SHARED_SECRET)
        });
        let nullifier_block = env.last_block_number();

        // The message's transaction, which `resolved_tx` places at the anchor block, is later than the nullifier's.
        env.mine_block();
        env.mine_block();

        let origin_block_number = env.utility_context_at(registry_address, |_| {
            process_message(
                registry_address,
                recipient,
                INTERACTIVE_HANDSHAKE_MSG_TYPE_ID,
                BoundedVec::from_array([SHARED_SECRET]),
            );

            let origins = origin_block_numbers(registry_address, recipient);
            assert_eq(origins.len(), 1);
            origins.get(0)
        });
        assert_eq(origin_block_number, nullifier_block);
    }

    #[test]
    unconstrained fn ignores_a_message_whose_handshake_was_not_stored() {
        let (env, registry_address, recipient) = setup();

        env.utility_context_at(registry_address, |_| {
            process_message(
                registry_address,
                recipient,
                INTERACTIVE_HANDSHAKE_MSG_TYPE_ID,
                BoundedVec::from_array([SHARED_SECRET]),
            );

            assert_eq(get_all_discovered_handshakes(registry_address, recipient).len(), 0);
        });
    }

    #[test]
    unconstrained fn ignores_a_message_whose_handshake_was_stored_with_another_recipient() {
        let (mut env, registry_address, recipient) = setup();
        let other_recipient = env.create_light_account();
        env.private_context_at(registry_address, |context| {
            emit_handshake_secret_nullifier(context, other_recipient, SHARED_SECRET)
        });

        env.utility_context_at(registry_address, |_| {
            process_message(
                registry_address,
                recipient,
                INTERACTIVE_HANDSHAKE_MSG_TYPE_ID,
                BoundedVec::from_array([SHARED_SECRET]),
            );

            assert_eq(get_all_discovered_handshakes(registry_address, recipient).len(), 0);
        });
    }

    #[test]
    unconstrained fn ignores_a_message_of_another_type() {
        let (env, registry_address, recipient) = setup();
        env.private_context_at(registry_address, |context| {
            emit_handshake_secret_nullifier(context, recipient, SHARED_SECRET)
        });

        env.utility_context_at(registry_address, |_| {
            process_message(
                registry_address,
                recipient,
                INTERACTIVE_HANDSHAKE_MSG_TYPE_ID + 1,
                BoundedVec::from_array([SHARED_SECRET]),
            );

            assert_eq(get_all_discovered_handshakes(registry_address, recipient).len(), 0);
        });
    }

    #[test]
    unconstrained fn ignores_an_empty_message() {
        let (env, registry_address, recipient) = setup();

        env.utility_context_at(registry_address, |_| {
            process_message(
                registry_address,
                recipient,
                INTERACTIVE_HANDSHAKE_MSG_TYPE_ID,
                BoundedVec::new(),
            );

            assert_eq(get_all_discovered_handshakes(registry_address, recipient).len(), 0);
        });
    }

    #[test]
    unconstrained fn ignores_a_message_with_extra_content() {
        let (env, registry_address, recipient) = setup();
        env.private_context_at(registry_address, |context| {
            emit_handshake_secret_nullifier(context, recipient, SHARED_SECRET)
        });

        env.utility_context_at(registry_address, |_| {
            process_message(
                registry_address,
                recipient,
                INTERACTIVE_HANDSHAKE_MSG_TYPE_ID,
                BoundedVec::from_array([SHARED_SECRET, 0]),
            );

            assert_eq(get_all_discovered_handshakes(registry_address, recipient).len(), 0);
        });
    }
}
