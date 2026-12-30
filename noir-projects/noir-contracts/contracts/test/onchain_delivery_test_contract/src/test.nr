//! Tests for onchain message delivery through the public message-delivery API.
//!
//! The constrained tests exercise the sender-side helper flow indirectly via note/event delivery: resolve or
//! bootstrap the handshake messaging secret, reserve the next per-secret index, constrain that index, emit the
//! sequence nullifier, then emit the tagged private log. The malformed-log test lands a constrained tag without its
//! sequence nullifier so the next real delivery must reject the broken sequence. The unconstrained tests cover
//! delivery in the mode without sequence nullifiers, alongside and independent of the constrained flow.
use crate::OnchainDeliveryTest;

use aztec::{
    ephemeral::EphemeralArray,
    messages::delivery::{
        handshake::{HandshakeDetails, OutgoingHandshake},
        MessageDelivery,
        messaging_secret_derivation::get_recipient_tsk_messaging_secret,
        raw_tag_from_secret_and_index,
        unconstrained_log_tag_from_raw_tag,
    },
    protocol::{
        address::AztecAddress, hash::compute_siloed_private_log_first_field, point::EmbeddedCurvePoint,
        traits::FromField,
    },
    standard_addresses::STANDARD_HANDSHAKE_REGISTRY_ADDRESS,
    test::helpers::{
        messaging_secret_strategy::{compute_arbitrary_secret_messaging_secret, MessagingSecretStrategy},
        post_quantum::register_post_quantum_public_key,
        test_environment::{
            CallPrivateOptions, DeployOptions, ExecuteUtilityOptions, TestEnvironment, TestEnvironmentOptions,
        },
        txe_oracles,
    },
};
use handshake_registry_contract::HandshakeRegistry;

unconstrained fn setup() -> (TestEnvironment, AztecAddress, AztecAddress, AztecAddress, AztecAddress) {
    setup_opts(TestEnvironmentOptions::new())
}

unconstrained fn setup_opts(
    options: TestEnvironmentOptions,
) -> (TestEnvironment, AztecAddress, AztecAddress, AztecAddress, AztecAddress) {
    let mut env = TestEnvironment::new_opts(options);

    let sender = env.create_light_account();
    let recipient = env.create_light_account();

    let registry_address = env
        .deploy_opts(DeployOptions::new().with_salt(1).with_secret(0), "@handshake_registry_contract/HandshakeRegistry")
        .without_initializer();
    assert_eq(registry_address, STANDARD_HANDSHAKE_REGISTRY_ADDRESS);

    let test_address = env.deploy("OnchainDeliveryTest").without_initializer();

    (env, registry_address, test_address, sender, recipient)
}

/// Constrained delivery looks up an existing handshake through `HandshakeRegistry::get_outgoing_handshakes`, which
/// TXE denies by default. Authorize the registry as a utility-call target for calls that emit constrained messages.
unconstrained fn authorizing(registry_address: AztecAddress) -> CallPrivateOptions<0, 1> {
    CallPrivateOptions::new().with_authorized_utility_call_targets([registry_address])
}

unconstrained fn only_handshake(handshakes: EphemeralArray<OutgoingHandshake>) -> OutgoingHandshake {
    assert_eq(handshakes.len(), 1);
    handshakes.get(0)
}

unconstrained fn external_recipient() -> AztecAddress {
    AztecAddress::from_field(8)
}

// x = 3 is a non-residue for the curve, so this address has no corresponding address point.
global INVALID_RECIPIENT: AztecAddress = AztecAddress::from_field(3);

// Nobody can receive messages for an invalid recipient, so delivery to one succeeds without a handshake, whatever the
// contract asked for.
unconstrained fn assert_no_handshake_with_the_invalid_recipient(
    env: TestEnvironment,
    registry_address: AztecAddress,
    test_address: AztecAddress,
    sender: AztecAddress,
) {
    let handshakes = env.execute_utility_opts(
        [sender],
        ExecuteUtilityOptions::new().with_from(test_address),
        HandshakeRegistry::at(registry_address).get_outgoing_handshakes(sender, INVALID_RECIPIENT),
    );
    assert_eq(handshakes.len(), 0);
}

#[test(should_fail_with = "new-post-quantum-non-interactive-handshake] is available for unconstrained delivery")]
unconstrained fn delivery_fails_if_the_wallet_chooses_a_post_quantum_handshake_for_a_recipient_without_a_key() {
    let options = TestEnvironmentOptions::new().with_default_messaging_secret_strategy(
        MessageDelivery::onchain_unconstrained(),
        MessagingSecretStrategy::post_quantum_non_interactive_handshake(),
    );
    let (env, _, test_address, sender, recipient) = setup_opts(options);
    let test_contract = OnchainDeliveryTest::at(test_address);

    env.call_private(sender, test_contract.emit_event_unconstrained(recipient, 1));
}

#[test]
unconstrained fn unconstrained_delivery_to_a_post_quantum_recipient_defaults_to_a_post_quantum_handshake() {
    let (env, registry_address, test_address, sender, recipient) = setup();
    register_post_quantum_public_key(
        env,
        recipient,
        txe_oracles::derive_post_quantum_public_key(recipient),
    );
    let test_contract = OnchainDeliveryTest::at(test_address);
    let registry = HandshakeRegistry::at(registry_address);

    env.call_private(sender, test_contract.emit_event_unconstrained(recipient, 1));

    let handshake = only_handshake(env.execute_utility_opts(
        [sender],
        ExecuteUtilityOptions::new().with_from(test_address),
        registry.get_outgoing_handshakes(sender, recipient),
    ));
    assert_eq(handshake.details, HandshakeDetails::post_quantum_non_interactive());
    let next_index = env.call_private(
        sender,
        test_contract.next_index_for_secret(
            handshake.secrets.messaging_secret(),
            MessageDelivery::onchain_unconstrained().into(),
        ),
    );
    assert_eq(next_index, 1);
}

#[test]
unconstrained fn unconstrained_delivery_to_a_non_post_quantum_recipient_defaults_to_a_non_interactive_handshake() {
    let (env, registry_address, test_address, sender, recipient) = setup();
    let test_contract = OnchainDeliveryTest::at(test_address);
    let registry = HandshakeRegistry::at(registry_address);

    env.call_private(sender, test_contract.emit_event_unconstrained(recipient, 1));

    let handshake = only_handshake(env.execute_utility_opts(
        [sender],
        ExecuteUtilityOptions::new().with_from(test_address),
        registry.get_outgoing_handshakes(sender, recipient),
    ));
    assert_eq(handshake.details, HandshakeDetails::non_interactive());
}

#[test]
unconstrained fn unconstrained_delivery_establishes_and_reuses_a_post_quantum_handshake_once_the_recipient_registers_a_key() {
    let (env, registry_address, test_address, sender, recipient) = setup();
    let test_contract = OnchainDeliveryTest::at(test_address);
    let registry = HandshakeRegistry::at(registry_address);

    env.call_private(sender, test_contract.emit_event_unconstrained(recipient, 1));
    register_post_quantum_public_key(
        env,
        recipient,
        txe_oracles::derive_post_quantum_public_key(recipient),
    );
    env.call_private(sender, test_contract.emit_event_unconstrained(recipient, 2));
    env.call_private(sender, test_contract.emit_event_unconstrained(recipient, 3));

    let handshakes = env.execute_utility_opts(
        [sender],
        ExecuteUtilityOptions::new().with_from(test_address),
        registry.get_outgoing_handshakes(sender, recipient),
    );
    assert_eq(handshakes.len(), 2);
    assert_eq(handshakes.get(0).details, HandshakeDetails::post_quantum_non_interactive());
    assert_eq(handshakes.get(1).details, HandshakeDetails::non_interactive());
    let next_index = env.call_private(
        sender,
        test_contract.next_index_for_secret(
            handshakes.get(0).secrets.messaging_secret(),
            MessageDelivery::onchain_unconstrained().into(),
        ),
    );
    assert_eq(next_index, 2);
}

#[test]
unconstrained fn unconstrained_delivery_to_an_invalid_recipient_establishes_no_handshake() {
    let (env, registry_address, test_address, sender, _) = setup();
    let test_contract = OnchainDeliveryTest::at(test_address);

    env.call_private(sender, test_contract.emit_event_unconstrained(INVALID_RECIPIENT, 1));

    assert_no_handshake_with_the_invalid_recipient(env, registry_address, test_address, sender);
}

#[test]
unconstrained fn constrained_delivery_to_an_invalid_recipient_establishes_no_handshake() {
    let (env, registry_address, test_address, sender, _) = setup();
    let test_contract = OnchainDeliveryTest::at(test_address);

    env.call_private_opts(sender, authorizing(registry_address), test_contract.emit_event(INVALID_RECIPIENT, 1));

    assert_no_handshake_with_the_invalid_recipient(env, registry_address, test_address, sender);
}

// TXE configures no `resolveCustomRequest` resolver, so this only succeeds if no signature is asked for.
#[test]
unconstrained fn constrained_delivery_to_an_invalid_recipient_via_an_interactive_handshake_needs_no_signature() {
    let (env, registry_address, test_address, sender, _) = setup();
    let test_contract = OnchainDeliveryTest::at(test_address);

    env.call_private_opts(
        sender,
        authorizing(registry_address),
        test_contract.emit_event_via_interactive_handshake(INVALID_RECIPIENT, 1),
    );

    assert_no_handshake_with_the_invalid_recipient(env, registry_address, test_address, sender);
}

#[test]
unconstrained fn constrained_delivery_to_an_invalid_recipient_via_its_tagging_key_needs_no_keys() {
    let (env, registry_address, test_address, sender, _) = setup();
    let test_contract = OnchainDeliveryTest::at(test_address);

    env.call_private(sender, test_contract.emit_event_via_recipient_tsk_secret(INVALID_RECIPIENT, 1));

    assert_no_handshake_with_the_invalid_recipient(env, registry_address, test_address, sender);
}

#[test]
unconstrained fn constrained_delivery_after_a_post_quantum_handshake_establishes_a_non_interactive_one() {
    let (env, registry_address, test_address, sender, recipient) = setup();
    register_post_quantum_public_key(
        env,
        recipient,
        txe_oracles::derive_post_quantum_public_key(recipient),
    );
    let test_contract = OnchainDeliveryTest::at(test_address);
    let registry = HandshakeRegistry::at(registry_address);

    env.call_private(sender, test_contract.emit_event_unconstrained(recipient, 1));
    env.call_private_opts(sender, authorizing(registry_address), test_contract.emit_event(recipient, 2));

    let handshakes = env.execute_utility_opts(
        [sender],
        ExecuteUtilityOptions::new().with_from(test_address),
        registry.get_outgoing_handshakes(sender, recipient),
    );
    assert_eq(handshakes.len(), 2);
    assert_eq(handshakes.get(0).details, HandshakeDetails::non_interactive());
    assert_eq(handshakes.get(1).details, HandshakeDetails::post_quantum_non_interactive());
}

#[test]
unconstrained fn unconstrained_delivery_works_alongside_constrained_delivery() {
    let point = EmbeddedCurvePoint {
        x: 0x15d55a5b3b2caa6a6207f313f05c5113deba5da9927d6421bcaa164822b911bc,
        y: 0x0974c3d0825031ae933243d653ebb1a0b08b90ee7f228f94c5c74739ea3c871e,
    };
    // Only the unconstrained mode is configured: the constrained mode falls back to the default non-interactive
    // handshake strategy, so the constrained delivery below still bootstraps a registry handshake.
    let options = TestEnvironmentOptions::new().with_default_messaging_secret_strategy(
        MessageDelivery::onchain_unconstrained(),
        MessagingSecretStrategy::arbitrary_secret(point),
    );
    let (env, registry_address, test_address, sender, _) = setup_opts(options);
    let recipient = external_recipient();
    let test_contract = OnchainDeliveryTest::at(test_address);
    let registry = HandshakeRegistry::at(registry_address);

    env.call_private(sender, test_contract.emit_event_unconstrained(recipient, 1));

    let expected_unconstrained_secret = compute_arbitrary_secret_messaging_secret(point, test_address, recipient);
    let next_unconstrained_index = env.call_private(
        sender,
        test_contract.next_index_for_secret(
            expected_unconstrained_secret,
            MessageDelivery::onchain_unconstrained().into(),
        ),
    );
    assert_eq(next_unconstrained_index, 1);

    let handshakes = env.execute_utility_opts(
        [sender],
        ExecuteUtilityOptions::new().with_from(test_address),
        registry.get_outgoing_handshakes(sender, recipient),
    );
    assert_eq(handshakes.len(), 0);

    env.call_private_opts(sender, authorizing(registry_address), test_contract.emit_event(recipient, 1));

    let handshake = only_handshake(env.execute_utility_opts(
        [sender],
        ExecuteUtilityOptions::new().with_from(test_address),
        registry.get_outgoing_handshakes(sender, recipient),
    ))
        .secrets;
    assert(handshake.messaging_secret() != expected_unconstrained_secret);

    let next_constrained_index = env.call_private(
        sender,
        test_contract.next_index_for_secret(handshake.messaging_secret(), MessageDelivery::onchain_constrained().into()),
    );
    assert_eq(next_constrained_index, 1);
}

#[test]
unconstrained fn future_delivery_reuses_the_newest_handshake() {
    let (env, registry_address, test_address, sender, recipient) = setup();
    let test_contract = OnchainDeliveryTest::at(test_address);
    let registry = HandshakeRegistry::at(registry_address);

    env.call_private_opts(sender, authorizing(registry_address), test_contract.emit_event(recipient, 1));
    let first_secret = only_handshake(env.execute_utility_opts(
        [sender],
        ExecuteUtilityOptions::new().with_from(test_address),
        registry.get_outgoing_handshakes(sender, recipient),
    ))
        .secrets
        .messaging_secret();

    let _ = env.call_private(sender, registry.non_interactive_handshake(sender, recipient));
    let handshakes = env.execute_utility_opts(
        [sender],
        ExecuteUtilityOptions::new().with_from(test_address),
        registry.get_outgoing_handshakes(sender, recipient),
    );
    assert_eq(handshakes.len(), 2);
    let second_secret = handshakes.get(0).secrets.messaging_secret();
    assert(first_secret != second_secret, "re-handshake should produce a distinct secret");

    env.call_private_opts(sender, authorizing(registry_address), test_contract.emit_event(recipient, 1));

    let next_index = env.call_private(
        sender,
        test_contract.next_index_for_secret(second_secret, MessageDelivery::onchain_constrained().into()),
    );
    assert_eq(next_index, 1);
}

#[test]
unconstrained fn a_tx_with_two_sends_reuses_the_handshake_of_the_first() {
    let (env, registry_address, test_address, sender, recipient) = setup();
    let test_contract = OnchainDeliveryTest::at(test_address);
    let registry = HandshakeRegistry::at(registry_address);

    env.call_private_opts(sender, authorizing(registry_address), test_contract.emit_two_events(recipient));

    let secret = only_handshake(env.execute_utility_opts(
        [sender],
        ExecuteUtilityOptions::new().with_from(test_address),
        registry.get_outgoing_handshakes(sender, recipient),
    ))
        .secrets
        .messaging_secret();
    let next_index = env.call_private(
        sender,
        test_contract.next_index_for_secret(secret, MessageDelivery::onchain_constrained().into()),
    );
    assert_eq(next_index, 2);
}

#[test]
unconstrained fn via_interactive_handshake_establishes_an_interactive_handshake() {
    let (env, registry_address, test_address, sender, recipient) = setup_opts(TestEnvironmentOptions::new()
        .with_interactive_handshakes_signed());
    let test_contract = OnchainDeliveryTest::at(test_address);
    let registry = HandshakeRegistry::at(registry_address);

    env.call_private_opts(
        sender,
        authorizing(registry_address),
        test_contract.emit_event_via_interactive_handshake(recipient, 1),
    );

    let handshake = only_handshake(env.execute_utility_opts(
        [sender],
        ExecuteUtilityOptions::new().with_from(test_address),
        registry.get_outgoing_handshakes(sender, recipient),
    ));
    assert_eq(handshake.details, HandshakeDetails::interactive());

    let next_index = env.call_private(
        sender,
        test_contract.next_index_for_secret(
            handshake.secrets.messaging_secret(),
            MessageDelivery::onchain_constrained().into(),
        ),
    );
    assert_eq(next_index, 1);
}

#[test]
unconstrained fn interactive_handshake_strategy_establishes_an_interactive_handshake() {
    let options = TestEnvironmentOptions::new()
        .with_default_messaging_secret_strategy(
            MessageDelivery::onchain_constrained(),
            MessagingSecretStrategy::interactive_handshake(),
        )
        .with_interactive_handshakes_signed();
    let (env, registry_address, test_address, sender, recipient) = setup_opts(options);
    let test_contract = OnchainDeliveryTest::at(test_address);
    let registry = HandshakeRegistry::at(registry_address);

    env.call_private_opts(sender, authorizing(registry_address), test_contract.emit_event(recipient, 1));

    let handshake = only_handshake(env.execute_utility_opts(
        [sender],
        ExecuteUtilityOptions::new().with_from(test_address),
        registry.get_outgoing_handshakes(sender, recipient),
    ));
    assert_eq(handshake.details, HandshakeDetails::interactive());

    let next_index = env.call_private(
        sender,
        test_contract.next_index_for_secret(
            handshake.secrets.messaging_secret(),
            MessageDelivery::onchain_constrained().into(),
        ),
    );
    assert_eq(next_index, 1);
}

// The transaction tags three logs with the sender's tsk secret in the registry, in this order: the sender's note of the
// non-interactive handshake, then the message and the sender's note of the interactive handshake with the sender as
// recipient. The message's index is reserved by the sender's wallet, acting as the recipient's, while the transaction
// is built.
#[test]
unconstrained fn a_tx_that_establishes_two_handshakes_tags_each_log_with_its_own_index() {
    let (env, registry_address, test_address, sender, recipient) = setup_opts(TestEnvironmentOptions::new()
        .with_interactive_handshakes_signed());
    let test_contract = OnchainDeliveryTest::at(test_address);

    env.call_private_opts(
        sender,
        authorizing(registry_address),
        test_contract.emit_event_then_emit_self_event_via_interactive_handshake(recipient),
    );
    let logs = txe_oracles::get_last_tx_effects().private_logs;

    let messaging_secret = env.private_context_at(registry_address, |_| get_recipient_tsk_messaging_secret(sender));
    for index in 0..3 {
        let tag = compute_siloed_private_log_first_field(
            registry_address,
            unconstrained_log_tag_from_raw_tag(raw_tag_from_secret_and_index(messaging_secret, index)),
        );
        let mut logs_with_tag = 0;
        for i in 0..logs.len() {
            if logs.get(i).get(0) == tag {
                logs_with_tag += 1;
            }
        }
        assert_eq(logs_with_tag, 1);
    }
}

#[test]
unconstrained fn interactive_handshake_reuses_an_existing_registry_handshake() {
    let (env, registry_address, test_address, sender, recipient) = setup();
    let test_contract = OnchainDeliveryTest::at(test_address);
    let registry = HandshakeRegistry::at(registry_address);

    let _ = env.call_private(sender, registry.non_interactive_handshake(sender, recipient));
    let secret = only_handshake(env.execute_utility_opts(
        [sender],
        ExecuteUtilityOptions::new().with_from(test_address),
        registry.get_outgoing_handshakes(sender, recipient),
    ))
        .secrets
        .messaging_secret();

    // No resolver is configured, so this only succeeds because the existing handshake is reused instead of
    // establishing a fresh interactive one.
    env.call_private_opts(
        sender,
        authorizing(registry_address),
        test_contract.emit_event_via_interactive_handshake(recipient, 1),
    );

    let next_index = env.call_private(
        sender,
        test_contract.next_index_for_secret(secret, MessageDelivery::onchain_constrained().into()),
    );
    assert_eq(next_index, 1);
}

#[test]
unconstrained fn recipient_tsk_secret_derivation_overrides_the_wallet_strategy() {
    // The wallet would establish a handshake, which the contract's derivation must bypass.
    let options = TestEnvironmentOptions::new().with_default_messaging_secret_strategy(
        MessageDelivery::onchain_constrained(),
        MessagingSecretStrategy::non_interactive_handshake(),
    );
    let (env, registry_address, test_address, sender, _) = setup_opts(options);
    let test_contract = OnchainDeliveryTest::at(test_address);
    let registry = HandshakeRegistry::at(registry_address);

    // The second send extends the sequence the first one anchored.
    env.call_private(sender, test_contract.emit_event_via_recipient_tsk_secret(sender, 1));
    env.call_private(sender, test_contract.emit_event_via_recipient_tsk_secret(sender, 2));

    let handshakes = env.execute_utility_opts(
        [sender],
        ExecuteUtilityOptions::new().with_from(test_address),
        registry.get_outgoing_handshakes(sender, sender),
    );
    assert_eq(handshakes.len(), 0);
}

#[test(should_fail_with = "Public keys not registered")]
unconstrained fn recipient_tsk_secret_derivation_fails_for_a_recipient_whose_keys_are_not_held() {
    let (env, _, test_address, sender, _) = setup();
    let test_contract = OnchainDeliveryTest::at(test_address);

    env.call_private(sender, test_contract.emit_event_via_recipient_tsk_secret(external_recipient(), 1));
}

// The environment holds the recipient's keys, but only the sender is in the call's scopes.
#[test(should_fail_with = "Public keys not registered")]
unconstrained fn recipient_tsk_secret_derivation_fails_for_a_recipient_outside_the_scopes() {
    let (env, _, test_address, sender, recipient) = setup();
    let test_contract = OnchainDeliveryTest::at(test_address);

    env.call_private(sender, test_contract.emit_event_via_recipient_tsk_secret(recipient, 1));
}

#[test(should_fail_with = "reading an unknown nullifier")]
unconstrained fn fails_at_index_above_zero_without_prior_nullifier() {
    let (env, registry_address, test_address, sender, recipient) = setup();
    let test_contract = OnchainDeliveryTest::at(test_address);
    let registry = HandshakeRegistry::at(registry_address);

    let _ = env.call_private(sender, registry.non_interactive_handshake(sender, recipient));
    let secret = only_handshake(env.execute_utility_opts(
        [sender],
        ExecuteUtilityOptions::new().with_from(test_address),
        registry.get_outgoing_handshakes(sender, recipient),
    ))
        .secrets
        .messaging_secret();

    env.call_private(sender, test_contract.emit_constrained_log_without_nullifier(secret, 0));

    let _ = env.call_private_opts(sender, authorizing(registry_address), test_contract.emit_event(recipient, 1));
}
