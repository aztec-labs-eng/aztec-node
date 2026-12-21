use crate::{
    context::UtilityContext,
    ephemeral::EphemeralArray,
    keys::hybrid_shared_secret::unmask_hybrid_key_share,
    messages::{
        delivery::messaging_secret_derivation::{compute_messaging_secret, MessagingSecretKind},
        encoding::MESSAGE_CIPHERTEXT_LEN,
        offchain_messages::{OFFCHAIN_MESSAGE_PAYLOAD_LEN, split_offchain_message_payload},
        processing::OffchainMessageWithTx,
    },
    oracle::{
        contract_sync::set_contract_sync_cache_invalid, hybrid_shared_secret::get_hybrid_shared_secret,
        tx_resolution::get_resolved_txs,
    },
    protocol::{address::AztecAddress, traits::{Deserialize, Serialize}},
    utils::array,
};

pub mod reception;
use reception::{MAX_ANCHOR_FUTURE_SKEW, OffchainReception};

/// A function that manages offchain-delivered messages for processing during sync.
///
/// Offchain messages are messages that are not broadcasted via onchain logs. They are instead delivered to the
/// recipient by calling the `offchain_receive` utility function (injected by the `#[aztec]` macro). Message transport
/// is the app's responsibility. Typical examples of transport methods are: messaging apps, email, QR codes, etc.
///
/// Once offchain messages are delivered to the recipient's private environment via `offchain_receive`, messages are
/// locally stored in a persistent inbox.
///
/// This function determines when each message in said inbox is ready for processing, when it can be safely disposed
/// of, etc.
///
/// The only current implementation of an [`OffchainInboxSync`] is [`sync_inbox`], which manages an inbox with
/// expiration and finality-based eviction and automatic transaction context resolution.
///
/// Custom implementations get the ciphertext and the messaging secret of each [`OffchainMessageWithTx`] they return
/// from the corresponding [`OffchainMessage`], with [`get_message_ciphertext`] and [`derive_hybrid_messaging_secret`].
pub type OffchainInboxSync = unconstrained fn(
/* contract_address */AztecAddress, /* scope */ AztecAddress) -> EphemeralArray<OffchainMessageWithTx>;

/// Delivers offchain messages to the given contract's offchain inbox for subsequent processing.
///
/// Offchain messages are transaction effects that are not broadcasted via onchain logs. Instead, the sender shares the
/// message to the recipient through an external channel (e.g. a URL accessible by the recipient). The recipient then
/// calls this function to hand the messages to the contract so they can be processed through the same mechanisms as
/// onchain messages.
///
/// Messages are processed when their originating transaction is found onchain (providing the context needed to
/// validate resulting notes and events).
///
/// Messages are eventually removed from the inbox: an unprocessed message once its TTL (`anchor_block_timestamp +
/// MAX_MSG_TTL`) elapses, and a processed message once the block its transaction was found in finalizes.
///
/// Processing order is not guaranteed.
pub unconstrained fn receive(contract_address: AztecAddress, messages: EphemeralArray<OffchainMessage>) {
    // Offchain reception facts are scoped to the recipient. Note that because offchain messages have no integrity or
    // authenticity checks it is not possible to verify that this is indeed the intended recipient. In this case we're
    // assuming a cooperative environment, which is on par with other offchain delivery expectations.
    //
    // The sender-supplied anchor timestamp is the one field we bound: a message claiming to originate implausibly far
    // in our future (see MAX_ANCHOR_FUTURE_SKEW) cannot be genuine, and accepting it would let a malicious anchor evade
    // the TTL-based inbox eviction. We reject such a batch by panicking instead of silently dropping the message, so
    // the calling wallet can react to it (e.g. surface the error or distrust the sender).
    let now = UtilityContext::new().timestamp();
    messages.for_each(|_, msg| {
        assert(
            msg.anchor_block_timestamp <= now + MAX_ANCHOR_FUTURE_SKEW,
            "offchain message anchor timestamp is implausibly far in the future",
        );

        // Payloads of `MESSAGE_CIPHERTEXT_LEN` fields are just a ciphertext. Contracts built with an Aztec.nr version
        // without hybrid encryption emit them, so there may be some in transit when one is upgraded.
        let len = msg.payload.len();
        assert(
            (len == OFFCHAIN_MESSAGE_PAYLOAD_LEN) | (len == MESSAGE_CIPHERTEXT_LEN),
            f"offchain message payload has {len} fields, but should have {OFFCHAIN_MESSAGE_PAYLOAD_LEN}, or {MESSAGE_CIPHERTEXT_LEN} without hybrid encryption",
        );
    });

    messages.for_each(|_, msg| OffchainReception::init(contract_address, msg));

    // Clear cache for message recipients so the next sync runs.
    messages.for_each(|_, msg| {
        let recipients: BoundedVec<_, 1> = BoundedVec::from_array([msg.recipient]);
        set_contract_sync_cache_invalid(contract_address, recipients);
    });
}

/// Returns offchain-delivered messages to process during sync.
pub unconstrained fn sync_inbox(
    contract_address: AztecAddress,
    scope: AztecAddress,
) -> EphemeralArray<OffchainMessageWithTx> {
    let active_receptions = OffchainReception::load_all(contract_address, scope);

    // Ask PXE to resolve each message's originating tx. We pass the tx hashes in reception order, so the resolved txs
    // come back aligned with the reception indices and can be matched back positionally.
    let resolved_txs = get_resolved_txs(active_receptions.map(|reception: OffchainReception| {
        reception.read_message().tx_hash.unwrap_or(0)
    }));

    let processable_messages: EphemeralArray<OffchainMessageWithTx> = EphemeralArray::empty();
    let now = UtilityContext::new().timestamp();

    active_receptions.for_each(|i, reception| {
        let maybe_message = reception.step(resolved_txs.get(i), now);
        if maybe_message.is_some() {
            processable_messages.push(maybe_message.unwrap());
        }
    });

    processable_messages
}

/// A message delivered via the `offchain_receive` utility function.
#[derive(Serialize, Deserialize)]
pub struct OffchainMessage {
    /// The message as it was emitted, with what its recipient needs in order to decrypt it.
    pub payload: BoundedVec<Field, OFFCHAIN_MESSAGE_PAYLOAD_LEN>,
    /// The intended recipient of the message.
    pub recipient: AztecAddress,
    /// The hash of the transaction that produced this message. `Option::none` indicates a tx-less message.
    pub tx_hash: Option<Field>,
    /// Anchor block timestamp at message emission.
    pub anchor_block_timestamp: u64,
}

/// Returns the ciphertext in `message`'s payload.
///
/// The payload must have one of the lengths that [`receive`] accepts.
pub unconstrained fn get_message_ciphertext(message: OffchainMessage) -> BoundedVec<Field, MESSAGE_CIPHERTEXT_LEN> {
    split_offchain_message_payload(message.payload).map_or_else(|| array::subbvec(message.payload, 0), |parts| {
        BoundedVec::from_array(parts.ciphertext)
    })
}

/// Derives the hybrid messaging secret of `message` for its recipient.
///
/// The message's ciphertext may be encrypted with this secret. `contract_address` must be the address of the calling
/// contract.
///
/// Returns `None` if the message does not carry what the secret is derived from, or carries malformed values, or if
/// PXE does not hold the recipient's keys.
pub unconstrained fn derive_hybrid_messaging_secret(
    message: OffchainMessage,
    contract_address: AztecAddress,
) -> Option<Field> {
    // TODO(F-1029): also derive a messaging secret for messages encrypted with an ECDH secret, so that recipients do
    // not need to fall back to decrypting offchain messages with their address keys.
    split_offchain_message_payload(message.payload).and_then(|parts| {
        unmask_hybrid_key_share(
            message.recipient,
            parts.eph_pk_x,
            parts.masked_kem_ciphertext,
            contract_address,
        )
            .and_then(|key_share| get_hybrid_shared_secret(message.recipient, key_share, contract_address))
            .map(|pre_messaging_secret| compute_messaging_secret(MessagingSecretKind::hybrid(), pre_messaging_secret))
    })
}

mod test {
    use crate::{
        ephemeral::EphemeralArray,
        keys::hybrid_shared_secret::create_app_siloed_hybrid_shared_secret,
        messages::{
            delivery::messaging_secret_derivation::{compute_messaging_secret, MessagingSecretKind},
            encoding::MESSAGE_CIPHERTEXT_LEN,
            offchain_messages::{
                deliver_offchain_message_with_ecdh_secret, deliver_offchain_message_with_hybrid_secret,
                OFFCHAIN_MESSAGE_PAYLOAD_LEN,
            },
        },
        oracle::random::random,
        protocol::{address::AztecAddress, constants::MAX_TX_LIFETIME},
        test::helpers::{test_environment::TestEnvironment, txe_oracles::derive_post_quantum_public_key},
    };
    use super::{OffchainMessage, receive, sync_inbox};
    use super::reception::{MAX_ANCHOR_FUTURE_SKEW, MAX_MSG_TTL, OffchainReception};

    /// The hash of a transaction that TXE resolves, which makes the messages that have it processable.
    global KNOWN_TX_HASH: Field = 1;

    unconstrained fn setup() -> (TestEnvironment, AztecAddress) {
        let mut env = TestEnvironment::new();
        let scope = env.create_light_account();
        (env, scope)
    }

    /// Creates an `OffchainMessage` with a dummy payload and the given scope as recipient.
    fn make_msg(recipient: AztecAddress, tx_hash: Option<Field>, anchor_block_timestamp: u64) -> OffchainMessage {
        OffchainMessage {
            payload: BoundedVec::from_array([0; OFFCHAIN_MESSAGE_PAYLOAD_LEN]),
            recipient,
            tx_hash,
            anchor_block_timestamp,
        }
    }

    /// Advances the TXE block timestamp by `offset` seconds and returns the resulting timestamp.
    unconstrained fn advance_by(env: TestEnvironment, offset: u64) -> u64 {
        env.advance_next_block_timestamp_by(offset);
        env.mine_block();
        env.last_block_timestamp()
    }

    #[test]
    unconstrained fn empty_inbox_returns_empty_result() {
        let (env, scope) = setup();
        env.utility_context(|context| {
            let address = context.this_address();
            let result = sync_inbox(address, scope);

            assert_eq(result.len(), 0);
            assert_eq(OffchainReception::load_all(address, scope).len(), 0);
        });
    }

    #[test]
    unconstrained fn multiple_messages_mixed_expiration() {
        let (env, scope) = setup();
        let anchor_ts = advance_by(env, 10);

        let expired_a_tx_hash = random();
        let survivor_tx_hash = random();

        let expired_a = make_msg(scope, Option::some(expired_a_tx_hash), 0);
        let survivor = make_msg(scope, Option::some(survivor_tx_hash), anchor_ts);
        let expired_b = make_msg(scope, Option::none(), 0);

        env.utility_context(|context| {
            let address = context.this_address();
            let msgs = EphemeralArray::empty();
            // Message 0: tx-bound, anchor=0 so it expires quickly.
            msgs.push(expired_a);
            // Message 1: tx-bound, anchor_ts is recent so it survives.
            msgs.push(survivor);
            // Message 2: tx-less, anchor=0 so it also expires.
            msgs.push(expired_b);
            receive(address, msgs);
        });

        // Advance past MAX_MSG_TTL for anchor=0, but not for anchor_ts.
        let _now = advance_by(env, MAX_MSG_TTL);

        env.utility_context(|context| {
            let address = context.this_address();
            let result = sync_inbox(address, scope);

            assert_eq(result.len(), 0); // all contexts are None
            assert(
                !OffchainReception::is_active(address, scope, expired_a),
                "expired tx-bound reception should be terminated",
            );
            assert(
                !OffchainReception::is_active(address, scope, expired_b),
                "expired tx-less reception should be terminated",
            );
            assert(OffchainReception::is_active(address, scope, survivor), "survivor reception should stay active");
            assert_eq(OffchainReception::load_all(address, scope).len(), 1);
        });
    }

    #[test]
    unconstrained fn accepts_messages_within_the_tolerated_future_skew() {
        let (env, scope) = setup();
        let now = advance_by(env, 10);

        // A present-dated anchor and a 24h-future one both fall within the tolerated skew. The latter models a genuine
        // message whose sender anchored ahead of our lagging PXE, and must still be accepted.
        let present = make_msg(scope, Option::some(random()), now);
        let lagged = make_msg(scope, Option::some(random()), now + MAX_TX_LIFETIME);

        env.utility_context(|context| {
            let address = context.this_address();
            receive(address, EphemeralArray::from_array([present, lagged]));

            assert(OffchainReception::is_active(address, scope, present));
            assert(OffchainReception::is_active(address, scope, lagged));
            assert_eq(OffchainReception::load_all(address, scope).len(), 2);
        });
    }

    #[test(should_fail_with = "offchain message anchor timestamp is implausibly far in the future")]
    unconstrained fn rejects_batch_with_implausible_future_anchor() {
        let (env, scope) = setup();
        let now = advance_by(env, 10);

        // Beyond `now + MAX_ANCHOR_FUTURE_SKEW`: our view would trail the tip by more than a tx lifetime, so this
        // cannot be genuine. Reception panics so the wallet can react rather than accept it.
        let too_future = make_msg(
            scope,
            Option::some(random()),
            now + MAX_ANCHOR_FUTURE_SKEW + 7200,
        );

        env.utility_context(|context| {
            receive(
                context.this_address(),
                EphemeralArray::from_array([too_future]),
            );
        });
    }

    /// Creates an `OffchainMessage` with a payload of `LEN` fields and the given scope as recipient.
    fn make_msg_with_payload_len<let LEN: u32>(recipient: AztecAddress) -> OffchainMessage {
        OffchainMessage {
            payload: BoundedVec::from_array([1; LEN]),
            recipient,
            tx_hash: Option::some(KNOWN_TX_HASH),
            anchor_block_timestamp: 0,
        }
    }

    #[test]
    unconstrained fn accepts_messages_with_and_without_a_kem_ciphertext() {
        let (env, scope) = setup();
        let with_kem_ciphertext = make_msg_with_payload_len::<OFFCHAIN_MESSAGE_PAYLOAD_LEN>(scope);
        let without_kem_ciphertext = make_msg_with_payload_len::<MESSAGE_CIPHERTEXT_LEN>(scope);

        env.utility_context(|context| {
            let address = context.this_address();
            receive(
                address,
                EphemeralArray::from_array([with_kem_ciphertext, without_kem_ciphertext]),
            );

            assert(OffchainReception::is_active(address, scope, with_kem_ciphertext));
            assert(OffchainReception::is_active(address, scope, without_kem_ciphertext));
        });
    }

    #[test(should_fail_with = "offchain message payload has 14 fields, but should have 52, or 15")]
    unconstrained fn rejects_a_payload_shorter_than_a_ciphertext() {
        let (env, scope) = setup();
        let msg = make_msg_with_payload_len::<MESSAGE_CIPHERTEXT_LEN - 1>(scope);

        env.utility_context(|context| { receive(context.this_address(), EphemeralArray::from_array([msg])); });
    }

    #[test(should_fail_with = "offchain message payload has 16 fields, but should have 52, or 15")]
    unconstrained fn rejects_a_payload_longer_than_a_ciphertext() {
        let (env, scope) = setup();
        let msg = make_msg_with_payload_len::<MESSAGE_CIPHERTEXT_LEN + 1>(scope);

        env.utility_context(|context| { receive(context.this_address(), EphemeralArray::from_array([msg])); });
    }

    #[test(should_fail_with = "offchain message payload has 51 fields, but should have 52, or 15")]
    unconstrained fn rejects_a_truncated_payload() {
        let (env, scope) = setup();
        let msg = make_msg_with_payload_len::<OFFCHAIN_MESSAGE_PAYLOAD_LEN - 1>(scope);

        env.utility_context(|context| { receive(context.this_address(), EphemeralArray::from_array([msg])); });
    }

    #[test]
    unconstrained fn syncs_a_message_with_its_ciphertext_and_messaging_secret() {
        let (env, scope) = setup();
        let ciphertext = [0; MESSAGE_CIPHERTEXT_LEN].mapi(|i, _| 100 + i as Field);
        let public_key = derive_post_quantum_public_key(scope);

        let hybrid_shared_secret = env.private_context(|context| {
            let hybrid_shared_secret =
                create_app_siloed_hybrid_shared_secret(scope, public_key, context.this_address());
            deliver_offchain_message_with_hybrid_secret(ciphertext, hybrid_shared_secret, scope);
            hybrid_shared_secret
        });
        let mut msg = env.offchain_messages().get(0);
        msg.tx_hash = Option::some(KNOWN_TX_HASH);

        env.utility_context(|context| {
            let address = context.this_address();
            receive(address, EphemeralArray::from_array([msg]));
            let result = sync_inbox(address, scope);

            assert_eq(result.len(), 1);
            assert_eq(result.get(0).message_ciphertext, BoundedVec::from_array(ciphertext));
            assert_eq(
                result.get(0).messaging_secret,
                Option::some(
                    compute_messaging_secret(MessagingSecretKind::hybrid(), hybrid_shared_secret.secret),
                ),
            );
        });
    }

    #[test]
    unconstrained fn syncs_a_message_with_an_ecdh_secret_with_its_ciphertext_without_a_messaging_secret() {
        let (env, scope) = setup();
        let ciphertext = [0; MESSAGE_CIPHERTEXT_LEN].mapi(|i, _| 100 + i as Field);

        env.private_context(|_| deliver_offchain_message_with_ecdh_secret(ciphertext, scope));
        let mut msg = env.offchain_messages().get(0);
        msg.tx_hash = Option::some(KNOWN_TX_HASH);

        env.utility_context(|context| {
            let address = context.this_address();
            receive(address, EphemeralArray::from_array([msg]));
            let result = sync_inbox(address, scope);

            assert_eq(result.len(), 1);
            assert_eq(result.get(0).message_ciphertext, BoundedVec::from_array(ciphertext));
            assert(result.get(0).messaging_secret.is_none());
        });
    }

    #[test]
    unconstrained fn syncs_a_message_whose_key_share_has_an_invalid_x_coordinate_without_a_messaging_secret() {
        let (env, scope) = setup();
        // x = 3 is a non-residue for this curve
        let msg = OffchainMessage {
            payload: BoundedVec::from_array([3; OFFCHAIN_MESSAGE_PAYLOAD_LEN]),
            recipient: scope,
            tx_hash: Option::some(KNOWN_TX_HASH),
            anchor_block_timestamp: 0,
        };

        env.utility_context(|context| {
            let address = context.this_address();
            receive(address, EphemeralArray::from_array([msg]));
            let result = sync_inbox(address, scope);

            assert_eq(result.len(), 1);
            assert(result.get(0).messaging_secret.is_none());
        });
    }

    #[test]
    unconstrained fn syncs_a_message_without_a_kem_ciphertext() {
        let (env, scope) = setup();
        let msg = make_msg_with_payload_len::<MESSAGE_CIPHERTEXT_LEN>(scope);

        env.utility_context(|context| {
            let address = context.this_address();
            receive(address, EphemeralArray::from_array([msg]));
            let result = sync_inbox(address, scope);

            assert_eq(result.len(), 1);
            assert_eq(result.get(0).message_ciphertext, BoundedVec::from_array([1; MESSAGE_CIPHERTEXT_LEN]));
            assert(result.get(0).messaging_secret.is_none());
        });
    }

    // -- Idempotent re-delivery (first-write-wins fact recording) ---------

    #[test]
    unconstrained fn redelivery_is_idempotent() {
        let (env, scope) = setup();
        let anchor_ts = advance_by(env, 10);
        let msg = make_msg(scope, Option::some(random()), anchor_ts);

        // First delivery, committed as its own job.
        env.utility_context(|context| { receive(context.this_address(), EphemeralArray::from_array([msg])); });

        // Re-delivering the same content-addressed message must not panic and must not create a second reception.
        env.utility_context(|context| {
            let address = context.this_address();
            receive(address, EphemeralArray::from_array([msg]));

            assert(OffchainReception::is_active(address, scope, msg), "reception should be active");
            assert_eq(OffchainReception::load_all(address, scope).len(), 1);
        });
    }

    #[test]
    unconstrained fn redelivery_after_processing_keeps_processed_guard() {
        let (env, scope) = setup();
        let anchor_ts = advance_by(env, 10);
        let msg = make_msg(scope, Option::some(KNOWN_TX_HASH), anchor_ts);

        env.utility_context(|context| { receive(context.this_address(), EphemeralArray::from_array([msg])); });

        let _now = advance_by(env, 100);

        // First sync resolves the message and marks it as processed.
        env.utility_context(|context| {
            let address = context.this_address();
            assert_eq(sync_inbox(address, scope).len(), 1);
            assert(OffchainReception::is_processed(address, scope, msg), "should be processed");
        });

        // Re-deliver the same message. The next sync recognizes it as already processed and does not re-push it.
        env.utility_context(|context| {
            let address = context.this_address();
            receive(address, EphemeralArray::from_array([msg]));

            assert(
                OffchainReception::is_processed(address, scope, msg),
                "re-delivery must preserve the processed guard",
            );
            assert_eq(sync_inbox(address, scope).len(), 0);
        });
    }
}
