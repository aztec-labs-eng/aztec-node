mod builder;
mod mode;
mod resolved_messaging_secret_strategy;
mod tag;
pub(crate) mod constrained_delivery;

pub mod handshake;
pub mod messaging_secret_derivation;
// Declared after `handshake`, as deriving `Eq` for its `OnchainDeliverySecrets` needs the `Eq` derived for
// `HandshakeDetails`, which only exists for modules declared before.
pub(crate) mod onchain_delivery_secrets;

use crate::{
    context::PrivateContext,
    keys::{
        ecdh_shared_secret::{AppSiloedEcdhSharedSecret, create_app_siloed_ecdh_shared_secret},
        hybrid_shared_secret::{
            create_app_siloed_hybrid_shared_secret, HybridKeyShare, random_app_siloed_hybrid_shared_secret,
        },
        post_quantum::registry::get_post_quantum_public_key,
    },
    logging::aztecnr_warn_log_format,
    messages::{encryption::aes256, offchain_messages::deliver_offchain_message},
    oracle::{authorize_classical_delivery::authorize_classical_delivery, tags::get_sender_for_tags},
    utils::remove_constraints::remove_constraints_if,
};
use crate::protocol::{address::AztecAddress, traits::ToField};
use messaging_secret_derivation::{compute_messaging_secret, MessagingSecretDerivation, MessagingSecretKind};
pub(crate) use mode::DeliveryMode;
use onchain_delivery_secrets::OnchainDeliverySecrets;
use tag::derive_log_tag;

pub use builder::{
    MessageDelivery, MessageDeliveryBuilder, OffchainDelivery, OnchainConstrainedDelivery, OnchainUnconstrainedDelivery,
};
pub use mode::OnchainDeliveryMode;
pub use resolved_messaging_secret_strategy::ResolvedMessagingSecretStrategy;
pub use tag::{raw_tag_from_secret_and_index, unconstrained_log_tag_from_raw_tag};

/// Deprecated: use [`ResolvedMessagingSecretStrategy`].
pub type ResolvedTaggingStrategy = ResolvedMessagingSecretStrategy;

/// Performs private delivery of a message to `recipient` according to `delivery_mode`.
///
/// The message is encoded into plaintext and then encrypted for `recipient`. This function takes a _function_ that
/// returns the plaintext instead of taking the plaintext directly in order to not waste constraints encoding the
/// message in scenarios where the plaintext will be encrypted with unconstrained encryption.
///
/// `maybe_note_hash_counter` is only relevant for on-chain delivery modes (i.e. via protocol logs): if a newly created
/// note hash's side effect counter is passed and constrained tagging is not in use, then the log will be squashed
/// alongside the note should its nullifier be emitted in the current transaction.
///
/// ## Privacy
///
/// The emitted log always has the same length regardless of `MESSAGE_PLAINTEXT_LEN`, because all message ciphertexts
/// also have the same length. This prevents accidental privacy leakage via the log length.
pub fn do_private_message_delivery<Env, let MESSAGE_PLAINTEXT_LEN: u32, D>(
    context: &mut PrivateContext,
    encode_into_message_plaintext: fn[Env]() -> [Field; MESSAGE_PLAINTEXT_LEN],
    maybe_note_hash_counter: Option<u32>,
    recipient: AztecAddress,
    delivery_mode: D,
)
where
    D: MessageDeliveryBuilder,
{
    let delivery = delivery_mode.build_message_delivery();

    let mode = delivery.mode();

    // This function relies on `mode` being a constant in order to reduce circuit constraints when
    // unconstrained usage is requested. If it were a runtime value the compiler would be unable to perform
    // dead-code elimination.
    mode.assert_is_constant();

    let deliver_as_offchain_message = mode == DeliveryMode::offchain();
    assert_constant(deliver_as_offchain_message);

    let sender_override = delivery.sender_override();
    let messaging_secret_derivation = delivery.messaging_secret_derivation();

    if deliver_as_offchain_message {
        do_offchain_private_message_delivery(context, encode_into_message_plaintext, recipient);
    } else {
        do_onchain_private_message_delivery(
            context,
            encode_into_message_plaintext,
            maybe_note_hash_counter,
            recipient,
            mode,
            sender_override,
            messaging_secret_derivation,
        );
    }
}

fn do_offchain_private_message_delivery<Env, let MESSAGE_PLAINTEXT_LEN: u32>(
    context: &mut PrivateContext,
    encode_into_message_plaintext: fn[Env]() -> [Field; MESSAGE_PLAINTEXT_LEN],
    recipient: AztecAddress,
) {
    let contract_address = context.this_address();

    // Safety: offchain delivery provides no guarantees: the sender could alter the message after it is emitted, or not
    // send it to the recipient at all.
    unsafe { encrypt_and_deliver_offchain_message(contract_address, encode_into_message_plaintext, recipient) };
}

/// Encrypts a message for `recipient` and delivers it off-chain.
unconstrained fn encrypt_and_deliver_offchain_message<Env, let MESSAGE_PLAINTEXT_LEN: u32>(
    contract_address: AztecAddress,
    encode_into_message_plaintext: fn[Env]() -> [Field; MESSAGE_PLAINTEXT_LEN],
    recipient: AztecAddress,
) {
    let masking_secret = create_app_siloed_ecdh_shared_secret(recipient, contract_address);
    let (messaging_secret, key_share) = create_offchain_messaging_secret(contract_address, recipient, masking_secret);

    let message = aes256::encrypt_with_messaging_secret(encode_into_message_plaintext(), messaging_secret);
    deliver_offchain_message(message, masking_secret, key_share, recipient);
}

/// Creates the messaging secret of a message for `recipient` that is to be delivered off-chain with `masking_secret`.
///
/// If `recipient` has registered a post-quantum public key, the messaging secret is a hybrid messaging secret. The key
/// share that it comes from is returned along with it, as delivering the message requires it.
///
/// If `recipient` has not, the messaging secret derives from `masking_secret`. This fails if the wallet does not
/// authorize it.
///
/// If `recipient` is not a valid address, the hybrid shared secret is random instead, and the wallet is not consulted.
unconstrained fn create_offchain_messaging_secret(
    contract_address: AztecAddress,
    recipient: AztecAddress,
    masking_secret: AppSiloedEcdhSharedSecret,
) -> (Field, Option<HybridKeyShare>) {
    let maybe_hybrid_shared_secret = if recipient.is_valid() {
        // Looking up the key costs a node request if the recipient had none before (as positive results are cached),
        // which is worth making: a newly registered key makes the message post-quantum.
        get_post_quantum_public_key(recipient).map(|post_quantum_public_key| {
            create_app_siloed_hybrid_shared_secret(recipient, post_quantum_public_key, contract_address)
        })
    } else {
        // For the reason `OnchainDeliverySecrets::resolve` gives, we use a random secret instead of failing.
        aztecnr_warn_log_format!(
            "Using a random secret for an offchain message to {0}, as its address is invalid",
        )(
            [recipient.to_field()],
        );
        Option::some(random_app_siloed_hybrid_shared_secret())
    };

    if maybe_hybrid_shared_secret.is_some() {
        let hybrid_shared_secret = maybe_hybrid_shared_secret.unwrap();
        // We use the hybrid shared secret directly as our premessaging secret, since it is already app-siloed.
        (
            compute_messaging_secret(MessagingSecretKind::hybrid(), hybrid_shared_secret.secret),
            Option::some(hybrid_shared_secret.key_share),
        )
    } else {
        authorize_classical_delivery(recipient, DeliveryMode::offchain());

        // The masking secret is an app-siloed ECDH shared secret, which we can therefore use directly as our
        // premessaging secret.
        (compute_messaging_secret(MessagingSecretKind::ecdh(), masking_secret.secret), Option::none())
    }
}

fn do_onchain_private_message_delivery<Env, let MESSAGE_PLAINTEXT_LEN: u32>(
    context: &mut PrivateContext,
    encode_into_message_plaintext: fn[Env]() -> [Field; MESSAGE_PLAINTEXT_LEN],
    maybe_note_hash_counter: Option<u32>,
    recipient: AztecAddress,
    mode: DeliveryMode,
    sender_override: Option<AztecAddress>,
    messaging_secret_derivation: Option<MessagingSecretDerivation>,
) {
    let is_constrained = mode == DeliveryMode::onchain_constrained();
    assert_constant(is_constrained);

    // The messaging secret derivation, both whether one is set and which variant it is, must be a compile-time
    // constant so unused derivations are eliminated.
    assert_constant(messaging_secret_derivation.is_some());
    if messaging_secret_derivation.is_some() {
        messaging_secret_derivation.unwrap_unchecked().assert_kind_is_constant();
    }

    let onchain_mode = to_onchain_delivery_mode(mode);
    let sender = resolve_sender(sender_override);

    let onchain_delivery_secrets = OnchainDeliverySecrets::resolve(
        context,
        onchain_mode,
        sender,
        recipient,
        messaging_secret_derivation,
    );

    // Safety: this produces no value that the message or its delivery depend on. It only lets the sender's own wallet
    // refuse to deliver the message.
    unsafe {
        if onchain_delivery_secrets.is_classical() {
            authorize_classical_delivery(recipient, mode);
        }
    }

    // The message is encrypted with the secret that tags it, which by definition is known to the recipient when they
    // find the log, and they can therefore decrypt it. Under constrained delivery the messaging secret is constrained
    // when deriving the tag below.
    let messaging_secret = onchain_delivery_secrets.messaging_secret();
    let message = remove_constraints_if(
        !is_constrained,
        || aes256::encrypt_with_messaging_secret(encode_into_message_plaintext(), messaging_secret),
    );

    let log_tag = derive_log_tag(
        onchain_delivery_secrets,
        context,
        onchain_mode,
        sender,
        recipient,
    );

    // This value must be constant to avoid predicating the context calls below, which might result in
    // the context's arrays having unknown compile time write indices and hence dramatically increasing constraints
    // when accessing them. In practice this restriction is not a problem as we always know at compile time whether
    // we're emitting a note or non-note message.
    assert_constant(maybe_note_hash_counter.is_some());

    // Constrained-tagged logs must not be squashed alongside the note: the recipient discovers them by scanning
    // the per-secret tag sequence, so removing a log would break the index sequence.
    let squashable_note_log = maybe_note_hash_counter.is_some() & !is_constrained;

    let log = BoundedVec::from_array([message.salt].concat(message.ciphertext));
    if squashable_note_log {
        // We associate the log with the note's side effect counter, so that if the note ends up being squashed in
        // the current transaction, the log will be removed as well.
        context.emit_raw_note_log_unsafe(log_tag, log, maybe_note_hash_counter.unwrap());
    } else {
        context.emit_private_log_unsafe(log_tag, log);
    }
}

fn resolve_sender(sender_override: Option<AztecAddress>) -> AztecAddress {
    // Safety: tag senders are unconstrained; the sender comes from the builder override or the wallet-provided
    // default tag sender, which must be an account the PXE controls so it can own and recover the resulting
    // tagging/handshake state.
    unsafe {
        sender_override.unwrap_or_else(|| {
            get_sender_for_tags().expect(
                f"Sender for tags is not set when emitting a private log and no override is set. Ensure the wallet provides a default sender.",
            )
        })
    }
}

fn to_onchain_delivery_mode(mode: DeliveryMode) -> OnchainDeliveryMode {
    if mode == DeliveryMode::onchain_constrained() {
        OnchainDeliveryMode::onchain_constrained()
    } else {
        OnchainDeliveryMode::onchain_unconstrained()
    }
}

mod test {
    use crate::keys::ecdh_shared_secret::get_app_siloed_ecdh_shared_secret;
    use crate::messages::{
        delivery::handshake::{
            AppSiloedHandshakeSecrets, HandshakeDetails, OutgoingHandshake, test::mock_outgoing_handshakes,
        },
        encoding::MESSAGE_PLAINTEXT_LEN,
        encryption::aes256,
        offchain_messages::split_offchain_message_payload,
        processing::offchain::OffchainMessage,
    };
    use crate::protocol::{address::AztecAddress, traits::FromField};
    use crate::test::helpers::{
        post_quantum::{make_invalid_post_quantum_public_key, register_post_quantum_public_key},
        test_environment::TestEnvironment,
        txe_oracles::derive_post_quantum_public_key,
    };
    use super::{
        DeliveryMode,
        do_private_message_delivery,
        MessageDelivery,
        MessageDeliveryBuilder,
        messaging_secret_derivation::{compute_messaging_secret, MessagingSecretKind},
        resolve_sender,
        ResolvedMessagingSecretStrategy,
    };
    use std::test::OracleMock;

    global PLAINTEXT: [Field; 3] = [1, 2, 3];
    global SENDER: AztecAddress = AztecAddress::from_field(1);
    global RECIPIENT: AztecAddress = AztecAddress::from_field(8);
    // x = 3 is a non-residue for this curve, resulting in an invalid address
    global INVALID_RECIPIENT: AztecAddress = AztecAddress::from_field(3);

    unconstrained fn setup() -> (TestEnvironment, AztecAddress) {
        let mut env = TestEnvironment::new();
        let recipient = env.create_light_account();
        (env, recipient)
    }

    unconstrained fn deliver_offchain<D>(env: TestEnvironment, recipient: AztecAddress, delivery: D) -> OffchainMessage
    where
        D: MessageDeliveryBuilder,
    {
        env.private_context(|context| {
            do_private_message_delivery(context, || PLAINTEXT, Option::none(), recipient, delivery)
        });

        let messages = env.offchain_messages();
        assert_eq(messages.len(), 1);
        assert_eq(messages.get(0).recipient, recipient);
        messages.get(0)
    }

    /// Delivers a message from `SENDER` to `RECIPIENT` onchain, with a handshake with `details` that they already have.
    unconstrained fn deliver_onchain_with_an_existing_handshake<D>(
        env: TestEnvironment,
        details: HandshakeDetails,
        delivery: D,
    )
    where
        D: MessageDeliveryBuilder,
    {
        env.private_context(|context| {
            mock_outgoing_handshakes(
                SENDER,
                RECIPIENT,
                BoundedVec::from_array([
                    OutgoingHandshake {
                        secrets: AppSiloedHandshakeSecrets { pre_messaging_secret: 7, sender_only: 99 },
                        details,
                    },
                ]),
            );
            let _ = OracleMock::mock("aztec_prv_resolveMessagingSecretStrategyV3").returns(
                ResolvedMessagingSecretStrategy::existing_handshake(),
            );
            // Constrained delivery proves an index other than 0 with the nullifier of the message before it, so the
            // delivery needs no other mocks.
            let _ = OracleMock::mock("aztec_prv_getNextTaggingIndex").returns(3);
            let _ = OracleMock::mock("aztec_prv_isNullifierPending").returns(false);

            do_private_message_delivery(context, || PLAINTEXT, Option::none(), RECIPIENT, delivery);
        });
    }

    /// Decrypts `message` with the messaging secret that its recipient derives for it.
    unconstrained fn decrypt(
        env: TestEnvironment,
        message: OffchainMessage,
    ) -> Option<BoundedVec<Field, MESSAGE_PLAINTEXT_LEN>> {
        env.utility_context(|context| {
            message.unmask_payload(context.this_address()).and_then(|unmasked| {
                aes256::decrypt_with_messaging_secret(unmasked.message, unmasked.messaging_secret)
            })
        })
    }

    /// Decrypts `message` with the messaging secret that derives from its masking secret, as messages without a key
    /// share are encrypted.
    unconstrained fn decrypt_with_masking_secret(
        env: TestEnvironment,
        message: OffchainMessage,
    ) -> Option<BoundedVec<Field, MESSAGE_PLAINTEXT_LEN>> {
        env.utility_context(|context| {
            let contract_address = context.this_address();
            let masking_key_x = split_offchain_message_payload(message.payload).unwrap().masking_key_x;
            message.unmask_payload(contract_address).and_then(|unmasked| {
                get_app_siloed_ecdh_shared_secret(message.recipient, masking_key_x, contract_address)
                    .and_then(|masking_secret| {
                        aes256::decrypt_with_messaging_secret(
                            unmasked.message,
                            compute_messaging_secret(MessagingSecretKind::ecdh(), masking_secret),
                        )
                    })
            })
        })
    }

    #[test]
    unconstrained fn offchain_delivery_uses_a_hybrid_secret_for_a_recipient_with_a_post_quantum_public_key() {
        let (env, recipient) = setup();
        register_post_quantum_public_key(env, recipient, derive_post_quantum_public_key(recipient));
        let authorize_oracle = OracleMock::mock("aztec_prv_authorizeClassicalDelivery").returns(());

        let message = deliver_offchain(env, recipient, MessageDelivery::offchain());

        assert_eq(decrypt(env, message).unwrap(), BoundedVec::from_array(PLAINTEXT));
        assert(decrypt_with_masking_secret(env, message).is_none());
        assert_eq(authorize_oracle.times_called(), 0);
    }

    #[test]
    unconstrained fn offchain_delivery_uses_the_masking_secret_for_a_recipient_without_a_post_quantum_public_key() {
        let (env, recipient) = setup();
        let authorize_oracle = OracleMock::mock("aztec_prv_authorizeClassicalDelivery")
            .with_params((recipient, DeliveryMode::offchain()))
            .returns(());

        let message = deliver_offchain(env, recipient, MessageDelivery::offchain());

        assert_eq(decrypt(env, message).unwrap(), BoundedVec::from_array(PLAINTEXT));
        assert_eq(decrypt_with_masking_secret(env, message).unwrap(), BoundedVec::from_array(PLAINTEXT));
        assert_eq(authorize_oracle.times_called(), 1);
    }

    #[test]
    unconstrained fn offchain_delivery_uses_a_random_secret_for_a_recipient_with_an_invalid_post_quantum_public_key() {
        let (env, recipient) = setup();
        register_post_quantum_public_key(env, recipient, make_invalid_post_quantum_public_key());
        let authorize_oracle = OracleMock::mock("aztec_prv_authorizeClassicalDelivery").returns(());

        let message = deliver_offchain(env, recipient, MessageDelivery::offchain());

        assert(decrypt(env, message).is_none());
        assert(decrypt_with_masking_secret(env, message).is_none());
        assert_eq(authorize_oracle.times_called(), 0);
    }

    #[test]
    unconstrained fn offchain_delivery_uses_a_random_secret_for_an_invalid_recipient() {
        let (env, account) = setup();
        let authorize_oracle = OracleMock::mock("aztec_prv_authorizeClassicalDelivery").returns(());

        let mut message = deliver_offchain(env, INVALID_RECIPIENT, MessageDelivery::offchain());

        // Nobody has the keys of an invalid address, so `account` tries to decrypt the message instead. It can derive a
        // masking secret from it, as from any other message, but not the messaging secret the message is encrypted
        // with.
        message.recipient = account;
        assert(decrypt(env, message).is_none());
        assert(decrypt_with_masking_secret(env, message).is_none());
        assert_eq(authorize_oracle.times_called(), 0);
    }

    #[test]
    unconstrained fn unconstrained_delivery_with_an_existing_classical_handshake_asks_the_wallet_to_authorize_it() {
        let env = TestEnvironment::new();
        let authorize_oracle = OracleMock::mock("aztec_prv_authorizeClassicalDelivery")
            .with_params((RECIPIENT, DeliveryMode::onchain_unconstrained()))
            .returns(());

        deliver_onchain_with_an_existing_handshake(
            env,
            HandshakeDetails::non_interactive(),
            MessageDelivery::onchain_unconstrained().with_sender(SENDER),
        );

        assert_eq(authorize_oracle.times_called(), 1);
    }

    #[test]
    unconstrained fn constrained_delivery_with_an_existing_classical_handshake_asks_the_wallet_to_authorize_it() {
        let env = TestEnvironment::new();
        let authorize_oracle = OracleMock::mock("aztec_prv_authorizeClassicalDelivery")
            .with_params((RECIPIENT, DeliveryMode::onchain_constrained()))
            .returns(());

        deliver_onchain_with_an_existing_handshake(
            env,
            HandshakeDetails::non_interactive(),
            MessageDelivery::onchain_constrained().with_sender(SENDER),
        );

        assert_eq(authorize_oracle.times_called(), 1);
    }

    #[test]
    unconstrained fn onchain_delivery_with_a_classical_secret_the_contract_chooses_asks_the_wallet_to_authorize_it() {
        let env = TestEnvironment::new();
        let authorize_oracle = OracleMock::mock("aztec_prv_authorizeClassicalDelivery")
            .with_params((RECIPIENT, DeliveryMode::onchain_unconstrained()))
            .returns(());
        let _ = OracleMock::mock("aztec_prv_getAddressDerivedPreMessagingSecret").returns(Option::some(7));

        env.private_context(|context| {
            do_private_message_delivery(
                context,
                || PLAINTEXT,
                Option::none(),
                RECIPIENT,
                MessageDelivery::onchain_unconstrained().with_sender(SENDER).via_address_derived_secret(),
            );
        });

        assert_eq(authorize_oracle.times_called(), 1);
    }

    #[test]
    unconstrained fn onchain_delivery_with_an_existing_post_quantum_handshake_does_not_ask_the_wallet() {
        let env = TestEnvironment::new();
        let authorize_oracle = OracleMock::mock("aztec_prv_authorizeClassicalDelivery").returns(());

        deliver_onchain_with_an_existing_handshake(
            env,
            HandshakeDetails::interactive(),
            MessageDelivery::onchain_unconstrained().with_sender(SENDER),
        );
        deliver_onchain_with_an_existing_handshake(
            env,
            HandshakeDetails::interactive(),
            MessageDelivery::onchain_constrained().with_sender(SENDER),
        );

        assert_eq(authorize_oracle.times_called(), 0);
    }

    #[test(should_fail_with = "Sender for tags is not set")]
    unconstrained fn sender_resolution_requires_wallet_default_sender() {
        let env = TestEnvironment::new();
        let _ = OracleMock::mock("aztec_prv_getSenderForTags").returns(Option::<AztecAddress>::none());

        env.private_context(|_context| { let _ = resolve_sender(Option::none()); });
    }

    #[test]
    unconstrained fn sender_resolution_uses_override() {
        let env = TestEnvironment::new();
        let sender = AztecAddress::from_field(1);

        env.private_context(|_context| { assert_eq(resolve_sender(Option::some(sender)), sender); });
    }

    #[test]
    unconstrained fn sender_resolution_uses_wallet_default_sender() {
        let env = TestEnvironment::new();
        let sender = AztecAddress::from_field(1);
        let _ = OracleMock::mock("aztec_prv_getSenderForTags").returns(Option::some(sender));

        env.private_context(|_context| { assert_eq(resolve_sender(Option::none()), sender); });
    }
}
