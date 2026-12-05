use crate::sync::discovered_handshakes::record_discovered_handshake;
use aztec::{
    context::PrivateContext,
    messages::{
        delivery::{
            handshake::DiscoveredHandshake, messaging_secret_derivation::get_recipient_tsk_messaging_secret,
            raw_tag_from_secret_and_index, unconstrained_log_tag_from_raw_tag,
        },
        encoding::{encode_message, MAX_MESSAGE_CONTENT_LEN, MESSAGE_CIPHERTEXT_LEN},
        encryption::aes128,
        msg_type::custom_msg_type_id,
        processing::ResolvedTx,
    },
    oracle::block_reference::BlockReference,
    protocol::{address::AztecAddress, logging::warn_log_format, traits::{Deserialize, Serialize}},
    utils::point::point_from_x_coord_and_sign,
};

/// Message type of [`InteractiveHandshakeMessage`]. Its content is the x-coordinate of the handshake's ephemeral
/// public key.
global INTERACTIVE_HANDSHAKE_MSG_TYPE_ID: u64 = custom_msg_type_id(0);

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
    raw_tag: Field,
    ciphertext: [Field; MESSAGE_CIPHERTEXT_LEN],
}

impl InteractiveHandshakeMessage {
    /// Creates the message from which `recipient` discovers the interactive handshake with ephemeral public key
    /// `eph_pk_x`.
    ///
    /// `index` and `expiration_timestamp` must come from a tagging index reservation that `recipient`'s wallet made in
    /// PXE for this contract.
    ///
    /// ## Privacy
    ///
    /// The message is safe to hand to the sender for them to publicly distribute: its ciphertext is encrypted with, and
    /// its raw tag derived from, a messaging secret that only `recipient` can compute, so neither reveals anything to
    /// anyone else (including an attacker with a quantum computer). Each index must be used for a single message,
    /// however: messages that share one have the same tag, so anyone could tell that they share a recipient.
    ///
    /// ## Panics
    ///
    /// If PXE does not hold `recipient`'s keys or `recipient` is not in the execution's scopes.
    pub unconstrained fn new(recipient: AztecAddress, eph_pk_x: Field, index: u32, expiration_timestamp: u64) -> Self {
        let secret = get_recipient_tsk_messaging_secret(recipient);
        Self {
            expiration_timestamp,
            raw_tag: raw_tag_from_secret_and_index(secret, index),
            ciphertext: aes128::encrypt_with_messaging_secret(
                encode_message(INTERACTIVE_HANDSHAKE_MSG_TYPE_ID, 0, [eph_pk_x]),
                secret,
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
            BoundedVec::from_array(self.ciphertext),
        );
    }
}

/// Records the handshake of an [`InteractiveHandshakeMessage`].
///
/// This is the registry's [`CustomMessageHandler`](aztec::messages::discovery::CustomMessageHandler). Messages that are
/// not valid interactive handshake messages are ignored, since anyone can send one.
pub(crate) unconstrained fn process_interactive_handshake_message(
    contract_address: AztecAddress,
    msg_type_id: u64,
    _msg_metadata: u64,
    msg_content: BoundedVec<Field, MAX_MESSAGE_CONTENT_LEN>,
    resolved_tx: ResolvedTx,
    recipient: AztecAddress,
) {
    if msg_type_id == INTERACTIVE_HANDSHAKE_MSG_TYPE_ID {
        // TODO(F-1002): check that `recipient` signed the handshake. Anyone can send this message, for example
        // offchain, so this may record a handshake that `recipient` did not sign.
        let handshake = decode_handshake(msg_content);
        if handshake.is_some() {
            record_discovered_handshake(
                contract_address,
                recipient,
                handshake.unwrap(),
                BlockReference { block_number: resolved_tx.block_number, block_hash: resolved_tx.block_hash },
            );
        } else {
            warn_log_format(
                "Ignoring interactive handshake message from tx {0}: its content is not a valid ephemeral public key",
                [resolved_tx.tx_hash],
            );
        }
    } else {
        warn_log_format(
            "Ignoring message of unknown type {0} from tx {1}",
            [msg_type_id as Field, resolved_tx.tx_hash],
        );
    }
}

unconstrained fn decode_handshake(
    msg_content: BoundedVec<Field, MAX_MESSAGE_CONTENT_LEN>,
) -> Option<DiscoveredHandshake> {
    if msg_content.len() == 1 {
        // The y-coordinate is always positive, as the registry generates its ephemeral keys that way.
        point_from_x_coord_and_sign(msg_content.get(0), true).map(|eph_pk| DiscoveredHandshake { eph_pk })
    } else {
        Option::none()
    }
}

mod test {
    use crate::{
        interactive_handshake_message::{
            INTERACTIVE_HANDSHAKE_MSG_TYPE_ID, InteractiveHandshakeMessage, process_interactive_handshake_message,
        },
        sync::discovered_handshakes::get_all_discovered_handshakes,
    };
    use aztec::{
        context::{PrivateContext, UtilityContext},
        messages::{
            delivery::{
                do_private_message_delivery, MessageDelivery,
                messaging_secret_derivation::get_recipient_tsk_messaging_secret,
            },
            discovery::process_message::process_message_ciphertext,
            encoding::{MAX_MESSAGE_CONTENT_LEN, MESSAGE_CIPHERTEXT_LEN},
            logs::note::MAX_NOTE_PACKED_LEN,
            processing::ResolvedTx,
        },
        protocol::{address::AztecAddress, traits::Hash},
        test::helpers::test_environment::TestEnvironment,
        utils::point::point_from_x_coord,
    };
    use std::test::OracleMock;

    /// The x-coordinate of a point on the curve.
    global EPH_PK_X: Field = 1;
    /// There is no point on the curve with this x-coordinate.
    global INVALID_EPH_PK_X: Field = 3;
    global INDEX: u32 = 5;

    unconstrained fn setup() -> (TestEnvironment, AztecAddress, AztecAddress) {
        let mut env = TestEnvironment::new();
        let recipient = env.create_light_account();
        let registry_address = env.deploy("HandshakeRegistry").without_initializer();
        (env, registry_address, recipient)
    }

    unconstrained fn emit_message(context: &mut PrivateContext, recipient: AztecAddress) {
        let expiration_timestamp = context.get_anchor_block_header().timestamp() + 1;
        InteractiveHandshakeMessage::new(recipient, EPH_PK_X, INDEX, expiration_timestamp).emit(context);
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
        let (ciphertext, messaging_secret) = env.private_context_at(registry_address, |context| {
            emit_message(context, recipient);

            let log = (*context).finish().private_logs.array[0].inner.log;
            let mut ciphertext: BoundedVec<Field, MESSAGE_CIPHERTEXT_LEN> = BoundedVec::new();
            for i in 1..log.length {
                ciphertext.push(log.fields[i]);
            }
            (ciphertext, get_recipient_tsk_messaging_secret(recipient))
        });

        env.utility_context_at(registry_address, |_| {
            process_message_ciphertext(
                registry_address,
                no_note_hash,
                no_note_nullifier,
                Option::some(process_interactive_handshake_message),
                ciphertext,
                Option::some(messaging_secret),
                resolved_tx(),
                recipient,
            );

            let handshakes = get_all_discovered_handshakes(registry_address, recipient);
            assert_eq(handshakes.len(), 1);
            assert_eq(handshakes.get(0).eph_pk.x, EPH_PK_X);
        });
    }

    #[test]
    unconstrained fn emit_bounds_the_transaction_expiration() {
        let (env, registry_address, recipient) = setup();

        env.private_context_at(registry_address, |context| {
            let expiration_timestamp = context.get_anchor_block_header().timestamp() + 1;
            InteractiveHandshakeMessage::new(recipient, EPH_PK_X, INDEX, expiration_timestamp).emit(context);

            assert_eq((*context).finish().expiration_timestamp, expiration_timestamp);
        });
    }

    #[test]
    unconstrained fn records_the_handshake() {
        let (env, registry_address, recipient) = setup();

        env.utility_context_at(registry_address, |_| {
            process_message(
                registry_address,
                recipient,
                INTERACTIVE_HANDSHAKE_MSG_TYPE_ID,
                BoundedVec::from_array([EPH_PK_X]),
            );

            let handshakes = get_all_discovered_handshakes(registry_address, recipient);
            assert_eq(handshakes.len(), 1);
            assert_eq(handshakes.get(0).eph_pk.x, EPH_PK_X);
        });
    }

    #[test]
    unconstrained fn ignores_a_message_of_another_type() {
        let (env, registry_address, recipient) = setup();

        env.utility_context_at(registry_address, |_| {
            process_message(
                registry_address,
                recipient,
                INTERACTIVE_HANDSHAKE_MSG_TYPE_ID + 1,
                BoundedVec::from_array([EPH_PK_X]),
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

        env.utility_context_at(registry_address, |_| {
            process_message(
                registry_address,
                recipient,
                INTERACTIVE_HANDSHAKE_MSG_TYPE_ID,
                BoundedVec::from_array([EPH_PK_X, 0]),
            );

            assert_eq(get_all_discovered_handshakes(registry_address, recipient).len(), 0);
        });
    }

    #[test]
    unconstrained fn ignores_a_message_whose_ephemeral_key_is_not_on_the_curve() {
        let (env, registry_address, recipient) = setup();

        env.utility_context_at(registry_address, |_| {
            assert(point_from_x_coord(INVALID_EPH_PK_X).is_none());
            process_message(
                registry_address,
                recipient,
                INTERACTIVE_HANDSHAKE_MSG_TYPE_ID,
                BoundedVec::from_array([INVALID_EPH_PK_X]),
            );

            assert_eq(get_all_discovered_handshakes(registry_address, recipient).len(), 0);
        });
    }
}
