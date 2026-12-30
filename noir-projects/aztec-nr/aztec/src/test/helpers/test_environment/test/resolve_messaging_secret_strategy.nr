use crate::{
    messages::delivery::{
        handshake::ExistingHandshake, MessageDelivery,
        messaging_secret_derivation::get_recipient_tsk_pre_messaging_secret, OnchainDeliveryMode,
        ResolvedMessagingSecretStrategy,
    },
    oracle::resolve_messaging_secret_strategy::{RecipientInfo, resolve_messaging_secret_strategy},
    protocol::{address::AztecAddress, point::EmbeddedCurvePoint, traits::FromField},
    test::helpers::{
        messaging_secret_strategy::{compute_arbitrary_secret_pre_messaging_secret, MessagingSecretStrategy},
        test_environment::{TestEnvironment, TestEnvironmentOptions},
    },
};

fn no_handshake() -> RecipientInfo {
    RecipientInfo { existing_handshake: Option::none(), has_post_quantum_public_key: false }
}

fn no_handshake_with_a_post_quantum_recipient() -> RecipientInfo {
    RecipientInfo { existing_handshake: Option::none(), has_post_quantum_public_key: true }
}

/// Deploys a contract to resolve strategies from, sending no message.
///
/// Creating a contract account does send one, from its constructor to the account. Under a configured post-quantum
/// strategy that message would fail, as the account has no post-quantum public key.
unconstrained fn deploy_app_without_messages(env: &mut TestEnvironment) -> AztecAddress {
    env.deploy("../noir-contracts/@test_contract/Test").without_initializer()
}

fn classical_handshake() -> RecipientInfo {
    RecipientInfo {
        existing_handshake: Option::some(ExistingHandshake { post_quantum: false }),
        has_post_quantum_public_key: false,
    }
}

fn post_quantum_handshake() -> RecipientInfo {
    RecipientInfo {
        existing_handshake: Option::some(ExistingHandshake { post_quantum: true }),
        has_post_quantum_public_key: false,
    }
}

#[test]
unconstrained fn an_unset_constrained_mode_falls_back_to_the_default_strategy() {
    // Only the unconstrained mode is configured: the constrained mode falls back to the default non-interactive
    // handshake strategy for an external recipient.
    let mut env = TestEnvironment::new_opts(TestEnvironmentOptions::new().with_default_messaging_secret_strategy(
        MessageDelivery::onchain_unconstrained(),
        MessagingSecretStrategy::arbitrary_secret(EmbeddedCurvePoint { x: 7, y: 11 }),
    ));
    let app = env.create_contract_account();
    let recipient = AztecAddress::from_field(8);

    env.private_context_at(app, |_| {
        let resolved = resolve_messaging_secret_strategy(
            AztecAddress::from_field(1),
            recipient,
            OnchainDeliveryMode::onchain_constrained(),
            no_handshake(),
        );
        assert_eq(resolved, ResolvedMessagingSecretStrategy::new_non_interactive_handshake());
    });
}

#[test]
unconstrained fn an_unset_unconstrained_mode_falls_back_to_the_default_strategy() {
    // Only the constrained mode is configured: the unconstrained mode falls back to the default non-interactive
    // handshake strategy for an external recipient.
    let mut env = TestEnvironment::new_opts(TestEnvironmentOptions::new().with_default_messaging_secret_strategy(
        MessageDelivery::onchain_constrained(),
        MessagingSecretStrategy::interactive_handshake(),
    ));
    let app = env.create_contract_account();
    let sender = env.create_light_account();
    let recipient = AztecAddress::from_field(8);

    env.private_context_at(app, |_| {
        let resolved = resolve_messaging_secret_strategy(
            sender,
            recipient,
            OnchainDeliveryMode::onchain_unconstrained(),
            no_handshake(),
        );
        assert_eq(resolved, ResolvedMessagingSecretStrategy::new_non_interactive_handshake());
    });
}

#[test]
unconstrained fn defaults_an_unconstrained_self_send_to_the_recipient_tsk() {
    let mut env = TestEnvironment::new();
    let app = env.create_contract_account();
    let sender = env.create_light_account();

    env.private_context_at(app, |_| {
        let resolved = resolve_messaging_secret_strategy(
            sender,
            sender,
            OnchainDeliveryMode::onchain_unconstrained(),
            no_handshake(),
        );

        assert_eq(
            resolved,
            ResolvedMessagingSecretStrategy::recipient_tsk(get_recipient_tsk_pre_messaging_secret(sender)),
        );
    });
}

#[test]
unconstrained fn defaults_an_unconstrained_send_to_another_own_account_to_the_recipient_tsk() {
    let mut env = TestEnvironment::new();
    let app = env.create_contract_account();
    let sender = env.create_light_account();
    let recipient = env.create_light_account();

    env.private_context_at(app, |_| {
        let resolved = resolve_messaging_secret_strategy(
            sender,
            recipient,
            OnchainDeliveryMode::onchain_unconstrained(),
            no_handshake(),
        );

        // The recipient's tsk is known and that account is in scope in this call - the sender is irrelevant.
        assert_eq(
            resolved,
            ResolvedMessagingSecretStrategy::recipient_tsk(get_recipient_tsk_pre_messaging_secret(recipient)),
        );
    });
}

#[test]
unconstrained fn defaults_an_unconstrained_external_send_to_a_non_post_quantum_recipient_to_a_non_interactive_handshake() {
    let mut env = TestEnvironment::new();
    let app = env.create_contract_account();
    let sender = env.create_light_account();
    // A valid address point the environment does not control (never created as an account), i.e. an external recipient.
    let recipient = AztecAddress::from_field(8);

    env.private_context_at(app, |_| {
        let resolved = resolve_messaging_secret_strategy(
            sender,
            recipient,
            OnchainDeliveryMode::onchain_unconstrained(),
            no_handshake(),
        );

        // An unconstrained send to an external recipient without a post-quantum public key defaults to a
        // non-interactive handshake, since no address-derived secret would be discoverable by a recipient that has not
        // registered the sender.
        assert_eq(resolved, ResolvedMessagingSecretStrategy::new_non_interactive_handshake());
    });
}

#[test]
unconstrained fn defaults_an_unconstrained_external_send_to_a_post_quantum_recipient_to_a_post_quantum_handshake() {
    let mut env = TestEnvironment::new();
    let app = env.create_contract_account();
    let sender = env.create_light_account();
    let recipient = AztecAddress::from_field(8);

    env.private_context_at(app, |_| {
        let resolved = resolve_messaging_secret_strategy(
            sender,
            recipient,
            OnchainDeliveryMode::onchain_unconstrained(),
            no_handshake_with_a_post_quantum_recipient(),
        );

        assert_eq(resolved, ResolvedMessagingSecretStrategy::new_post_quantum_non_interactive_handshake());
    });
}

#[test]
unconstrained fn defaults_a_constrained_self_send_to_the_recipient_tsk() {
    let mut env = TestEnvironment::new();
    let app = env.create_contract_account();
    let sender = env.create_light_account();

    env.private_context_at(app, |_| {
        let resolved = resolve_messaging_secret_strategy(
            sender,
            sender,
            OnchainDeliveryMode::onchain_constrained(),
            no_handshake(),
        );

        assert_eq(
            resolved,
            ResolvedMessagingSecretStrategy::recipient_tsk(get_recipient_tsk_pre_messaging_secret(sender)),
        );
    });
}

#[test]
unconstrained fn defaults_a_constrained_send_to_another_own_account_to_the_recipient_tsk() {
    let mut env = TestEnvironment::new();
    let app = env.create_contract_account();
    let sender = env.create_light_account();
    let recipient = env.create_light_account();

    env.private_context_at(app, |_| {
        let resolved = resolve_messaging_secret_strategy(
            sender,
            recipient,
            OnchainDeliveryMode::onchain_constrained(),
            no_handshake(),
        );

        assert_eq(
            resolved,
            ResolvedMessagingSecretStrategy::recipient_tsk(get_recipient_tsk_pre_messaging_secret(recipient)),
        );
    });
}

#[test]
unconstrained fn defaults_a_constrained_external_send_to_a_non_post_quantum_recipient_to_a_non_interactive_handshake() {
    let mut env = TestEnvironment::new();
    let app = env.create_contract_account();
    let sender = env.create_light_account();
    let recipient = AztecAddress::from_field(8);

    env.private_context_at(app, |_| {
        let resolved = resolve_messaging_secret_strategy(
            sender,
            recipient,
            OnchainDeliveryMode::onchain_constrained(),
            no_handshake(),
        );

        assert_eq(resolved, ResolvedMessagingSecretStrategy::new_non_interactive_handshake());
    });
}

#[test]
unconstrained fn defaults_a_constrained_external_send_to_a_post_quantum_recipient_to_a_non_interactive_handshake() {
    let mut env = TestEnvironment::new();
    let app = env.create_contract_account();
    let sender = env.create_light_account();
    let recipient = AztecAddress::from_field(8);

    env.private_context_at(app, |_| {
        let resolved = resolve_messaging_secret_strategy(
            sender,
            recipient,
            OnchainDeliveryMode::onchain_constrained(),
            no_handshake_with_a_post_quantum_recipient(),
        );

        assert_eq(resolved, ResolvedMessagingSecretStrategy::new_non_interactive_handshake());
    });
}

#[test]
unconstrained fn defaults_a_constrained_external_send_to_the_existing_handshake() {
    let mut env = TestEnvironment::new();
    let app = env.create_contract_account();
    let sender = env.create_light_account();
    let recipient = AztecAddress::from_field(8);

    env.private_context_at(app, |_| {
        let resolved = resolve_messaging_secret_strategy(
            sender,
            recipient,
            OnchainDeliveryMode::onchain_constrained(),
            classical_handshake(),
        );

        assert_eq(resolved, ResolvedMessagingSecretStrategy::existing_handshake());
    });
}

#[test]
unconstrained fn defaults_a_constrained_self_send_to_the_recipient_tsk_over_an_existing_handshake() {
    let mut env = TestEnvironment::new();
    let app = env.create_contract_account();
    let sender = env.create_light_account();

    env.private_context_at(app, |_| {
        let resolved = resolve_messaging_secret_strategy(
            sender,
            sender,
            OnchainDeliveryMode::onchain_constrained(),
            post_quantum_handshake(),
        );

        assert_eq(
            resolved,
            ResolvedMessagingSecretStrategy::recipient_tsk(get_recipient_tsk_pre_messaging_secret(sender)),
        );
    });
}

#[test]
unconstrained fn constrained_delivery_succeeds_with_a_configured_strategy() {
    let mut env = TestEnvironment::new_opts(TestEnvironmentOptions::new()
        .with_default_messaging_secret_strategy_all_modes(MessagingSecretStrategy::non_interactive_handshake()));
    let app = env.create_contract_account();
    let recipient = env.create_light_account();

    env.private_context_at(app, |_| {
        let resolved = resolve_messaging_secret_strategy(
            AztecAddress::from_field(1),
            recipient,
            OnchainDeliveryMode::onchain_constrained(),
            no_handshake(),
        );
        assert_eq(resolved, ResolvedMessagingSecretStrategy::new_non_interactive_handshake());
    });
}

#[test]
unconstrained fn applies_a_configured_interactive_handshake_strategy() {
    let mut env = TestEnvironment::new_opts(TestEnvironmentOptions::new().with_default_messaging_secret_strategy(
        MessageDelivery::onchain_constrained(),
        MessagingSecretStrategy::interactive_handshake(),
    ));
    let app = env.create_contract_account();
    let recipient = env.create_light_account();

    env.private_context_at(app, |_| {
        let resolved = resolve_messaging_secret_strategy(
            AztecAddress::from_field(1),
            recipient,
            OnchainDeliveryMode::onchain_constrained(),
            no_handshake(),
        );
        assert_eq(resolved, ResolvedMessagingSecretStrategy::new_interactive_handshake());
    });
}

#[test]
unconstrained fn applies_a_configured_post_quantum_non_interactive_handshake_strategy() {
    let mut env = TestEnvironment::new_opts(TestEnvironmentOptions::new().with_default_messaging_secret_strategy(
        MessageDelivery::onchain_unconstrained(),
        MessagingSecretStrategy::post_quantum_non_interactive_handshake(),
    ));
    let app = deploy_app_without_messages(&mut env);
    let recipient = AztecAddress::from_field(8);

    env.private_context_at(app, |_| {
        let resolved = resolve_messaging_secret_strategy(
            AztecAddress::from_field(1),
            recipient,
            OnchainDeliveryMode::onchain_unconstrained(),
            no_handshake_with_a_post_quantum_recipient(),
        );
        assert_eq(resolved, ResolvedMessagingSecretStrategy::new_post_quantum_non_interactive_handshake());
    });
}

#[test(should_fail_with = "[existing-handshake, new-post-quantum-non-interactive-handshake] is available")]
unconstrained fn fails_when_the_configured_post_quantum_handshake_has_no_post_quantum_recipient() {
    let mut env = TestEnvironment::new_opts(TestEnvironmentOptions::new().with_default_messaging_secret_strategy(
        MessageDelivery::onchain_unconstrained(),
        MessagingSecretStrategy::post_quantum_non_interactive_handshake(),
    ));
    let app = deploy_app_without_messages(&mut env);

    env.private_context_at(app, |_| {
        let _ = resolve_messaging_secret_strategy(
            AztecAddress::from_field(1),
            AztecAddress::from_field(8),
            OnchainDeliveryMode::onchain_unconstrained(),
            no_handshake(),
        );
    });
}

#[test]
unconstrained fn applies_a_configured_recipient_tsk_strategy() {
    let mut env = TestEnvironment::new_opts(TestEnvironmentOptions::new().with_default_messaging_secret_strategy(
        MessageDelivery::onchain_unconstrained(),
        MessagingSecretStrategy::recipient_tsk(),
    ));
    let app = env.create_contract_account();
    let recipient = env.create_light_account();

    env.private_context_at(app, |_| {
        let resolved = resolve_messaging_secret_strategy(
            AztecAddress::from_field(1),
            recipient,
            OnchainDeliveryMode::onchain_unconstrained(),
            no_handshake(),
        );

        assert_eq(
            resolved,
            ResolvedMessagingSecretStrategy::recipient_tsk(get_recipient_tsk_pre_messaging_secret(recipient)),
        );
    });
}

#[test]
unconstrained fn applies_a_configured_arbitrary_secret_strategy() {
    let point = EmbeddedCurvePoint { x: 7, y: 11 };
    let mut env = TestEnvironment::new_opts(TestEnvironmentOptions::new().with_default_messaging_secret_strategy(
        MessageDelivery::onchain_unconstrained(),
        MessagingSecretStrategy::arbitrary_secret(point),
    ));
    let app = env.create_contract_account();
    let recipient = AztecAddress::from_field(8);

    env.private_context_at(app, |_| {
        let resolved = resolve_messaging_secret_strategy(
            AztecAddress::from_field(1),
            recipient,
            OnchainDeliveryMode::onchain_unconstrained(),
            no_handshake(),
        );
        assert_eq(
            resolved,
            ResolvedMessagingSecretStrategy::arbitrary_secret(compute_arbitrary_secret_pre_messaging_secret(
                point,
                app,
                recipient,
            )),
        );
    });
}

#[test(should_fail_with = "None of the messaging secret strategies [existing-handshake, arbitrary-secret] is available")]
unconstrained fn fails_when_the_configured_strategy_is_not_available() {
    let mut env = TestEnvironment::new_opts(TestEnvironmentOptions::new().with_default_messaging_secret_strategy(
        MessageDelivery::onchain_constrained(),
        MessagingSecretStrategy::arbitrary_secret(EmbeddedCurvePoint { x: 7, y: 11 }),
    ));
    let app = env.create_contract_account();

    env.private_context_at(app, |_| {
        let _ = resolve_messaging_secret_strategy(
            AztecAddress::from_field(1),
            AztecAddress::from_field(8),
            OnchainDeliveryMode::onchain_constrained(),
            no_handshake(),
        );
    });
}

#[test]
unconstrained fn reuses_an_existing_handshake_before_the_configured_strategy() {
    let mut env = TestEnvironment::new_opts(TestEnvironmentOptions::new().with_default_messaging_secret_strategy(
        MessageDelivery::onchain_constrained(),
        MessagingSecretStrategy::interactive_handshake(),
    ));
    let app = env.create_contract_account();
    let sender = env.create_light_account();
    let recipient = AztecAddress::from_field(8);

    env.private_context_at(app, |_| {
        let mode = OnchainDeliveryMode::onchain_constrained();
        assert_eq(
            resolve_messaging_secret_strategy(sender, recipient, mode, classical_handshake()),
            ResolvedMessagingSecretStrategy::existing_handshake(),
        );
        assert_eq(
            resolve_messaging_secret_strategy(sender, recipient, mode, no_handshake()),
            ResolvedMessagingSecretStrategy::new_interactive_handshake(),
        );
    });
}

#[test]
unconstrained fn applies_a_configured_arbitrary_secret_to_an_unconstrained_self_send() {
    let point = EmbeddedCurvePoint { x: 7, y: 11 };
    let mut env = TestEnvironment::new_opts(TestEnvironmentOptions::new().with_default_messaging_secret_strategy(
        MessageDelivery::onchain_unconstrained(),
        MessagingSecretStrategy::arbitrary_secret(point),
    ));
    let app = env.create_contract_account();
    let sender = env.create_light_account();

    env.private_context_at(app, |_| {
        let resolved = resolve_messaging_secret_strategy(
            sender,
            sender,
            OnchainDeliveryMode::onchain_unconstrained(),
            no_handshake(),
        );

        let pre_messaging_secret = compute_arbitrary_secret_pre_messaging_secret(point, app, sender);
        assert_eq(resolved, ResolvedMessagingSecretStrategy::arbitrary_secret(pre_messaging_secret));
    });
}
