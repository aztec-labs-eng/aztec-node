mod builder;
mod mode;
mod resolved_messaging_secret_strategy;
mod tag;
pub(crate) mod onchain_delivery_secrets;
pub(crate) mod constrained_delivery;

pub mod handshake;
pub mod messaging_secret_derivation;

use crate::{
    context::PrivateContext,
    keys::{
        hybrid_shared_secret::{create_hybrid_shared_secret, HybridSharedSecret, random_hybrid_shared_secret},
        post_quantum::registry::get_post_quantum_public_key,
    },
    logging::aztecnr_warn_log_format,
    messages::{
        encoding::MESSAGE_CIPHERTEXT_LEN,
        encryption::aes128,
        offchain_messages::{deliver_offchain_message_with_ecdh_secret, deliver_offchain_message_with_hybrid_secret},
    },
    oracle::{authorize_classical_offchain_delivery::authorize_classical_offchain_delivery, notes::get_sender_for_tags},
    utils::remove_constraints::remove_constraints_if,
};
use crate::protocol::{address::AztecAddress, traits::ToField};
use messaging_secret_derivation::{
    compute_hybrid_pre_messaging_secret, compute_messaging_secret, MessagingSecretDerivation, MessagingSecretKind,
};
use mode::DeliveryMode;
use tag::{derive_log_tag, resolve_onchain_delivery_secrets};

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
        do_offchain_private_message_delivery(
            context,
            encode_into_message_plaintext,
            recipient,
            messaging_secret_derivation,
        );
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
    messaging_secret_derivation: Option<MessagingSecretDerivation>,
) {
    let contract_address = context.this_address();
    assert(
        messaging_secret_derivation.is_none()
            | (messaging_secret_derivation == Option::some(MessagingSecretDerivation::hybrid())),
        "Off-chain delivery only supports the hybrid messaging secret derivation",
    );
    let requires_hybrid_secret = messaging_secret_derivation.is_some();

    // Safety: offchain delivery provides no guarantees: the sender could alter the message after it is emitted, or not
    // send it to the recipient at all.
    unsafe {
        encrypt_and_deliver_offchain_message(
            contract_address,
            encode_into_message_plaintext,
            recipient,
            requires_hybrid_secret,
        )
    };
}

/// Encrypts a message for `recipient` and delivers it off-chain.
unconstrained fn encrypt_and_deliver_offchain_message<Env, let MESSAGE_PLAINTEXT_LEN: u32>(
    contract_address: AztecAddress,
    encode_into_message_plaintext: fn[Env]() -> [Field; MESSAGE_PLAINTEXT_LEN],
    recipient: AztecAddress,
    requires_hybrid_secret: bool,
) {
    let (ciphertext, hybrid_shared_secret) = encrypt_offchain_message(
        contract_address,
        encode_into_message_plaintext,
        recipient,
        requires_hybrid_secret,
    );

    if hybrid_shared_secret.is_some() {
        deliver_offchain_message_with_hybrid_secret(ciphertext, hybrid_shared_secret.unwrap(), recipient);
    } else {
        deliver_offchain_message_with_ecdh_secret(ciphertext, recipient);
    }
}

/// Encrypts a message for `recipient` that is to be delivered off-chain.
///
/// If `recipient` has registered a post-quantum public key, the message is encrypted with a hybrid messaging secret.
/// The hybrid shared secret that it comes from is returned along with the ciphertext, as delivering the message
/// requires it.
///
/// If `recipient` has not, the message is encrypted with an ECDH secret. This fails if `requires_hybrid_secret` is
/// true, or if the wallet does not authorize it.
unconstrained fn encrypt_offchain_message<Env, let MESSAGE_PLAINTEXT_LEN: u32>(
    contract_address: AztecAddress,
    encode_into_message_plaintext: fn[Env]() -> [Field; MESSAGE_PLAINTEXT_LEN],
    recipient: AztecAddress,
    requires_hybrid_secret: bool,
) -> ([Field; MESSAGE_CIPHERTEXT_LEN], Option<HybridSharedSecret>) {
    // Looking up the key costs a node request if the recipient had none before (as positive results are cached), which
    // is worth making: a newly registered key makes the message post-quantum.
    let post_quantum_public_key = get_post_quantum_public_key(recipient);

    if post_quantum_public_key.is_some() {
        let hybrid_shared_secret = create_hybrid_shared_secret(recipient, post_quantum_public_key.unwrap())
            .unwrap_or_else(|| {
                aztecnr_warn_log_format!(
                    "Attempted to encrypt message for a recipient with an invalid address or post-quantum public key ({0})",
                )(
                    [recipient.to_field()],
                );

                // The registry does not validate the keys that accounts register, so recipients can cause this. We
                // cannot encrypt a message for them, but failing would let them make it impossible to execute any
                // function that delivers them a message. Using a random secret instead keeps the contents private, and
                // the message looks no different from others.
                random_hybrid_shared_secret()
            });

        let messaging_secret = compute_messaging_secret(
            MessagingSecretKind::hybrid(),
            compute_hybrid_pre_messaging_secret(hybrid_shared_secret.secret, contract_address),
        );
        let ciphertext = aes128::encrypt_with_messaging_secret(encode_into_message_plaintext(), messaging_secret);
        (ciphertext, Option::some(hybrid_shared_secret))
    } else if requires_hybrid_secret {
        panic(
            f"Cannot deliver a message via a hybrid secret: {recipient} has not registered a post-quantum public key",
        )
    } else {
        authorize_classical_offchain_delivery(recipient);

        let ciphertext = aes128::encrypt_with_ecdh_secret(encode_into_message_plaintext(), recipient, contract_address);
        (ciphertext, Option::none())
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

    let onchain_delivery_secrets = resolve_onchain_delivery_secrets(
        context,
        onchain_mode,
        sender,
        recipient,
        messaging_secret_derivation,
    );

    // The message is encrypted with the secret that tags it, which by definition is known to the recipient when they
    // find the log, and they can therefore decrypt it. Under constrained delivery the messaging secret is constrained
    // when deriving the tag below.
    let messaging_secret = onchain_delivery_secrets.messaging_secret();
    let ciphertext = remove_constraints_if(
        !is_constrained,
        || aes128::encrypt_with_messaging_secret(encode_into_message_plaintext(), messaging_secret),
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

    let log = BoundedVec::from_array(ciphertext);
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
    use crate::context::PrivateCall;
    use crate::keys::post_quantum::mlkem768::{POST_QUANTUM_PUBLIC_KEY_SIZE_IN_FIELDS, PostQuantumPublicKey};
    use crate::messages::{
        encoding::MESSAGE_PLAINTEXT_LEN,
        encryption::aes128,
        offchain_messages::split_offchain_message_payload,
        processing::offchain::{derive_hybrid_messaging_secret, OffchainMessage},
    };
    use crate::protocol::{
        abis::function_selector::FunctionSelector,
        address::AztecAddress,
        traits::{FromField, Serialize},
    };
    use crate::standard_addresses::STANDARD_POST_QUANTUM_PUBLIC_KEY_REGISTRY_ADDRESS;
    use crate::test::helpers::{test_environment::TestEnvironment, txe_oracles::derive_post_quantum_public_key};
    use super::{
        do_offchain_private_message_delivery, do_private_message_delivery, MessageDelivery, MessageDeliveryBuilder,
        messaging_secret_derivation::MessagingSecretDerivation, resolve_sender,
    };
    use std::test::OracleMock;

    global PLAINTEXT: [Field; 3] = [1, 2, 3];
    // x = 3 is a non-residue for this curve, resulting in an invalid address
    global INVALID_RECIPIENT: AztecAddress = AztecAddress::from_field(3);

    unconstrained fn setup() -> (TestEnvironment, AztecAddress) {
        let mut env = TestEnvironment::new();
        let recipient = env.create_light_account();
        (env, recipient)
    }

    unconstrained fn register_post_quantum_public_key(
        env: TestEnvironment,
        account: AztecAddress,
        public_key: PostQuantumPublicKey,
    ) {
        let register = PrivateCall::<_, _, ()>::new(
            STANDARD_POST_QUANTUM_PUBLIC_KEY_REGISTRY_ADDRESS,
            comptime { FunctionSelector::from_signature("register(([Field;39]))") },
            "register",
            public_key.serialize(),
        );
        env.call_private(account, register);
    }

    /// A public key whose first coefficients are 4095, where ML-KEM-768 allows none above 3328.
    unconstrained fn make_invalid_public_key() -> PostQuantumPublicKey {
        let mut fields = [0; POST_QUANTUM_PUBLIC_KEY_SIZE_IN_FIELDS];
        fields[0] = 0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff;
        PostQuantumPublicKey { fields }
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

    unconstrained fn decrypt_with_hybrid_secret(
        env: TestEnvironment,
        message: OffchainMessage,
    ) -> Option<BoundedVec<Field, MESSAGE_PLAINTEXT_LEN>> {
        env.utility_context(|context| {
            let secret = derive_hybrid_messaging_secret(message, context.this_address()).unwrap();
            let ciphertext = split_offchain_message_payload(message.payload).unwrap().ciphertext;
            aes128::decrypt_with_messaging_secret(BoundedVec::from_array(ciphertext), secret)
        })
    }

    unconstrained fn decrypt_with_ecdh_secret(
        env: TestEnvironment,
        message: OffchainMessage,
    ) -> Option<BoundedVec<Field, MESSAGE_PLAINTEXT_LEN>> {
        env.utility_context(|context| {
            let ciphertext = split_offchain_message_payload(message.payload).unwrap().ciphertext;
            aes128::decrypt_with_ecdh_secret(
                BoundedVec::from_array(ciphertext),
                message.recipient,
                context.this_address(),
            )
        })
    }

    #[test]
    unconstrained fn offchain_delivery_uses_a_hybrid_secret_for_a_recipient_with_a_post_quantum_public_key() {
        let (env, recipient) = setup();
        register_post_quantum_public_key(env, recipient, derive_post_quantum_public_key(recipient));
        let authorize_oracle = OracleMock::mock("aztec_prv_authorizeClassicalOffchainDelivery").returns(());

        let message = deliver_offchain(env, recipient, MessageDelivery::offchain());

        assert_eq(decrypt_with_hybrid_secret(env, message).unwrap(), BoundedVec::from_array(PLAINTEXT));
        assert(decrypt_with_ecdh_secret(env, message).is_none());
        assert_eq(authorize_oracle.times_called(), 0);
    }

    #[test]
    unconstrained fn offchain_delivery_uses_an_ecdh_secret_for_a_recipient_without_a_post_quantum_public_key() {
        let (env, recipient) = setup();
        let authorize_oracle =
            OracleMock::mock("aztec_prv_authorizeClassicalOffchainDelivery").with_params((recipient,)).returns(());

        let message = deliver_offchain(env, recipient, MessageDelivery::offchain());

        assert_eq(decrypt_with_ecdh_secret(env, message).unwrap(), BoundedVec::from_array(PLAINTEXT));
        assert(decrypt_with_hybrid_secret(env, message).is_none());
        assert_eq(authorize_oracle.times_called(), 1);
    }

    #[test]
    unconstrained fn offchain_delivery_uses_a_random_secret_for_a_recipient_with_an_invalid_post_quantum_public_key() {
        let (env, recipient) = setup();
        register_post_quantum_public_key(env, recipient, make_invalid_public_key());
        let authorize_oracle = OracleMock::mock("aztec_prv_authorizeClassicalOffchainDelivery").returns(());

        let message = deliver_offchain(env, recipient, MessageDelivery::offchain());

        assert(decrypt_with_hybrid_secret(env, message).is_none());
        assert(decrypt_with_ecdh_secret(env, message).is_none());
        assert_eq(authorize_oracle.times_called(), 0);
    }

    #[test]
    unconstrained fn offchain_delivery_uses_a_random_secret_for_an_invalid_recipient_with_a_post_quantum_public_key() {
        let (env, account) = setup();
        // TXE cannot execute a registration from an invalid address, so we mock the registry's answer. `account` holds
        // the secret key of the public key.
        let _ = OracleMock::mock("aztec_utl_callUtilityFunction").returns(Option::some(derive_post_quantum_public_key(
            account,
        ))
            .serialize());
        let authorize_oracle = OracleMock::mock("aztec_prv_authorizeClassicalOffchainDelivery").returns(());

        let mut message = deliver_offchain(env, INVALID_RECIPIENT, MessageDelivery::offchain());
        message.recipient = account;

        assert(decrypt_with_hybrid_secret(env, message).is_none());
        assert_eq(authorize_oracle.times_called(), 0);
    }

    #[test]
    unconstrained fn offchain_delivery_to_an_invalid_recipient_without_a_post_quantum_public_key_asks_the_wallet() {
        let env = TestEnvironment::new();
        let authorize_oracle = OracleMock::mock("aztec_prv_authorizeClassicalOffchainDelivery")
            .with_params((INVALID_RECIPIENT,))
            .returns(());

        let message = deliver_offchain(env, INVALID_RECIPIENT, MessageDelivery::offchain());

        assert(split_offchain_message_payload(message.payload).is_some());
        assert_eq(authorize_oracle.times_called(), 1);
    }

    #[test]
    unconstrained fn offchain_delivery_via_hybrid_secret_uses_a_hybrid_secret() {
        let (env, recipient) = setup();
        register_post_quantum_public_key(env, recipient, derive_post_quantum_public_key(recipient));

        let message = deliver_offchain(
            env,
            recipient,
            MessageDelivery::offchain().via_hybrid_secret(),
        );

        assert_eq(decrypt_with_hybrid_secret(env, message).unwrap(), BoundedVec::from_array(PLAINTEXT));
        assert(decrypt_with_ecdh_secret(env, message).is_none());
    }

    #[test(should_fail_with = "has not registered a post-quantum public key")]
    unconstrained fn offchain_delivery_via_hybrid_secret_fails_without_a_post_quantum_public_key() {
        let (env, recipient) = setup();

        let _ = deliver_offchain(
            env,
            recipient,
            MessageDelivery::offchain().via_hybrid_secret(),
        );
    }

    #[test]
    unconstrained fn offchain_delivery_via_hybrid_secret_uses_a_random_secret_with_an_invalid_post_quantum_public_key() {
        let (env, recipient) = setup();
        register_post_quantum_public_key(env, recipient, make_invalid_public_key());

        let message = deliver_offchain(
            env,
            recipient,
            MessageDelivery::offchain().via_hybrid_secret(),
        );

        assert(decrypt_with_hybrid_secret(env, message).is_none());
        assert(decrypt_with_ecdh_secret(env, message).is_none());
    }

    #[test(should_fail_with = "has not registered a post-quantum public key")]
    unconstrained fn offchain_delivery_via_hybrid_secret_fails_for_an_invalid_recipient() {
        let env = TestEnvironment::new();

        let _ = deliver_offchain(
            env,
            INVALID_RECIPIENT,
            MessageDelivery::offchain().via_hybrid_secret(),
        );
    }

    #[test(should_fail_with = "Off-chain delivery only supports the hybrid messaging secret derivation")]
    unconstrained fn offchain_delivery_via_another_secret_fails() {
        let (env, recipient) = setup();

        env.private_context(|context| do_offchain_private_message_delivery(
            context,
            || PLAINTEXT,
            recipient,
            Option::some(MessagingSecretDerivation::address_derived()),
        ));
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
