//! Tests for onchain message delivery through the public message-delivery API.
//!
//! The constrained tests exercise the sender-side helper flow indirectly via note/event delivery: resolve or
//! bootstrap the handshake messaging secret, reserve the next per-secret index, constrain that index, emit the
//! sequence nullifier, then emit the tagged private log. The malformed-log test lands a constrained tag without its
//! sequence nullifier so the next real delivery must reject the broken sequence. The unconstrained tests cover
//! delivery in the mode without sequence nullifiers, alongside and independent of the constrained flow.
use crate::OnchainDeliveryTest;

use aztec::{
    messages::delivery::MessageDelivery,
    protocol::{address::AztecAddress, point::EmbeddedCurvePoint, traits::FromField},
    standard_addresses::STANDARD_HANDSHAKE_REGISTRY_ADDRESS,
    test::helpers::{
        messaging_secret_strategy::{compute_arbitrary_secret_messaging_secret, MessagingSecretStrategy},
        test_environment::{
            CallPrivateOptions, DeployOptions, ExecuteUtilityOptions, TestEnvironment, TestEnvironmentOptions,
        },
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

/// Constrained delivery resolves the current app secret through `HandshakeRegistry::get_app_siloed_handshake`, which
/// TXE denies by default. Authorize the registry as a utility-call target for calls that emit constrained messages.
unconstrained fn authorizing(registry_address: AztecAddress) -> CallPrivateOptions<0, 1> {
    CallPrivateOptions::new().with_authorized_utility_call_targets([registry_address])
}

unconstrained fn external_recipient() -> AztecAddress {
    AztecAddress::from_field(8)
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

    let maybe_handshake = env.execute_utility_opts(
        [sender],
        ExecuteUtilityOptions::new().with_from(test_address),
        registry.get_app_siloed_handshake(sender, recipient),
    );
    assert(maybe_handshake.is_none());

    env.call_private_opts(sender, authorizing(registry_address), test_contract.emit_event(recipient, 1));

    let handshake = env
        .execute_utility_opts(
            [sender],
            ExecuteUtilityOptions::new().with_from(test_address),
            registry.get_app_siloed_handshake(sender, recipient),
        )
        .expect(f"constrained delivery should have stored a handshake")
        .secrets;
    assert(handshake.messaging_secret() != expected_unconstrained_secret);

    let next_constrained_index = env.call_private(
        sender,
        test_contract.next_index_for_secret(handshake.messaging_secret(), MessageDelivery::onchain_constrained().into()),
    );
    assert_eq(next_constrained_index, 1);
}

#[test]
unconstrained fn rehandshake_replaces_registry_secret_for_future_delivery() {
    let (env, registry_address, test_address, sender, recipient) = setup();
    let test_contract = OnchainDeliveryTest::at(test_address);
    let registry = HandshakeRegistry::at(registry_address);

    env.call_private_opts(sender, authorizing(registry_address), test_contract.emit_event(recipient, 1));
    let first_secret = env
        .execute_utility_opts(
            [sender],
            ExecuteUtilityOptions::new().with_from(test_address),
            registry.get_app_siloed_handshake(sender, recipient),
        )
        .expect(f"first delivery should have stored a handshake")
        .secrets
        .messaging_secret();

    let _ = env.call_private(sender, registry.non_interactive_handshake(sender, recipient));
    let second_secret = env
        .execute_utility_opts(
            [sender],
            ExecuteUtilityOptions::new().with_from(test_address),
            registry.get_app_siloed_handshake(sender, recipient),
        )
        .expect(f"re-handshake should have stored a replacement handshake")
        .secrets
        .messaging_secret();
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

    let secret = env
        .execute_utility_opts(
            [sender],
            ExecuteUtilityOptions::new().with_from(test_address),
            registry.get_app_siloed_handshake(sender, recipient),
        )
        .expect(f"the first send should have stored a handshake")
        .secrets
        .messaging_secret();
    let next_index = env.call_private(
        sender,
        test_contract.next_index_for_secret(secret, MessageDelivery::onchain_constrained().into()),
    );
    assert_eq(next_index, 2);
}

// The TXE environment configures no `resolveCustomRequest` resolver, so a fresh interactive handshake fails at the
// registry's signature request. Reaching that failure proves the builder option dispatches through the delivery stack
// to the registry's `interactive_handshake` entrypoint.
#[test(should_fail_with = "no resolveCustomRequest hook is configured")]
unconstrained fn interactive_handshake_dispatches_to_the_registry() {
    let (env, registry_address, test_address, sender, recipient) = setup();
    let test_contract = OnchainDeliveryTest::at(test_address);

    let _ = env.call_private_opts(
        sender,
        authorizing(registry_address),
        test_contract.emit_event_via_interactive_handshake(recipient, 1),
    );
}

#[test]
unconstrained fn interactive_handshake_reuses_an_existing_registry_handshake() {
    let (env, registry_address, test_address, sender, recipient) = setup();
    let test_contract = OnchainDeliveryTest::at(test_address);
    let registry = HandshakeRegistry::at(registry_address);

    let _ = env.call_private(sender, registry.non_interactive_handshake(sender, recipient));
    let secret = env
        .execute_utility_opts(
            [sender],
            ExecuteUtilityOptions::new().with_from(test_address),
            registry.get_app_siloed_handshake(sender, recipient),
        )
        .expect(f"handshake should be siloed for the test contract")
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

    let maybe_handshake = env.execute_utility_opts(
        [sender],
        ExecuteUtilityOptions::new().with_from(test_address),
        registry.get_app_siloed_handshake(sender, sender),
    );
    assert(maybe_handshake.is_none());
}

#[test(should_fail_with = "Public keys not registered")]
unconstrained fn recipient_tsk_secret_derivation_fails_for_a_recipient_whose_keys_are_not_held() {
    let (env, _, test_address, sender, _) = setup();
    let test_contract = OnchainDeliveryTest::at(test_address);

    env.call_private(sender, test_contract.emit_event_via_recipient_tsk_secret(external_recipient(), 1));
}

// The environment holds the recipient's keys, but only the sender is in the call's scopes.
#[test(should_fail_with = "Key validation request denied")]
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
    let secret = env
        .execute_utility_opts(
            [sender],
            ExecuteUtilityOptions::new().with_from(test_address),
            registry.get_app_siloed_handshake(sender, recipient),
        )
        .expect(f"handshake should be siloed for the test contract")
        .secrets
        .messaging_secret();

    env.call_private(sender, test_contract.emit_constrained_log_without_nullifier(secret, 0));

    let _ = env.call_private_opts(sender, authorizing(registry_address), test_contract.emit_event(recipient, 1));
}
