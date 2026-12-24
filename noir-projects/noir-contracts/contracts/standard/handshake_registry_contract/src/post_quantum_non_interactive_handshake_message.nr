use crate::sync::discovered_handshakes::{DiscoveredHandshake, record_discovered_handshake};
use aztec::{
    context::PrivateContext,
    ephemeral::EphemeralArray,
    keys::{
        ecdh_shared_secret::{
            AppSiloedEcdhSharedSecret, create_app_siloed_ecdh_shared_secret, get_app_siloed_ecdh_shared_secret,
        },
        ephemeral::generate_positive_ephemeral_key_pair,
        hybrid_shared_secret::{
            create_app_siloed_hybrid_shared_secret, HybridKeyShare, random_app_siloed_hybrid_shared_secret,
        },
        post_quantum::registry::get_post_quantum_public_key,
    },
    messages::{
        delivery::handshake::HandshakeDetails,
        masking::{mask_fields, unmask_fields},
        processing::log_retrieval_response::LogRetrievalResponse,
    },
    oracle::{hybrid_shared_secret::get_hybrid_shared_secret, random::random},
    protocol::{
        address::AztecAddress,
        constants::PRIVATE_LOG_CIPHERTEXT_LEN,
        hash::{compute_log_tag, poseidon2_hash},
        logging::warn_log_format,
        traits::{Packable, ToField},
    },
    utils::math::div_ceil,
};

/// Domain separator for the tags of the logs of [`PostQuantumNonInteractiveHandshakeMessage`]s.
global DOM_SEP__POST_QUANTUM_NON_INTERACTIVE_HANDSHAKE_LOG_TAG: u32 = 3574278114;

/// Number of masked key share fields in each log of a [`PostQuantumNonInteractiveHandshakeMessage`], whose first field
/// holds an x-coordinate.
global KEY_SHARE_FIELDS_PER_LOG: u32 = PRIVATE_LOG_CIPHERTEXT_LEN - 1;

/// Number of logs a [`PostQuantumNonInteractiveHandshakeMessage`] is emitted in.
pub(crate) global POST_QUANTUM_NON_INTERACTIVE_HANDSHAKE_MESSAGE_LOG_COUNT: u32 =
    div_ceil(<HybridKeyShare as Packable>::N, KEY_SHARE_FIELDS_PER_LOG);

/// The message from which a recipient discovers a post-quantum non-interactive handshake.
///
/// The sender creates it with [`create_post_quantum_non_interactive_handshake`] and emits it with
/// [`PostQuantumNonInteractiveHandshakeMessage::emit`] when they establish the handshake. It is the post-quantum
/// counterpart of
/// [`NonInteractiveHandshakeMessage`](crate::non_interactive_handshake_message::NonInteractiveHandshakeMessage), and
/// carries the [key share](aztec::keys::hybrid_shared_secret::HybridKeyShare) of the handshake's hybrid shared secret.
///
/// The key share does not fit in a single log, so the message is emitted in
/// [`POST_QUANTUM_NON_INTERACTIVE_HANDSHAKE_MESSAGE_LOG_COUNT`] logs. Their tags derive from the recipient's address
/// and each log's index in the message (see [`compute_post_quantum_non_interactive_handshake_log_tag`]), as the
/// recipient shares no secret with the sender yet from which to derive them.
///
/// ## Implementation Details
///
/// The first log starts with the x-coordinate of a masking key: an ephemeral public key whose ECDH shared secret with
/// the recipient masks the key share. The others start with a random x-coordinate, so that every log starts like those
/// of other messages. The rest of the logs hold the masked, packed [key share](HybridKeyShare), followed by random
/// fields that fill the last log, so that they look uniformly random to anyone other than the sender and the recipient.
///
/// Someone able to break the recipient's address key, for example with a quantum computer, can unmask the key share,
/// but cannot derive the KEM shared secret from it. They learn only that the logs are a post-quantum non-interactive
/// handshake with the recipient, which their tags already reveal to anyone who knows the recipient's address.
pub struct PostQuantumNonInteractiveHandshakeMessage {
    recipient: AztecAddress,
    payloads: [[Field; PRIVATE_LOG_CIPHERTEXT_LEN]; POST_QUANTUM_NON_INTERACTIVE_HANDSHAKE_MESSAGE_LOG_COUNT],
}

impl PostQuantumNonInteractiveHandshakeMessage {
    /// Creates the message that carries `key_share` to `recipient`, masked with `masking_secret`.
    unconstrained fn new(
        recipient: AztecAddress,
        masking_secret: AppSiloedEcdhSharedSecret,
        key_share: HybridKeyShare,
    ) -> Self {
        let masked_key_share = mask_fields(key_share.pack(), masking_secret.secret);

        let mut payloads = [[0; PRIVATE_LOG_CIPHERTEXT_LEN]; POST_QUANTUM_NON_INTERACTIVE_HANDSHAKE_MESSAGE_LOG_COUNT];
        for i in 0..payloads.len() {
            payloads[i][0] = if i == 0 {
                masking_secret.eph_pk.x
            } else {
                generate_positive_ephemeral_key_pair().1.x
            };
            for j in 0..KEY_SHARE_FIELDS_PER_LOG {
                let index = i * KEY_SHARE_FIELDS_PER_LOG + j;
                payloads[i][1 + j] = if index < (<HybridKeyShare as Packable>::N) {
                    masked_key_share[index]
                } else {
                    random()
                };
            }
        }

        Self { recipient, payloads }
    }

    /// Emits the message in private logs.
    pub fn emit(self, context: &mut PrivateContext) {
        for i in 0..self.payloads.len() {
            context.emit_private_log_unsafe(
                compute_post_quantum_non_interactive_handshake_log_tag(self.recipient, i),
                BoundedVec::from_array(self.payloads[i]),
            );
        }
    }
}

/// Creates a post-quantum non-interactive handshake with `recipient`.
///
/// Returns the message the recipient discovers it from and its handshake secret. `contract_address` is the address of
/// the contract that emits the message.
///
/// If `recipient` is not a valid address, or its post-quantum public key is not valid, the handshake secret is random.
///
/// ## Panics
///
/// If `recipient` is a valid address that has not registered a post-quantum public key.
pub(crate) unconstrained fn create_post_quantum_non_interactive_handshake(
    recipient: AztecAddress,
    contract_address: AztecAddress,
) -> (PostQuantumNonInteractiveHandshakeMessage, Field) {
    let masking_secret = create_app_siloed_ecdh_shared_secret(recipient, contract_address);
    let hybrid_shared_secret = if recipient.is_valid() {
        let post_quantum_public_key = get_post_quantum_public_key(recipient).expect(
            f"a post-quantum handshake was requested, but {recipient} has not registered a post-quantum public key",
        );
        create_app_siloed_hybrid_shared_secret(recipient, post_quantum_public_key, contract_address)
    } else {
        // An invalid address cannot have registered a post-quantum public key. Unlike a valid address without one, it
        // gets a random secret instead of failing, for the same reason that Aztec.nr delivers messages to an invalid
        // address with a random secret.
        warn_log_format(
            "Using a random secret for a post-quantum non-interactive handshake with {0}, as its address is invalid",
            [recipient.to_field()],
        );
        random_app_siloed_hybrid_shared_secret()
    };

    (
        PostQuantumNonInteractiveHandshakeMessage::new(recipient, masking_secret, hybrid_shared_secret.key_share),
        hybrid_shared_secret.secret,
    )
}

/// Computes the tag of the log at `index` of the [`PostQuantumNonInteractiveHandshakeMessage`]s to `recipient`.
pub(crate) fn compute_post_quantum_non_interactive_handshake_log_tag(recipient: AztecAddress, index: u32) -> Field {
    compute_log_tag(
        poseidon2_hash([recipient.to_field(), index as Field]),
        DOM_SEP__POST_QUANTUM_NON_INTERACTIVE_HANDSHAKE_LOG_TAG,
    )
}

/// Records `recipient`'s handshake of each [`PostQuantumNonInteractiveHandshakeMessage`] among `logs`, as originating
/// at the block that included it.
///
/// `logs` has one array per log of a message: `logs[i]` holds every log to `recipient` under the tag of log `i`, in
/// the order [`get_logs_by_tag`](aztec::oracle::message_processing::get_logs_by_tag) returns them. The logs of the
/// `k`-th message are therefore `logs[0].get(k)`, `logs[1].get(k)` and so on. Malformed messages are skipped.
/// `contract_address` is the address of the contract that emitted the messages.
pub(crate) unconstrained fn process_post_quantum_non_interactive_handshake_messages(
    recipient: AztecAddress,
    contract_address: AztecAddress,
    logs: [EphemeralArray<LogRetrievalResponse>; POST_QUANTUM_NON_INTERACTIVE_HANDSHAKE_MESSAGE_LOG_COUNT],
) {
    // The handshake message is itself unconstrained, but its shape is not. We only process valid tags (due to kernel
    // app-siloing of logs), and the computation and emission of said tags is constrained. A malicious sender therefore
    // cannot cause processing of logs below to fail.

    let message_count = logs[0].len();
    for i in 1..logs.len() {
        let count = logs[i].len();
        assert(
            count == message_count,
            f"The post-quantum non-interactive handshake messages to {recipient} have {message_count} logs under the tag of log 0, but {count} under the tag of log {i}",
        );
    }

    for k in 0..message_count {
        // message_logs holds the three logs that make up a single message
        let message_logs = logs.map(|logs_of_tag| logs_of_tag.get(k));
        let tx_hash = message_logs[0].tx_hash;
        for i in 1..message_logs.len() {
            let log_tx_hash = message_logs[i].tx_hash;
            assert(
                log_tx_hash == tx_hash,
                f"Log {i} of a post-quantum non-interactive handshake message to {recipient} is of tx {log_tx_hash}, but log 0 of tx {tx_hash}",
            );
        }

        let handshake_secret =
            get_post_quantum_non_interactive_handshake_secret(recipient, contract_address, message_logs);
        if handshake_secret.is_some() {
            record_discovered_handshake(
                contract_address,
                recipient,
                DiscoveredHandshake {
                    handshake_secret: handshake_secret.unwrap(),
                    details: HandshakeDetails::post_quantum_non_interactive(),
                },
                message_logs[0].block_reference(),
            );
        }
    }
}

/// Returns `recipient`'s handshake secret of the [`PostQuantumNonInteractiveHandshakeMessage`] whose logs are `logs`,
/// or `None` if it is malformed.
unconstrained fn get_post_quantum_non_interactive_handshake_secret(
    recipient: AztecAddress,
    contract_address: AztecAddress,
    logs: [LogRetrievalResponse; POST_QUANTUM_NON_INTERACTIVE_HANDSHAKE_MESSAGE_LOG_COUNT],
) -> Option<Field> {
    // Because the content of the logs is unconstrained, we must accept invalid input and not panic, as that would allow
    // a malicious sender to cause for the recipient's sync process to fail.

    let mut masked_key_share = [0; <HybridKeyShare as Packable>::N];
    for i in 0..logs.len() {
        for j in 0..KEY_SHARE_FIELDS_PER_LOG {
            let index = i * KEY_SHARE_FIELDS_PER_LOG + j;
            if index < (<HybridKeyShare as Packable>::N) {
                masked_key_share[index] = logs[i].log_payload.get(1 + j);
            }
        }
    }

    let handshake_secret = get_app_siloed_ecdh_shared_secret(recipient, logs[0].log_payload.get(0), contract_address)
        .map(|masking_secret| HybridKeyShare::unpack(unmask_fields(masked_key_share, masking_secret)))
        .and_then(|key_share| get_hybrid_shared_secret(recipient, key_share, contract_address));
    if handshake_secret.is_none() {
        warn_log_format(
            "Ignoring post-quantum non-interactive handshake message of tx {0} whose first log has unsiloed tag {1}: cannot derive a hybrid shared secret for {2} from its masked key share",
            [
                logs[0].tx_hash,
                compute_post_quantum_non_interactive_handshake_log_tag(recipient, 0),
                recipient.to_field(),
            ],
        );
    }
    handshake_secret
}

mod test {
    use crate::handshake_secret::test::derived;
    use crate::sync::discovered_handshakes::{DiscoveredHandshake, get_all_discovered_handshakes, origin_block_numbers};
    use super::{
        create_post_quantum_non_interactive_handshake, DOM_SEP__POST_QUANTUM_NON_INTERACTIVE_HANDSHAKE_LOG_TAG,
        KEY_SHARE_FIELDS_PER_LOG, POST_QUANTUM_NON_INTERACTIVE_HANDSHAKE_MESSAGE_LOG_COUNT,
        PostQuantumNonInteractiveHandshakeMessage, process_post_quantum_non_interactive_handshake_messages,
    };
    use aztec::{
        ephemeral::EphemeralArray,
        keys::{
            ecdh_shared_secret::create_app_siloed_ecdh_shared_secret,
            hybrid_shared_secret::{create_app_siloed_hybrid_shared_secret, HybridKeyShare},
        },
        messages::{delivery::handshake::HandshakeDetails, processing::log_retrieval_response::LogRetrievalResponse},
        oracle::block_reference::BlockReference,
        protocol::{address::AztecAddress, constants::PRIVATE_LOG_CIPHERTEXT_LEN, traits::{FromField, Packable}},
        test::helpers::{
            post_quantum::{make_invalid_p521_public_key, register_post_quantum_public_key},
            test_environment::TestEnvironment,
            txe_oracles::derive_post_quantum_public_key,
        },
        utils::{math::TWO_POW_248, point::point_from_x_coord_and_sign},
    };

    global TX_HASH: Field = 1;
    global OTHER_TX_HASH: Field = 2;

    /// A log of a message, and the transaction it is emitted in.
    struct EmittedLog {
        message: PostQuantumNonInteractiveHandshakeMessage,
        index: u32,
        tx_hash: Field,
    }

    impl EmittedLog {
        fn new(message: PostQuantumNonInteractiveHandshakeMessage, index: u32, tx_hash: Field) -> Self {
            Self { message, index, tx_hash }
        }

        /// The log as the node returns it.
        fn retrieved(self) -> LogRetrievalResponse {
            LogRetrievalResponse {
                log_payload: BoundedVec::from_array(self.message.payloads[self.index]),
                tx_hash: self.tx_hash,
                unique_note_hashes_in_tx: BoundedVec::new(),
                first_nullifier_in_tx: self.tx_hash,
                block_number: block_of(self.tx_hash).block_number,
                block_timestamp: 1,
                block_hash: block_of(self.tx_hash).block_hash,
            }
        }
    }

    /// The block that includes `tx_hash`, a different one for each transaction.
    fn block_of(tx_hash: Field) -> BlockReference {
        BlockReference { block_number: tx_hash as u32, block_hash: tx_hash }
    }

    /// Every log of `message`, emitted in `tx_hash`.
    fn every_log_of(
        message: PostQuantumNonInteractiveHandshakeMessage,
        tx_hash: Field,
    ) -> [EmittedLog; POST_QUANTUM_NON_INTERACTIVE_HANDSHAKE_MESSAGE_LOG_COUNT] {
        let mut logs = [EmittedLog::new(message, 0, tx_hash); POST_QUANTUM_NON_INTERACTIVE_HANDSHAKE_MESSAGE_LOG_COUNT];
        for i in 0..logs.len() {
            logs[i] = EmittedLog::new(message, i, tx_hash);
        }
        logs
    }

    unconstrained fn setup() -> (TestEnvironment, AztecAddress, AztecAddress) {
        let mut env = TestEnvironment::new();
        let recipient = env.create_light_account();
        let registry_address = env.deploy("HandshakeRegistry").without_initializer();
        register_post_quantum_public_key(env, recipient, derive_post_quantum_public_key(recipient));
        (env, registry_address, recipient)
    }

    /// Creates the message and the handshake secret of a post-quantum non-interactive handshake with `recipient`.
    unconstrained fn create_handshake(
        env: TestEnvironment,
        registry_address: AztecAddress,
        recipient: AztecAddress,
    ) -> (PostQuantumNonInteractiveHandshakeMessage, Field) {
        env.utility_context_at(registry_address, |_| {
            create_post_quantum_non_interactive_handshake(recipient, registry_address)
        })
    }

    /// Processes the messages whose logs the node returns as `logs`, each under the tag of its index, in the order of
    /// `logs`, and returns the handshakes `recipient` discovered, each with the number of the block it originates at.
    unconstrained fn discover<let N: u32>(
        env: TestEnvironment,
        registry_address: AztecAddress,
        recipient: AztecAddress,
        logs: [EmittedLog; N],
    ) -> BoundedVec<(DiscoveredHandshake, u32), N> {
        env.utility_context_at(registry_address, |_| {
            let logs_by_tag =
                [0; POST_QUANTUM_NON_INTERACTIVE_HANDSHAKE_MESSAGE_LOG_COUNT].map(|_| EphemeralArray::empty());
            for log in logs {
                logs_by_tag[log.index].push(log.retrieved());
            }
            process_post_quantum_non_interactive_handshake_messages(recipient, registry_address, logs_by_tag);

            let handshakes = get_all_discovered_handshakes(registry_address, recipient);
            let block_numbers = origin_block_numbers(registry_address, recipient);
            let mut discovered = BoundedVec::new();
            for i in 0..handshakes.len() {
                discovered.push((handshakes.get(i), block_numbers.get(i)));
            }
            discovered
        })
    }

    /// The handshake discovered from a message with `handshake_secret`, emitted in `tx_hash`, with the number of the
    /// block it originates at.
    fn discovered_handshake(handshake_secret: Field, tx_hash: Field) -> (DiscoveredHandshake, u32) {
        (
            DiscoveredHandshake { handshake_secret, details: HandshakeDetails::post_quantum_non_interactive() },
            block_of(tx_hash).block_number,
        )
    }

    #[test]
    unconstrained fn every_log_starts_with_an_x_coordinate() {
        let (env, registry_address, recipient) = setup();
        let (message, _) = create_handshake(env, registry_address, recipient);

        for i in 0..message.payloads.len() {
            assert(point_from_x_coord_and_sign(message.payloads[i][0], true).is_some());
        }
    }

    #[test]
    unconstrained fn a_handshake_with_an_invalid_address_gets_a_random_secret_and_a_message_like_any_other() {
        let (env, registry_address, _) = setup();
        // x = 3 is a non-residue for this curve, resulting in an invalid address
        let invalid_recipient = AztecAddress::from_field(3);

        let (message, handshake_secret) = create_handshake(env, registry_address, invalid_recipient);
        let (_, other_handshake_secret) = create_handshake(env, registry_address, invalid_recipient);

        assert(handshake_secret != other_handshake_secret);
        for i in 0..message.payloads.len() {
            assert(point_from_x_coord_and_sign(message.payloads[i][0], true).is_some());
        }
    }

    /// Padding that repeated across messages would set their last logs apart from those of other messages.
    #[test]
    unconstrained fn the_last_log_is_padded_with_fields_that_differ_between_messages() {
        let (env, registry_address, recipient) = setup();
        let (message, _) = create_handshake(env, registry_address, recipient);
        let (other_message, _) = create_handshake(env, registry_address, recipient);

        let last_log = POST_QUANTUM_NON_INTERACTIVE_HANDSHAKE_MESSAGE_LOG_COUNT - 1;
        let first_padding_field = 1 + <HybridKeyShare as Packable>::N - last_log * KEY_SHARE_FIELDS_PER_LOG;
        for j in first_padding_field..PRIVATE_LOG_CIPHERTEXT_LEN {
            assert(other_message.payloads[last_log][j] != message.payloads[last_log][j]);
        }
    }

    #[test]
    unconstrained fn the_recipient_derives_the_handshake_secret_from_the_logs_of_a_message() {
        let (env, registry_address, recipient) = setup();
        let (message, handshake_secret) = create_handshake(env, registry_address, recipient);

        assert_eq(
            discover(
                env,
                registry_address,
                recipient,
                every_log_of(message, TX_HASH),
            ),
            BoundedVec::from_array([discovered_handshake(handshake_secret, TX_HASH)]),
        );
    }

    #[test]
    unconstrained fn logs_at_the_same_position_under_each_tag_are_paired() {
        let (env, registry_address, recipient) = setup();
        let (first, first_secret) = create_handshake(env, registry_address, recipient);
        let (second, second_secret) = create_handshake(env, registry_address, recipient);
        let (third, third_secret) = create_handshake(env, registry_address, recipient);

        let logs = every_log_of(first, TX_HASH).concat(every_log_of(second, TX_HASH)).concat(every_log_of(
            third,
            OTHER_TX_HASH,
        ));
        let discovered = discover(env, registry_address, recipient, logs);
        assert_eq(discovered.len(), 3);
        assert(discovered.any(|handshake| handshake == discovered_handshake(first_secret, TX_HASH)));
        assert(discovered.any(|handshake| handshake == discovered_handshake(second_secret, TX_HASH)));
        assert(discovered.any(|handshake| handshake == discovered_handshake(third_secret, OTHER_TX_HASH)));
    }

    #[test]
    unconstrained fn a_message_whose_p521_ephemeral_public_key_does_not_unmask_to_31_byte_fields_is_not_decoded() {
        let (env, registry_address, recipient) = setup();
        let (mut message, _) = create_handshake(env, registry_address, recipient);
        // The first masked field is the first field of the P-521 ephemeral public key. It unmasked to a value below
        // 2^248, so it now unmasks to one of at least p - 2^248.
        message.payloads[0][1] -= TWO_POW_248;

        assert_eq(
            discover(
                env,
                registry_address,
                recipient,
                every_log_of(message, TX_HASH),
            )
                .len(),
            0,
        );
    }

    #[test]
    unconstrained fn a_message_whose_p521_ephemeral_public_key_is_not_a_point_is_not_decoded() {
        let (env, registry_address, recipient) = setup();
        let post_quantum_public_key = derive_post_quantum_public_key(recipient);
        let message = env.utility_context_at(registry_address, |_| {
            let mut key_share =
                create_app_siloed_hybrid_shared_secret(recipient, post_quantum_public_key, registry_address).key_share;
            key_share.eph_pk = make_invalid_p521_public_key();
            PostQuantumNonInteractiveHandshakeMessage::new(
                recipient,
                create_app_siloed_ecdh_shared_secret(recipient, registry_address),
                key_share,
            )
        });

        assert_eq(
            discover(
                env,
                registry_address,
                recipient,
                every_log_of(message, TX_HASH),
            )
                .len(),
            0,
        );
    }

    #[test]
    unconstrained fn a_message_whose_kem_ciphertext_does_not_unmask_to_31_byte_fields_is_not_decoded() {
        let (env, registry_address, recipient) = setup();
        let (mut message, _) = create_handshake(env, registry_address, recipient);
        // This masked field is a field of the KEM ciphertext. It unmasked to a value below 2^248, so it now unmasks to
        // one of at least p - 2^248.
        message.payloads[1][1] -= TWO_POW_248;

        assert_eq(
            discover(
                env,
                registry_address,
                recipient,
                every_log_of(message, TX_HASH),
            )
                .len(),
            0,
        );
    }

    #[test]
    unconstrained fn messages_whose_logs_are_out_of_order_are_not_decoded() {
        let (env, registry_address, recipient) = setup();
        let (first, _) = create_handshake(env, registry_address, recipient);
        let (second, _) = create_handshake(env, registry_address, recipient);

        // Under the tag of the second log, the second message's log comes first.
        let logs = [
            EmittedLog::new(first, 0, TX_HASH),
            EmittedLog::new(second, 0, TX_HASH),
            EmittedLog::new(second, 1, TX_HASH),
            EmittedLog::new(first, 1, TX_HASH),
            EmittedLog::new(first, 2, TX_HASH),
            EmittedLog::new(second, 2, TX_HASH),
        ];
        assert_eq(discover(env, registry_address, recipient, logs).len(), 0);
    }

    #[test(should_fail_with = "logs under the tag of log 0, but 1 under the tag of log 2")]
    unconstrained fn decoding_fails_when_the_tags_have_different_numbers_of_logs() {
        let (env, registry_address, recipient) = setup();
        let (first, _) = create_handshake(env, registry_address, recipient);
        let (second, _) = create_handshake(env, registry_address, recipient);

        let logs = every_log_of(first, TX_HASH).concat([
            EmittedLog::new(second, 0, TX_HASH),
            EmittedLog::new(second, 1, TX_HASH),
        ]);
        let _ = discover(env, registry_address, recipient, logs);
    }

    #[test(should_fail_with = "is of tx 0x02, but log 0 of tx 0x01")]
    unconstrained fn decoding_fails_when_the_logs_at_one_position_are_of_different_transactions() {
        let (env, registry_address, recipient) = setup();
        let (message, _) = create_handshake(env, registry_address, recipient);

        let logs = [
            EmittedLog::new(message, 0, TX_HASH),
            EmittedLog::new(message, 1, OTHER_TX_HASH),
            EmittedLog::new(message, 2, OTHER_TX_HASH),
        ];
        let _ = discover(env, registry_address, recipient, logs);
    }

    #[test]
    unconstrained fn a_message_with_an_invalid_masking_key_is_not_decoded() {
        let (env, registry_address, recipient) = setup();
        let (mut message, _) = create_handshake(env, registry_address, recipient);
        // x = 3 is a non-residue for the curve, so it is the x-coordinate of no point.
        message.payloads[0][0] = 3;

        assert_eq(
            discover(
                env,
                registry_address,
                recipient,
                every_log_of(message, TX_HASH),
            )
                .len(),
            0,
        );
    }

    #[test]
    unconstrained fn a_malformed_message_does_not_keep_the_next_one_from_being_decoded() {
        let (env, registry_address, recipient) = setup();
        let (mut malformed, _) = create_handshake(env, registry_address, recipient);
        malformed.payloads[0][0] = 3;
        let (message, handshake_secret) = create_handshake(env, registry_address, recipient);

        let logs = every_log_of(malformed, TX_HASH).concat(every_log_of(message, OTHER_TX_HASH));
        assert_eq(
            discover(env, registry_address, recipient, logs),
            BoundedVec::from_array([discovered_handshake(handshake_secret, OTHER_TX_HASH)]),
        );
    }

    #[test]
    unconstrained fn a_message_to_another_recipient_is_not_decoded() {
        let (mut env, registry_address, recipient) = setup();
        let other_recipient = env.create_light_account();
        let (message, _) = create_handshake(env, registry_address, recipient);

        assert_eq(
            discover(
                env,
                registry_address,
                other_recipient,
                every_log_of(message, TX_HASH),
            )
                .len(),
            0,
        );
    }

    #[test]
    fn domain_separators_are_derived_from_their_names() {
        assert_eq(
            DOM_SEP__POST_QUANTUM_NON_INTERACTIVE_HANDSHAKE_LOG_TAG,
            derived("post_quantum_non_interactive_handshake_log_tag"),
        );
    }
}
