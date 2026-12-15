use crate::{
    messages::delivery::handshake::INTERACTIVE_HANDSHAKE_REQUEST_KIND,
    oracle::resolve_custom_request::resolve_custom_request,
    protocol::{address::AztecAddress, traits::{FromField, ToField}},
    test::helpers::test_environment::{TestEnvironment, TestEnvironmentOptions},
};

#[test(should_fail_with = "no resolveCustomRequest hook is configured")]
unconstrained fn a_request_fails_without_the_option() {
    let mut env = TestEnvironment::new();
    let app = env.create_contract_account();
    let recipient = env.create_light_account();

    env.private_context_at(app, |context| {
        let _: [Field; 1] = resolve_custom_request(
            INTERACTIVE_HANDSHAKE_REQUEST_KIND,
            [recipient.to_field(), context.chain_id(), context.version()],
        );
    });
}

#[test(should_fail_with = "Not an interactive-handshake signature request")]
unconstrained fn a_request_of_another_kind_fails() {
    let mut env = TestEnvironment::new_opts(
        TestEnvironmentOptions::new().with_interactive_handshakes_signed(),
    );
    let app = env.create_contract_account();
    let recipient = env.create_light_account();

    env.private_context_at(app, |context| {
        let _: [Field; 1] = resolve_custom_request(
            INTERACTIVE_HANDSHAKE_REQUEST_KIND + 1,
            [recipient.to_field(), context.chain_id(), context.version()],
        );
    });
}

#[test(should_fail_with = "is not an account whose keys are held")]
unconstrained fn a_request_for_a_recipient_not_created_in_the_test_fails() {
    let mut env = TestEnvironment::new_opts(
        TestEnvironmentOptions::new().with_interactive_handshakes_signed(),
    );
    let app = env.create_contract_account();
    let recipient = AztecAddress::from_field(8);

    env.private_context_at(app, |context| {
        let _: [Field; 1] = resolve_custom_request(
            INTERACTIVE_HANDSHAKE_REQUEST_KIND,
            [recipient.to_field(), context.chain_id(), context.version()],
        );
    });
}
