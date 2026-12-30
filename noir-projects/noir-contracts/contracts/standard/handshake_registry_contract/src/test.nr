use crate::handshake_note::{find_handshake_secret, HandshakeNote};
use crate::handshake_secret::compute_handshake_secret_nullifier;
use crate::HandshakeRegistry;
use crate::recipient_signature::RecipientSignature;
use crate::sync::cursor::SyncCursor;
use crate::sync::discovered_handshakes::{get_all_discovered_handshakes, origin_block_numbers};
use crate::sync::handshake_registry_sync;

use aztec::{
    ephemeral::EphemeralArray,
    messages::delivery::{
        handshake::{
            AppSiloedHandshakeSecrets, GET_INCOMING_HANDSHAKES_SELECTOR, GET_OUTGOING_HANDSHAKES_SELECTOR,
            HandshakeDetails, IncomingHandshake, INTERACTIVE_HANDSHAKE_SELECTOR, NON_INTERACTIVE_HANDSHAKE_SELECTOR,
            OutgoingHandshake, POST_QUANTUM_NON_INTERACTIVE_HANDSHAKE_SELECTOR,
            VALIDATE_HANDSHAKE_FOR_CONSTRAINED_DELIVERY_SELECTOR,
        },
        MessageDelivery,
        messaging_secret_derivation::get_recipient_tsk_messaging_secret,
        raw_tag_from_secret_and_index,
        unconstrained_log_tag_from_raw_tag,
    },
    oracle::{nullifiers::check_nullifier_exists, tags::get_next_tagging_index},
    protocol::{
        address::AztecAddress,
        constants::{
            DOM_SEP__NON_INTERACTIVE_HANDSHAKE_LOG_TAG, MAX_NOTE_HASH_READ_REQUESTS_PER_CALL, MAX_NOTE_HASHES_PER_CALL,
            PRIVATE_LOG_SIZE_IN_FIELDS,
        },
        hash::{compute_log_tag, compute_siloed_private_log_first_field},
        traits::{FromField, ToField},
    },
    state_vars::{Map, Owned, PrivateSet, StateVariable},
    test::helpers::{
        post_quantum::{make_invalid_post_quantum_public_key, register_post_quantum_public_key},
        test_environment::{
            CallPrivateOptions, ExecuteUtilityOptions, PrivateContextOptions, TestEnvironment, TestEnvironmentOptions,
        },
        txe_oracles,
    },
};

use std::test::OracleMock;

unconstrained fn setup() -> (TestEnvironment, AztecAddress, AztecAddress, AztecAddress, AztecAddress) {
    setup_opts(TestEnvironmentOptions::new())
}

unconstrained fn setup_with_interactive_handshakes_signed() -> (TestEnvironment, AztecAddress, AztecAddress, AztecAddress, AztecAddress) {
    setup_opts(
        TestEnvironmentOptions::new().with_interactive_handshakes_signed(),
    )
}

unconstrained fn setup_opts(
    options: TestEnvironmentOptions,
) -> (TestEnvironment, AztecAddress, AztecAddress, AztecAddress, AztecAddress) {
    let mut env = TestEnvironment::new_opts(options);

    let sender = env.create_light_account();
    let other_sender = env.create_light_account();
    let recipient = env.create_light_account();

    let registry_address = env.deploy("HandshakeRegistry").without_initializer();

    (env, registry_address, sender, other_sender, recipient)
}

unconstrained fn setup_with_two_recipients() -> (TestEnvironment, AztecAddress, AztecAddress, AztecAddress, AztecAddress) {
    let mut env = TestEnvironment::new();

    let sender = env.create_light_account();
    let recipient_a = env.create_light_account();
    let recipient_b = env.create_light_account();

    let registry_address = env.deploy("HandshakeRegistry").without_initializer();

    (env, registry_address, sender, recipient_a, recipient_b)
}

unconstrained fn siloed_tag_at_index(registry_address: AztecAddress, messaging_secret: Field, index: u32) -> Field {
    compute_siloed_private_log_first_field(
        registry_address,
        unconstrained_log_tag_from_raw_tag(raw_tag_from_secret_and_index(messaging_secret, index)),
    )
}

unconstrained fn only_handshake(handshakes: EphemeralArray<OutgoingHandshake>) -> OutgoingHandshake {
    assert_eq(handshakes.len(), 1);
    handshakes.get(0)
}

unconstrained fn get_handshake_details(
    env: TestEnvironment,
    registry: AztecAddress,
    sender: AztecAddress,
    recipient: AztecAddress,
) -> HandshakeDetails {
    only_handshake(env.execute_utility_opts(
        [sender],
        ExecuteUtilityOptions::new().with_from(sender),
        HandshakeRegistry::at(registry).get_outgoing_handshakes(sender, recipient),
    ))
        .details
}

/// The sender secret of every note [`store_handshake_notes`] stores.
global STORED_NOTES_SENDER_SECRET: Field = 1;

/// Stores `count` non-interactive handshakes from `sender` to `recipient` in one transaction by inserting their notes
/// directly, with handshake secrets counting up from `first_handshake_secret`.
unconstrained fn store_handshake_notes(
    env: TestEnvironment,
    registry_address: AztecAddress,
    sender: AztecAddress,
    recipient: AztecAddress,
    first_handshake_secret: Field,
    count: u32,
) {
    let note_messages = env.private_context_at(registry_address, |context| {
        let anchor_block_number = context.get_anchor_block_header().block_number();
        let handshakes: Map<AztecAddress, Owned<PrivateSet<HandshakeNote, _>, _>, _> =
            StateVariable::new(context, HandshakeRegistry::storage_layout().handshakes.slot);
        let mut note_messages = BoundedVec::<_, MAX_NOTE_HASHES_PER_CALL>::new();
        for i in 0..count {
            let note = HandshakeNote::new(
                first_handshake_secret + i as Field,
                STORED_NOTES_SENDER_SECRET,
                HandshakeDetails::non_interactive(),
                anchor_block_number,
            );
            note_messages.push(handshakes.at(recipient).at(sender).insert(note));
        }
        note_messages
    });
    for i in 0..note_messages.len() {
        env.discover_note_at(registry_address, note_messages.get(i));
    }
}

/// Discovers the only handshake to `recipient` at a later block, returning the block number its fact originates at.
unconstrained fn origin_block_number_of_only_discovered_handshake(
    env: TestEnvironment,
    registry_address: AztecAddress,
    sender: AztecAddress,
    recipient: AztecAddress,
) -> u32 {
    // Advance the chain so the sync anchor is later than the block carrying the handshake log.
    env.mine_block();
    env.mine_block();

    let discovered = env.execute_utility_opts(
        [recipient],
        ExecuteUtilityOptions::new().with_from(sender),
        HandshakeRegistry::at(registry_address).get_incoming_handshakes(recipient),
    );
    assert_eq(discovered.len(), 1);

    // Ephemeral arrays are frame-scoped, so read the origins and extract the value inside the registry's context.
    env.utility_context_at(registry_address, |_| {
        let origins = origin_block_numbers(registry_address, recipient);
        assert_eq(origins.len(), 1);
        origins.get(0)
    })
}

// x = 3 is a non-residue for the curve, so this address has no corresponding address point.
global INVALID_RECIPIENT: AztecAddress = AztecAddress::from_field(3);

// An invalid recipient must not be able to keep senders from establishing handshakes with it, whichever their kind.
unconstrained fn assert_handshake_to_the_invalid_recipient_is_stored(
    env: TestEnvironment,
    registry_address: AztecAddress,
    sender: AztecAddress,
    returned_secrets: AppSiloedHandshakeSecrets,
    details: HandshakeDetails,
) {
    let registry = HandshakeRegistry::at(registry_address);
    let handshake = only_handshake(env.execute_utility_opts(
        [sender],
        ExecuteUtilityOptions::new().with_from(sender),
        registry.get_outgoing_handshakes(sender, INVALID_RECIPIENT),
    ));
    assert_eq(handshake, OutgoingHandshake { secrets: returned_secrets, details });
}

// aztec-nr's handshake module cannot import this contract because the contract depends on aztec-nr. Assert its selector
// constants match this contract's macro-generated interface so a signature change on either side fails here instead of
// silently drifting.
#[test]
unconstrained fn selectors_match_the_aztec_nr_handshake_module() {
    let registry = HandshakeRegistry::at(AztecAddress::from_field(1));
    let sender = AztecAddress::from_field(2);
    let recipient = AztecAddress::from_field(3);
    let secrets = AppSiloedHandshakeSecrets { pre_messaging_secret: 0, sender_only: 0 };

    assert_eq(registry.get_outgoing_handshakes(sender, recipient).selector, GET_OUTGOING_HANDSHAKES_SELECTOR);
    assert_eq(registry.non_interactive_handshake(sender, recipient).selector, NON_INTERACTIVE_HANDSHAKE_SELECTOR);
    assert_eq(registry.interactive_handshake(sender, recipient).selector, INTERACTIVE_HANDSHAKE_SELECTOR);
    assert_eq(
        registry.post_quantum_non_interactive_handshake(sender, recipient).selector,
        POST_QUANTUM_NON_INTERACTIVE_HANDSHAKE_SELECTOR,
    );
    assert_eq(
        registry.validate_handshake_for_constrained_delivery(sender, recipient, secrets).selector,
        VALIDATE_HANDSHAKE_FOR_CONSTRAINED_DELIVERY_SELECTOR,
    );
    assert_eq(registry.get_incoming_handshakes(recipient).selector, GET_INCOMING_HANDSHAKES_SELECTOR);
}

#[test]
unconstrained fn non_interactive_handshake_stores_handshake_for_sender_and_recipient() {
    let (env, registry_address, sender, _, recipient) = setup();
    let registry = HandshakeRegistry::at(registry_address);

    let returned_secrets = env.call_private(sender, registry.non_interactive_handshake(sender, recipient));

    let utility_secrets = only_handshake(env.execute_utility_opts(
        [sender],
        ExecuteUtilityOptions::new().with_from(sender),
        registry.get_outgoing_handshakes(sender, recipient),
    ))
        .secrets;
    assert_eq(utility_secrets.pre_messaging_secret, returned_secrets.pre_messaging_secret);
    assert_eq(utility_secrets.sender_only, returned_secrets.sender_only);
    assert(returned_secrets.pre_messaging_secret != 0, "returned pre messaging secret should be non-zero");
    assert(returned_secrets.sender_only != 0, "returned sender-only secret should be non-zero");

    env.call_private(sender, registry.validate_handshake_for_constrained_delivery(sender, recipient, returned_secrets));
}

#[test]
unconstrained fn non_interactive_handshake_is_classical_and_supports_constrained_delivery() {
    let (env, registry_address, sender, _, recipient) = setup();
    let registry = HandshakeRegistry::at(registry_address);

    let _ = env.call_private(sender, registry.non_interactive_handshake(sender, recipient));

    assert_eq(get_handshake_details(env, registry_address, sender, recipient), HandshakeDetails::non_interactive());
}

#[test]
unconstrained fn interactive_handshake_is_post_quantum_and_supports_constrained_delivery() {
    let (env, registry_address, sender, _, recipient) = setup_with_interactive_handshakes_signed();
    let registry = HandshakeRegistry::at(registry_address);

    let _ = env.call_private(sender, registry.interactive_handshake(sender, recipient));

    assert_eq(get_handshake_details(env, registry_address, sender, recipient), HandshakeDetails::interactive());
}

#[test]
unconstrained fn post_quantum_non_interactive_handshake_stores_handshake_for_sender_and_recipient() {
    let (env, registry_address, sender, _, recipient) = setup();
    let registry = HandshakeRegistry::at(registry_address);
    register_post_quantum_public_key(
        env,
        recipient,
        txe_oracles::derive_post_quantum_public_key(recipient),
    );

    let returned_secrets = env.call_private(sender, registry.post_quantum_non_interactive_handshake(sender, recipient));

    let utility_secrets = only_handshake(env.execute_utility_opts(
        [sender],
        ExecuteUtilityOptions::new().with_from(sender),
        registry.get_outgoing_handshakes(sender, recipient),
    ))
        .secrets;
    assert_eq(utility_secrets, returned_secrets);
    assert(returned_secrets.pre_messaging_secret != 0);
    assert(returned_secrets.sender_only != 0);
}

#[test]
unconstrained fn post_quantum_non_interactive_handshake_is_post_quantum_and_does_not_support_constrained_delivery() {
    let (env, registry_address, sender, _, recipient) = setup();
    let registry = HandshakeRegistry::at(registry_address);
    register_post_quantum_public_key(
        env,
        recipient,
        txe_oracles::derive_post_quantum_public_key(recipient),
    );

    let _ = env.call_private(sender, registry.post_quantum_non_interactive_handshake(sender, recipient));

    let details = get_handshake_details(env, registry_address, sender, recipient);
    assert_eq(details, HandshakeDetails::post_quantum_non_interactive());
    assert(!details.supports_constrained_delivery());
}

#[test(should_fail_with = "has not registered a post-quantum public key")]
unconstrained fn post_quantum_non_interactive_handshake_requires_the_recipient_post_quantum_public_key() {
    let (env, registry_address, sender, _, recipient) = setup();
    let registry = HandshakeRegistry::at(registry_address);

    let _ = env.call_private(sender, registry.post_quantum_non_interactive_handshake(sender, recipient));
}

// A recipient with an invalid key must not be able to keep senders from establishing handshakes with them: the
// handshake is established, but the recipient cannot discover it.
#[test]
unconstrained fn post_quantum_handshake_with_an_invalid_post_quantum_public_key_is_not_discovered() {
    let (env, registry_address, sender, _, recipient) = setup();
    let registry = HandshakeRegistry::at(registry_address);
    register_post_quantum_public_key(env, recipient, make_invalid_post_quantum_public_key());

    let _ = env.call_private(sender, registry.post_quantum_non_interactive_handshake(sender, recipient));

    let _ = only_handshake(env.execute_utility_opts(
        [sender],
        ExecuteUtilityOptions::new().with_from(sender),
        registry.get_outgoing_handshakes(sender, recipient),
    ));
    let discovered = env.execute_utility_opts(
        [recipient],
        ExecuteUtilityOptions::new().with_from(sender),
        registry.get_incoming_handshakes(recipient),
    );
    assert_eq(discovered.len(), 0);
}

#[test]
unconstrained fn non_interactive_handshake_to_an_invalid_recipient_is_established() {
    let (env, registry_address, sender, _, _) = setup();
    let registry = HandshakeRegistry::at(registry_address);

    let returned_secrets = env.call_private(sender, registry.non_interactive_handshake(sender, INVALID_RECIPIENT));

    assert_handshake_to_the_invalid_recipient_is_stored(
        env,
        registry_address,
        sender,
        returned_secrets,
        HandshakeDetails::non_interactive(),
    );
    env.call_private(
        sender,
        registry.validate_handshake_for_constrained_delivery(sender, INVALID_RECIPIENT, returned_secrets),
    );
}

#[test]
unconstrained fn post_quantum_non_interactive_handshake_to_an_invalid_recipient_is_established() {
    let (env, registry_address, sender, _, _) = setup();
    let registry = HandshakeRegistry::at(registry_address);

    let returned_secrets =
        env.call_private(sender, registry.post_quantum_non_interactive_handshake(sender, INVALID_RECIPIENT));

    assert_handshake_to_the_invalid_recipient_is_stored(
        env,
        registry_address,
        sender,
        returned_secrets,
        HandshakeDetails::post_quantum_non_interactive(),
    );
}

// TXE configures no `resolveCustomRequest` resolver (see `interactive_handshake_requires_a_resolver`), so this only
// succeeds if the registry does not ask for a signature.
#[test]
unconstrained fn interactive_handshake_to_an_invalid_recipient_is_established_without_a_signature() {
    let (env, registry_address, sender, _, _) = setup();
    let registry = HandshakeRegistry::at(registry_address);

    let returned_secrets = env.call_private(sender, registry.interactive_handshake(sender, INVALID_RECIPIENT));

    assert_handshake_to_the_invalid_recipient_is_stored(
        env,
        registry_address,
        sender,
        returned_secrets,
        HandshakeDetails::interactive(),
    );
    env.call_private(
        sender,
        registry.validate_handshake_for_constrained_delivery(sender, INVALID_RECIPIENT, returned_secrets),
    );
}

// `interactive_handshake` must obtain the recipient's signature from a `resolveCustomRequest` resolver before
// storing anything. The TXE test environment configures no such resolver unless the test opts in, so the call fails at
// the resolver hop.
#[test(should_fail_with = "no resolveCustomRequest hook is configured")]
unconstrained fn interactive_handshake_requires_a_resolver() {
    let (env, registry_address, sender, _, recipient) = setup();
    let registry = HandshakeRegistry::at(registry_address);

    let _ = env.call_private(sender, registry.interactive_handshake(sender, recipient));
}

#[test]
unconstrained fn interactive_handshakes_requested_from_an_inlined_private_context_are_signed() {
    let (env, registry_address, _, _, recipient) = setup_with_interactive_handshakes_signed();

    env.private_context_at(registry_address, |context| {
        let response = RecipientSignature::request(recipient, context.chain_id(), context.version());
        response.verify(recipient, context.chain_id(), context.version(), registry_address);
    });
}

// The handshake tag depends only on the recipient, so multiple senders posting to
// the same recipient land under the same log tag.
#[test]
unconstrained fn two_senders_to_same_recipient_share_tag() {
    let (env, registry_address, sender, other_sender, recipient) = setup();
    let registry = HandshakeRegistry::at(registry_address);

    let _ = env.call_private(sender, registry.non_interactive_handshake(sender, recipient));
    let logs_first = txe_oracles::get_last_tx_effects().private_logs;
    assert_eq(logs_first.len(), 2);

    let _ = env.call_private(other_sender, registry.non_interactive_handshake(other_sender, recipient));
    let logs_second = txe_oracles::get_last_tx_effects().private_logs;
    assert_eq(logs_second.len(), 2);

    let raw_tag = compute_log_tag(
        recipient.to_field(),
        DOM_SEP__NON_INTERACTIVE_HANDSHAKE_LOG_TAG,
    );
    let expected_siloed_tag = compute_siloed_private_log_first_field(registry_address, raw_tag);

    // The handshake log (index 0) is uniformly sized.
    assert_eq(logs_first.get(0).len(), PRIVATE_LOG_SIZE_IN_FIELDS);
    assert_eq(logs_second.get(0).len(), PRIVATE_LOG_SIZE_IN_FIELDS);
    assert_eq(logs_first.get(0).get(0), expected_siloed_tag);
    assert_eq(logs_second.get(0).get(0), expected_siloed_tag);

    // Different handshakes start their logs with different ephemeral public keys even under the same tag.
    assert(logs_first.get(0).get(1) != logs_second.get(0).get(1), "ephemeral public keys should differ across senders");
}

// Re-handshaking for the same `(sender, recipient)` keeps the prior handshake and produces
// distinct `S` (hence distinct pre messaging secrets for the same caller).
#[test]
unconstrained fn rehandshake_keeps_previous_handshake_and_returns_latest_first() {
    let (env, registry_address, sender, _, recipient) = setup();
    let registry = HandshakeRegistry::at(registry_address);

    let secrets_first = env.call_private(sender, registry.non_interactive_handshake(sender, recipient));
    let logs_first = txe_oracles::get_last_tx_effects().private_logs;
    assert_eq(logs_first.len(), 2);

    let secrets_second = env.call_private(sender, registry.non_interactive_handshake(sender, recipient));
    let logs_second = txe_oracles::get_last_tx_effects().private_logs;
    assert_eq(logs_second.len(), 2);

    let raw_tag = compute_log_tag(
        recipient.to_field(),
        DOM_SEP__NON_INTERACTIVE_HANDSHAKE_LOG_TAG,
    );
    let expected_siloed_tag = compute_siloed_private_log_first_field(registry_address, raw_tag);

    // Both handshake logs are uniformly sized, and share the same tag.
    assert_eq(logs_first.get(0).len(), PRIVATE_LOG_SIZE_IN_FIELDS);
    assert_eq(logs_second.get(0).len(), PRIVATE_LOG_SIZE_IN_FIELDS);
    assert_eq(logs_first.get(0).get(0), expected_siloed_tag);
    assert_eq(logs_second.get(0).get(0), expected_siloed_tag);

    // Different handshakes start their logs with different ephemeral public keys even under the same tag.
    assert(
        logs_first.get(0).get(1) != logs_second.get(0).get(1),
        "ephemeral public keys should differ across handshakes",
    );

    // Same caller and same `(sender, recipient)`, but two distinct raw `S` produce two distinct silos
    assert(
        secrets_first.pre_messaging_secret != secrets_second.pre_messaging_secret,
        "successive handshakes should produce distinct pre messaging secrets",
    );

    let handshakes = env.execute_utility_opts(
        [sender],
        ExecuteUtilityOptions::new().with_from(sender),
        registry.get_outgoing_handshakes(sender, recipient),
    );
    assert_eq(handshakes.len(), 2);
    assert_eq(handshakes.get(0).secrets, secrets_second);
    assert_eq(handshakes.get(1).secrets, secrets_first);
}

#[test]
unconstrained fn validate_handshake_accepts_an_earlier_handshake_of_the_pair() {
    let (env, registry_address, sender, _, recipient) = setup();
    let registry = HandshakeRegistry::at(registry_address);

    let secrets_first = env.call_private(sender, registry.non_interactive_handshake(sender, recipient));
    let _ = env.call_private(sender, registry.non_interactive_handshake(sender, recipient));

    env.call_private(sender, registry.validate_handshake_for_constrained_delivery(sender, recipient, secrets_first));
}

#[test]
unconstrained fn storing_a_handshake_nullifies_no_earlier_handshake() {
    let (env, registry_address, sender, _, recipient) = setup();
    let registry = HandshakeRegistry::at(registry_address);

    let _ = env.call_private(sender, registry.non_interactive_handshake(sender, recipient));
    let _ = env.call_private(sender, registry.non_interactive_handshake(sender, recipient));

    // The nullifiers every transaction emits and the handshake secret's.
    assert_eq(txe_oracles::get_last_tx_effects().nullifiers.len(), 2);
}

#[test]
unconstrained fn get_outgoing_handshakes_returns_every_handshake_of_the_pair_newest_first() {
    let (env, registry_address, sender, _, recipient) = setup();
    let registry = HandshakeRegistry::at(registry_address);

    register_post_quantum_public_key(
        env,
        recipient,
        txe_oracles::derive_post_quantum_public_key(recipient),
    );

    let unconstrained_secrets =
        env.call_private(sender, registry.post_quantum_non_interactive_handshake(sender, recipient));
    let older_secrets = env.call_private(sender, registry.non_interactive_handshake(sender, recipient));
    let newer_secrets = env.call_private(sender, registry.non_interactive_handshake(sender, recipient));

    let handshakes = env.execute_utility_opts(
        [sender],
        ExecuteUtilityOptions::new().with_from(sender),
        registry.get_outgoing_handshakes(sender, recipient),
    );
    assert_eq(handshakes.len(), 3);
    assert_eq(handshakes.get(0).secrets, newer_secrets);
    assert_eq(handshakes.get(1).secrets, older_secrets);
    assert_eq(handshakes.get(2).secrets, unconstrained_secrets);
    assert(!handshakes.get(2).details.supports_constrained_delivery());
}

#[test(should_fail_with = "the handshake does not support constrained delivery")]
unconstrained fn validate_handshake_rejects_a_handshake_that_does_not_support_constrained_delivery() {
    let (env, registry_address, sender, _, recipient) = setup();
    let registry = HandshakeRegistry::at(registry_address);
    register_post_quantum_public_key(
        env,
        recipient,
        txe_oracles::derive_post_quantum_public_key(recipient),
    );

    let secrets = env.call_private(sender, registry.post_quantum_non_interactive_handshake(sender, recipient));

    env.call_private(sender, registry.validate_handshake_for_constrained_delivery(sender, recipient, secrets));
}

#[test]
unconstrained fn validate_handshake_accepts_the_matching_handshake_of_two() {
    let (env, registry_address, sender, _, recipient) = setup();
    let registry = HandshakeRegistry::at(registry_address);

    register_post_quantum_public_key(
        env,
        recipient,
        txe_oracles::derive_post_quantum_public_key(recipient),
    );

    let _ = env.call_private(sender, registry.post_quantum_non_interactive_handshake(sender, recipient));
    let secrets = env.call_private(sender, registry.non_interactive_handshake(sender, recipient));

    env.call_private(sender, registry.validate_handshake_for_constrained_delivery(sender, recipient, secrets));
}

#[test]
unconstrained fn validate_handshake_finds_its_handshake_among_more_notes_than_a_private_function_can_read() {
    let (env, registry_address, sender, _, recipient) = setup();
    let registry = HandshakeRegistry::at(registry_address);

    store_handshake_notes(
        env,
        registry_address,
        sender,
        recipient,
        1000,
        MAX_NOTE_HASH_READ_REQUESTS_PER_CALL,
    );
    let secrets = env.call_private(sender, registry.non_interactive_handshake(sender, recipient));

    env.call_private(sender, registry.validate_handshake_for_constrained_delivery(sender, recipient, secrets));
}

/// The app-siloed secrets for `caller` of the note [`store_handshake_notes`] stores with `handshake_secret`.
unconstrained fn stored_note_secrets(handshake_secret: Field, caller: AztecAddress) -> AppSiloedHandshakeSecrets {
    // The anchor block number takes no part in the app-siloed secrets.
    HandshakeNote::new(
        handshake_secret,
        STORED_NOTES_SENDER_SECRET,
        HandshakeDetails::non_interactive(),
        0,
    )
        .app_siloed_secrets_for(caller)
}

/// Runs [`find_handshake_secret`] over the handshakes from `sender` to `recipient`, for `caller`.
unconstrained fn find_handshake_secret_of_pair(
    env: TestEnvironment,
    registry_address: AztecAddress,
    sender: AztecAddress,
    recipient: AztecAddress,
    caller: AztecAddress,
    secrets: AppSiloedHandshakeSecrets,
) -> Option<Field> {
    env.utility_context_at(registry_address, |context| {
        let handshakes: Map<AztecAddress, Owned<PrivateSet<HandshakeNote, _>, _>, _> =
            StateVariable::new(context, HandshakeRegistry::storage_layout().handshakes.slot);
        let pair = handshakes.at(recipient).at(sender);
        find_handshake_secret(pair.storage_slot, pair.owner, caller, secrets)
    })
}

#[test]
unconstrained fn find_handshake_secret_finds_nothing_without_handshakes() {
    let (env, registry_address, sender, _, recipient) = setup();

    assert(find_handshake_secret_of_pair(
        env,
        registry_address,
        sender,
        recipient,
        sender,
        stored_note_secrets(1000, sender),
    )
        .is_none());
}

#[test]
unconstrained fn find_handshake_secret_finds_the_handshake_whose_secrets_match() {
    let (env, registry_address, sender, _, recipient) = setup();
    store_handshake_notes(env, registry_address, sender, recipient, 1000, 3);

    assert_eq(
        find_handshake_secret_of_pair(
            env,
            registry_address,
            sender,
            recipient,
            sender,
            stored_note_secrets(1001, sender),
        ),
        Option::some(1001),
    );
}

#[test]
unconstrained fn find_handshake_secret_finds_a_handshake_among_more_notes_than_a_private_function_can_read() {
    let (env, registry_address, sender, _, recipient) = setup();
    store_handshake_notes(
        env,
        registry_address,
        sender,
        recipient,
        1000,
        MAX_NOTE_HASH_READ_REQUESTS_PER_CALL,
    );
    let last_handshake_secret = 1000 + MAX_NOTE_HASH_READ_REQUESTS_PER_CALL as Field;
    store_handshake_notes(
        env,
        registry_address,
        sender,
        recipient,
        last_handshake_secret,
        1,
    );

    assert_eq(
        find_handshake_secret_of_pair(
            env,
            registry_address,
            sender,
            recipient,
            sender,
            stored_note_secrets(last_handshake_secret, sender),
        ),
        Option::some(last_handshake_secret),
    );
}

#[test]
unconstrained fn find_handshake_secret_finds_nothing_among_handshakes_without_a_match() {
    let (env, registry_address, sender, _, recipient) = setup();
    store_handshake_notes(env, registry_address, sender, recipient, 1000, 3);

    assert(find_handshake_secret_of_pair(
        env,
        registry_address,
        sender,
        recipient,
        sender,
        stored_note_secrets(999, sender),
    )
        .is_none());
}

#[test]
unconstrained fn find_handshake_secret_does_not_match_secrets_siloed_to_another_caller() {
    let (env, registry_address, sender, other_sender, recipient) = setup();
    store_handshake_notes(env, registry_address, sender, recipient, 1000, 1);

    assert(find_handshake_secret_of_pair(
        env,
        registry_address,
        sender,
        recipient,
        sender,
        stored_note_secrets(1000, other_sender),
    )
        .is_none());
}

#[test]
unconstrained fn find_handshake_secret_does_not_search_the_handshakes_of_another_sender() {
    let (env, registry_address, sender, other_sender, recipient) = setup();
    store_handshake_notes(env, registry_address, other_sender, recipient, 1000, 1);

    assert(find_handshake_secret_of_pair(
        env,
        registry_address,
        sender,
        recipient,
        sender,
        stored_note_secrets(1000, sender),
    )
        .is_none());
}

#[test(should_fail_with = "the handshake does not support constrained delivery")]
unconstrained fn validate_handshake_rejects_the_matching_handshake_of_two_without_constrained_delivery_support() {
    let (env, registry_address, sender, _, recipient) = setup();
    let registry = HandshakeRegistry::at(registry_address);

    register_post_quantum_public_key(
        env,
        recipient,
        txe_oracles::derive_post_quantum_public_key(recipient),
    );

    let secrets = env.call_private(sender, registry.post_quantum_non_interactive_handshake(sender, recipient));
    let _ = env.call_private(sender, registry.non_interactive_handshake(sender, recipient));

    env.call_private(sender, registry.validate_handshake_for_constrained_delivery(sender, recipient, secrets));
}

#[test]
unconstrained fn different_recipients_have_different_tags() {
    let (env, registry_address, sender, recipient_a, recipient_b) = setup_with_two_recipients();
    let registry = HandshakeRegistry::at(registry_address);

    let _ = env.call_private(sender, registry.non_interactive_handshake(sender, recipient_a));
    let logs_a = txe_oracles::get_last_tx_effects().private_logs;
    assert_eq(logs_a.len(), 2);

    let _ = env.call_private(sender, registry.non_interactive_handshake(sender, recipient_b));
    let logs_b = txe_oracles::get_last_tx_effects().private_logs;
    assert_eq(logs_b.len(), 2);

    let tag_a = compute_log_tag(
        recipient_a.to_field(),
        DOM_SEP__NON_INTERACTIVE_HANDSHAKE_LOG_TAG,
    );
    let tag_b = compute_log_tag(
        recipient_b.to_field(),
        DOM_SEP__NON_INTERACTIVE_HANDSHAKE_LOG_TAG,
    );
    assert(tag_a != tag_b, "recipient-keyed tags must differ");

    assert(logs_a.get(0).get(0) != logs_b.get(0).get(0), "tags in logs differ");
}

#[test]
unconstrained fn sender_note_is_delivered_with_the_sender_tsk_secret() {
    let (env, registry_address, sender, _, recipient) = setup();
    let registry = HandshakeRegistry::at(registry_address);

    let _ = env.call_private(sender, registry.non_interactive_handshake(sender, recipient));
    let first_logs = txe_oracles::get_last_tx_effects().private_logs;
    assert_eq(first_logs.len(), 2);

    let _ = env.call_private(sender, registry.non_interactive_handshake(sender, recipient));
    let second_logs = txe_oracles::get_last_tx_effects().private_logs;
    assert_eq(second_logs.len(), 2);

    let messaging_secret = env.private_context_at(registry_address, |_| get_recipient_tsk_messaging_secret(sender));
    // Each handshake's transaction emits the handshake message and then the sender's note, the next message delivered
    // with the sender's tsk secret.
    assert_eq(first_logs.get(1).get(0), siloed_tag_at_index(registry_address, messaging_secret, 0));
    assert_eq(second_logs.get(1).get(0), siloed_tag_at_index(registry_address, messaging_secret, 1));
}

#[test]
unconstrained fn validate_handshake_emits_no_notes_nullifiers_or_logs() {
    let (env, registry_address, sender, _, recipient) = setup();
    let registry = HandshakeRegistry::at(registry_address);

    let secrets = env.call_private(sender, registry.non_interactive_handshake(sender, recipient));
    env.call_private(sender, registry.validate_handshake_for_constrained_delivery(sender, recipient, secrets));

    let effects = txe_oracles::get_last_tx_effects();
    assert_eq(effects.note_hashes.len(), 0);
    // The only nullifier is the one every transaction emits.
    assert_eq(effects.nullifiers.len(), 1);
    assert_eq(effects.private_logs.len(), 0);
}

#[test]
unconstrained fn one_sender_can_have_active_handshakes_with_many_recipients() {
    let (env, registry_address, sender, recipient_a, recipient_b) = setup_with_two_recipients();
    let registry = HandshakeRegistry::at(registry_address);

    let secrets_a = env.call_private(sender, registry.non_interactive_handshake(sender, recipient_a));
    let secrets_b = env.call_private(sender, registry.non_interactive_handshake(sender, recipient_b));

    assert(
        secrets_a.pre_messaging_secret != secrets_b.pre_messaging_secret,
        "separate recipient handshakes should produce distinct secrets",
    );

    let retrieved_a = only_handshake(env.execute_utility_opts(
        [sender],
        ExecuteUtilityOptions::new().with_from(sender),
        registry.get_outgoing_handshakes(sender, recipient_a),
    ))
        .secrets;
    let retrieved_b = only_handshake(env.execute_utility_opts(
        [sender],
        ExecuteUtilityOptions::new().with_from(sender),
        registry.get_outgoing_handshakes(sender, recipient_b),
    ))
        .secrets;

    assert_eq(retrieved_a.pre_messaging_secret, secrets_a.pre_messaging_secret);
    assert_eq(retrieved_a.sender_only, secrets_a.sender_only);
    assert_eq(retrieved_b.pre_messaging_secret, secrets_b.pre_messaging_secret);
    assert_eq(retrieved_b.sender_only, secrets_b.sender_only);

    env.call_private(sender, registry.validate_handshake_for_constrained_delivery(sender, recipient_a, secrets_a));
    env.call_private(sender, registry.validate_handshake_for_constrained_delivery(sender, recipient_b, secrets_b));
}

#[test]
unconstrained fn get_outgoing_handshakes_returns_empty_for_wrong_sender() {
    let (env, registry_address, sender, other_sender, recipient) = setup();
    let registry = HandshakeRegistry::at(registry_address);

    let _ = env.call_private(sender, registry.non_interactive_handshake(sender, recipient));

    assert_eq(
        env
            .execute_utility_opts(
                [sender, other_sender],
                ExecuteUtilityOptions::new().with_from(sender),
                registry.get_outgoing_handshakes(other_sender, recipient),
            )
            .len(),
        0,
    );
}

#[test]
unconstrained fn get_outgoing_handshakes_returns_empty_for_wrong_recipient() {
    let (env, registry_address, sender, recipient_a, recipient_b) = setup_with_two_recipients();
    let registry = HandshakeRegistry::at(registry_address);

    let _ = env.call_private(sender, registry.non_interactive_handshake(sender, recipient_a));

    assert_eq(
        env
            .execute_utility_opts(
                [sender],
                ExecuteUtilityOptions::new().with_from(sender),
                registry.get_outgoing_handshakes(sender, recipient_b),
            )
            .len(),
        0,
    );
}

#[test(should_fail_with = "no matching handshake")]
unconstrained fn validate_handshake_rejects_wrong_sender() {
    let (env, registry_address, sender, other_sender, recipient) = setup();
    let registry = HandshakeRegistry::at(registry_address);

    let secrets = env.call_private(sender, registry.non_interactive_handshake(sender, recipient));
    let _ = env.call_private(other_sender, registry.non_interactive_handshake(other_sender, recipient));

    env.call_private_opts(
        sender,
        CallPrivateOptions::new().with_additional_scopes([other_sender]),
        registry.validate_handshake_for_constrained_delivery(other_sender, recipient, secrets),
    );
}

#[test(should_fail_with = "no matching handshake")]
unconstrained fn validate_handshake_rejects_wrong_recipient() {
    let (env, registry_address, sender, recipient_a, recipient_b) = setup_with_two_recipients();
    let registry = HandshakeRegistry::at(registry_address);

    let secrets = env.call_private(sender, registry.non_interactive_handshake(sender, recipient_a));
    let _ = env.call_private(sender, registry.non_interactive_handshake(sender, recipient_b));

    env.call_private(sender, registry.validate_handshake_for_constrained_delivery(sender, recipient_b, secrets));
}

// Storing a handshake requires the nullifier hiding key of its `sender`, so a caller can only store a handshake for a
// `sender` whose keys it holds. Passing a different account as the `sender` therefore fails.
#[test(should_fail_with = "Public keys not registered for account")]
unconstrained fn non_interactive_handshake_rejects_other_sender() {
    let (env, registry_address, sender, other_sender, recipient) = setup();
    let registry = HandshakeRegistry::at(registry_address);

    let _ = env.call_private(sender, registry.non_interactive_handshake(other_sender, recipient));
}

// Counterpart with `non_interactive_handshake_rejects_other_sender`: with `other_sender` added to additional scopes,
// the caller has access to that account's nullifier hiding key, and the call succeeds.
#[test]
unconstrained fn non_interactive_handshake_accepts_other_sender_in_additional_scopes() {
    let (env, registry_address, sender, other_sender, recipient) = setup();
    let registry = HandshakeRegistry::at(registry_address);

    let _ = env.call_private_opts(
        sender,
        CallPrivateOptions::new().with_additional_scopes([other_sender]),
        registry.non_interactive_handshake(other_sender, recipient),
    );
}

#[test]
unconstrained fn get_outgoing_handshakes_differs_per_msg_sender() {
    let (env, registry_address, sender, other_sender, recipient) = setup();
    let registry = HandshakeRegistry::at(registry_address);

    let sender_secrets = env.call_private(sender, registry.non_interactive_handshake(sender, recipient));
    let other_sender_secrets = only_handshake(env.execute_utility_opts(
        [sender],
        ExecuteUtilityOptions::new().with_from(other_sender),
        registry.get_outgoing_handshakes(sender, recipient),
    ))
        .secrets;

    assert(
        sender_secrets.pre_messaging_secret != other_sender_secrets.pre_messaging_secret,
        "different callers should receive different siloed secrets",
    );
    assert(
        sender_secrets.sender_only != other_sender_secrets.sender_only,
        "different callers should receive different sender-only secrets",
    );
}

#[test]
unconstrained fn validate_handshake_accepts_secret_siloed_for_msg_sender() {
    let (env, registry_address, sender, other_sender, recipient) = setup();
    let registry = HandshakeRegistry::at(registry_address);

    let _ = env.call_private(sender, registry.non_interactive_handshake(sender, recipient));
    let other_sender_secrets = only_handshake(env.execute_utility_opts(
        [sender],
        ExecuteUtilityOptions::new().with_from(other_sender),
        registry.get_outgoing_handshakes(sender, recipient),
    ))
        .secrets;

    // `validate_handshake_for_constrained_delivery` reads a note owned by `sender`, which other_sender's PXE only sees
    // with `sender` in its scopes.
    env.call_private_opts(
        other_sender,
        CallPrivateOptions::new().with_additional_scopes([sender]),
        registry.validate_handshake_for_constrained_delivery(sender, recipient, other_sender_secrets),
    );
}

#[test(should_fail_with = "no matching handshake")]
unconstrained fn validate_handshake_rejects_secret_siloed_for_different_msg_sender() {
    let (env, registry_address, sender, other_sender, recipient) = setup();
    let registry = HandshakeRegistry::at(registry_address);

    let sender_secrets = env.call_private(sender, registry.non_interactive_handshake(sender, recipient));

    env.call_private_opts(
        other_sender,
        CallPrivateOptions::new().with_additional_scopes([sender]),
        registry.validate_handshake_for_constrained_delivery(sender, recipient, sender_secrets),
    );
}

// Tampering with the returned secret must not validate. `+ 1` on a Field is guaranteed to produce a
// different value.
#[test(should_fail_with = "no matching handshake")]
unconstrained fn validate_handshake_rejects_wrong_secret() {
    let (env, registry_address, sender, _, recipient) = setup();
    let registry = HandshakeRegistry::at(registry_address);

    let secrets = env.call_private(sender, registry.non_interactive_handshake(sender, recipient));

    env.call_private(
        sender,
        registry.validate_handshake_for_constrained_delivery(
            sender,
            recipient,
            AppSiloedHandshakeSecrets {
                pre_messaging_secret: secrets.pre_messaging_secret + 1,
                sender_only: secrets.sender_only,
            },
        ),
    );
}

#[test(should_fail_with = "no matching handshake")]
unconstrained fn validate_handshake_rejects_wrong_sender_only_secret() {
    let (env, registry_address, sender, _, recipient) = setup();
    let registry = HandshakeRegistry::at(registry_address);

    let secrets = env.call_private(sender, registry.non_interactive_handshake(sender, recipient));

    env.call_private(
        sender,
        registry.validate_handshake_for_constrained_delivery(
            sender,
            recipient,
            AppSiloedHandshakeSecrets {
                pre_messaging_secret: secrets.pre_messaging_secret,
                sender_only: secrets.sender_only + 1,
            },
        ),
    );
}

#[test(should_fail_with = "no matching handshake")]
unconstrained fn validate_handshake_panics_when_no_handshake() {
    let (env, registry_address, sender, _, recipient) = setup();
    let registry = HandshakeRegistry::at(registry_address);

    env.call_private(
        sender,
        registry.validate_handshake_for_constrained_delivery(
            sender,
            recipient,
            AppSiloedHandshakeSecrets { pre_messaging_secret: 1, sender_only: 1 },
        ),
    );
}

#[test]
unconstrained fn non_interactive_handshake_is_discovered_by_recipient() {
    let (env, registry_address, sender, _, recipient) = setup();
    let registry = HandshakeRegistry::at(registry_address);

    let returned_secrets = env.call_private(sender, registry.non_interactive_handshake(sender, recipient));

    let discovered = env.execute_utility_opts(
        [recipient],
        ExecuteUtilityOptions::new().with_from(sender),
        registry.get_incoming_handshakes(recipient),
    );

    // The recipient's discovery yields the pre messaging secret that the sender got for the same caller, and the
    // details the registry stored the handshake with.
    assert_eq(discovered.len(), 1);
    assert_eq(
        discovered.get(0),
        IncomingHandshake {
            pre_messaging_secret: returned_secrets.pre_messaging_secret,
            details: get_handshake_details(env, registry_address, sender, recipient),
        },
    );

    // The custom sync hook also discovers the notes the registry delivers.
    let utility_secrets = only_handshake(env.execute_utility_opts(
        [sender],
        ExecuteUtilityOptions::new().with_from(sender),
        registry.get_outgoing_handshakes(sender, recipient),
    ))
        .secrets;
    assert_eq(utility_secrets.pre_messaging_secret, returned_secrets.pre_messaging_secret);
    assert_eq(utility_secrets.sender_only, returned_secrets.sender_only);
}

#[test]
unconstrained fn interactive_handshake_is_discovered_by_recipient() {
    let (env, registry_address, sender, _, recipient) = setup_with_interactive_handshakes_signed();
    let registry = HandshakeRegistry::at(registry_address);

    let returned_secrets = env.call_private(sender, registry.interactive_handshake(sender, recipient));

    let discovered = env.execute_utility_opts(
        [recipient],
        ExecuteUtilityOptions::new().with_from(sender),
        registry.get_incoming_handshakes(recipient),
    );

    // The recipient's discovery yields the pre messaging secret that the sender got for the same caller, and the
    // details the registry stored the handshake with.
    assert_eq(discovered.len(), 1);
    assert_eq(
        discovered.get(0),
        IncomingHandshake {
            pre_messaging_secret: returned_secrets.pre_messaging_secret,
            details: get_handshake_details(env, registry_address, sender, recipient),
        },
    );
}

// The recipient finds the interactive handshake message as they do the messages they send themselves, so its tag must
// not be one that a message of theirs already has.
#[test]
unconstrained fn interactive_handshake_message_takes_an_index_the_recipient_has_not_used() {
    let (env, registry_address, sender, _, recipient) = setup_with_interactive_handshakes_signed();
    let registry = HandshakeRegistry::at(registry_address);

    // Establishing a handshake as a sender delivers the recipient's own note with their tsk secret, at index 0.
    let _ = env.call_private(recipient, registry.non_interactive_handshake(recipient, sender));

    let _ = env.call_private(sender, registry.interactive_handshake(sender, recipient));
    let handshake_logs = txe_oracles::get_last_tx_effects().private_logs;

    let messaging_secret = env.private_context_at(registry_address, |_| get_recipient_tsk_messaging_secret(recipient));
    // The handshake's transaction emits the interactive handshake message and then the sender's note.
    assert_eq(handshake_logs.get(0).get(0), siloed_tag_at_index(registry_address, messaging_secret, 1));
}

// The private context is a transaction being built: the indexes it takes are not in the stores until it is sent.
#[test]
unconstrained fn interactive_handshake_message_takes_an_index_the_tx_has_not_used() {
    let (env, registry_address, _, _, recipient) = setup_with_interactive_handshakes_signed();

    env.private_context_at(registry_address, |context| {
        let messaging_secret = get_recipient_tsk_messaging_secret(recipient);
        // As the note of a handshake that the recipient establishes as sender does.
        let index_taken_before = get_next_tagging_index(messaging_secret, MessageDelivery::onchain_unconstrained());

        let message = RecipientSignature::request(recipient, context.chain_id(), context.version())
            .interactive_handshake_message;
        assert_eq(message.raw_tag, raw_tag_from_secret_and_index(messaging_secret, index_taken_before + 1));

        let index_taken_after = get_next_tagging_index(messaging_secret, MessageDelivery::onchain_unconstrained());
        assert_eq(index_taken_after, index_taken_before + 2);
    });
}

#[test]
unconstrained fn post_quantum_non_interactive_handshake_is_discovered_by_recipient() {
    let (env, registry_address, sender, _, recipient) = setup();
    let registry = HandshakeRegistry::at(registry_address);
    register_post_quantum_public_key(
        env,
        recipient,
        txe_oracles::derive_post_quantum_public_key(recipient),
    );

    let returned_secrets = env.call_private(sender, registry.post_quantum_non_interactive_handshake(sender, recipient));

    let discovered = env.execute_utility_opts(
        [recipient],
        ExecuteUtilityOptions::new().with_from(sender),
        registry.get_incoming_handshakes(recipient),
    );
    assert_eq(discovered.len(), 1);
    assert_eq(
        discovered.get(0),
        IncomingHandshake {
            pre_messaging_secret: returned_secrets.pre_messaging_secret,
            details: HandshakeDetails::post_quantum_non_interactive(),
        },
    );
}

#[test]
unconstrained fn post_quantum_and_classical_handshakes_to_the_same_recipient_are_both_discovered() {
    let (env, registry_address, sender, other_sender, recipient) = setup();
    let registry = HandshakeRegistry::at(registry_address);
    register_post_quantum_public_key(
        env,
        recipient,
        txe_oracles::derive_post_quantum_public_key(recipient),
    );

    let post_quantum_secrets =
        env.call_private(sender, registry.post_quantum_non_interactive_handshake(sender, recipient));
    let classical_secrets = env.call_private(other_sender, registry.non_interactive_handshake(other_sender, recipient));

    let from_sender = env.execute_utility_opts(
        [recipient],
        ExecuteUtilityOptions::new().with_from(sender),
        registry.get_incoming_handshakes(recipient),
    );
    let from_other_sender = env.execute_utility_opts(
        [recipient],
        ExecuteUtilityOptions::new().with_from(other_sender),
        registry.get_incoming_handshakes(recipient),
    );
    assert_eq(from_sender.len(), 2);
    assert(from_sender.any(|handshake| {
        handshake
            == IncomingHandshake {
                pre_messaging_secret: post_quantum_secrets.pre_messaging_secret,
                details: HandshakeDetails::post_quantum_non_interactive(),
            }
    }));
    assert(from_other_sender.any(|handshake| {
        handshake
            == IncomingHandshake {
                pre_messaging_secret: classical_secrets.pre_messaging_secret,
                details: HandshakeDetails::non_interactive(),
            }
    }));
}

#[test]
unconstrained fn non_interactive_handshake_emits_the_nullifier_of_its_handshake_secret() {
    let (env, registry_address, sender, _, recipient) = setup();
    let registry = HandshakeRegistry::at(registry_address);

    let _ = env.call_private(sender, registry.non_interactive_handshake(sender, recipient));
    let _ = env.execute_utility_opts(
        [recipient],
        ExecuteUtilityOptions::new().with_from(sender),
        registry.get_incoming_handshakes(recipient),
    );

    let nullifier_exists = env.utility_context_at(registry_address, |_| {
        let handshakes = get_all_discovered_handshakes(registry_address, recipient);
        check_nullifier_exists(
            compute_handshake_secret_nullifier(handshakes.get(0).handshake_secret),
        )
    });
    assert(nullifier_exists);
}

#[test]
unconstrained fn post_quantum_non_interactive_handshake_emits_the_nullifier_of_its_handshake_secret() {
    let (env, registry_address, sender, _, recipient) = setup();
    let registry = HandshakeRegistry::at(registry_address);
    register_post_quantum_public_key(
        env,
        recipient,
        txe_oracles::derive_post_quantum_public_key(recipient),
    );

    let _ = env.call_private(sender, registry.post_quantum_non_interactive_handshake(sender, recipient));
    let _ = env.execute_utility_opts(
        [recipient],
        ExecuteUtilityOptions::new().with_from(sender),
        registry.get_incoming_handshakes(recipient),
    );

    let nullifier_exists = env.utility_context_at(registry_address, |_| {
        let handshakes = get_all_discovered_handshakes(registry_address, recipient);
        check_nullifier_exists(
            compute_handshake_secret_nullifier(handshakes.get(0).handshake_secret),
        )
    });
    assert(nullifier_exists);
}

#[test]
unconstrained fn get_incoming_handshakes_differs_per_msg_sender() {
    let (env, registry_address, sender, other_sender, recipient) = setup();
    let registry = HandshakeRegistry::at(registry_address);

    let _ = env.call_private(sender, registry.non_interactive_handshake(sender, recipient));

    let from_sender = env.execute_utility_opts(
        [recipient],
        ExecuteUtilityOptions::new().with_from(sender),
        registry.get_incoming_handshakes(recipient),
    );
    let from_other_sender = env.execute_utility_opts(
        [recipient],
        ExecuteUtilityOptions::new().with_from(other_sender),
        registry.get_incoming_handshakes(recipient),
    );

    assert(from_sender.get(0).pre_messaging_secret != from_other_sender.get(0).pre_messaging_secret);
}

#[test]
unconstrained fn handshake_to_one_recipient_not_discovered_by_another() {
    let (env, registry_address, sender, recipient_a, recipient_b) = setup_with_two_recipients();
    let registry = HandshakeRegistry::at(registry_address);

    let _ = env.call_private(sender, registry.non_interactive_handshake(sender, recipient_a));

    let discovered_a = env.execute_utility_opts(
        [recipient_a],
        ExecuteUtilityOptions::new().with_from(sender),
        registry.get_incoming_handshakes(recipient_a),
    );
    let discovered_b = env.execute_utility_opts(
        [recipient_b],
        ExecuteUtilityOptions::new().with_from(sender),
        registry.get_incoming_handshakes(recipient_b),
    );

    assert_eq(discovered_a.len(), 1);
    assert_eq(discovered_b.len(), 0);
}

#[test]
unconstrained fn post_quantum_handshake_to_one_recipient_not_discovered_by_another() {
    let (env, registry_address, sender, recipient_a, recipient_b) = setup_with_two_recipients();
    let registry = HandshakeRegistry::at(registry_address);
    register_post_quantum_public_key(
        env,
        recipient_a,
        txe_oracles::derive_post_quantum_public_key(recipient_a),
    );
    register_post_quantum_public_key(
        env,
        recipient_b,
        txe_oracles::derive_post_quantum_public_key(recipient_b),
    );

    let _ = env.call_private(sender, registry.post_quantum_non_interactive_handshake(sender, recipient_a));

    let discovered = env.execute_utility_opts(
        [recipient_b],
        ExecuteUtilityOptions::new().with_from(sender),
        registry.get_incoming_handshakes(recipient_b),
    );
    assert_eq(discovered.len(), 0);
}

#[test]
unconstrained fn repeated_sync_does_not_refetch_logs() {
    let (env, registry_address, sender, _, recipient) = setup();
    let registry = HandshakeRegistry::at(registry_address);

    let _ = env.call_private(sender, registry.non_interactive_handshake(sender, recipient));

    let after_first = env.execute_utility_opts(
        [recipient],
        ExecuteUtilityOptions::new().with_from(sender),
        registry.get_incoming_handshakes(recipient),
    );
    assert_eq(after_first.len(), 1);

    // Mock the log-retrieval oracle so we can assert it is never called on re-sync.
    let log_oracle = OracleMock::mock("aztec_utl_getLogsByTagV2");
    let _ = env.execute_utility_opts(
        [recipient],
        ExecuteUtilityOptions::new().with_from(sender),
        registry.get_incoming_handshakes(recipient),
    );
    assert_eq(log_oracle.times_called(), 0);
    log_oracle.clear();
}

#[test]
unconstrained fn later_handshake_appends_after_cursor_advances() {
    let (env, registry_address, sender, other_sender, recipient) = setup();
    let registry = HandshakeRegistry::at(registry_address);

    let _ = env.call_private(sender, registry.non_interactive_handshake(sender, recipient));

    let after_first = env.execute_utility_opts(
        [recipient],
        ExecuteUtilityOptions::new().with_from(sender),
        registry.get_incoming_handshakes(recipient),
    );
    assert_eq(after_first.len(), 1);

    let _ = env.call_private(other_sender, registry.non_interactive_handshake(other_sender, recipient));
    let after_second = env.execute_utility_opts(
        [recipient],
        ExecuteUtilityOptions::new().with_from(sender),
        registry.get_incoming_handshakes(recipient),
    );
    assert_eq(after_second.len(), 2);
}

// All senders to a recipient post under the same recipient-keyed tag, so a single sync discovers every handshake.
#[test]
unconstrained fn multiple_senders_discovered_for_same_recipient() {
    let (env, registry_address, sender, other_sender, recipient) = setup();
    let registry = HandshakeRegistry::at(registry_address);

    let _ = env.call_private(sender, registry.non_interactive_handshake(sender, recipient));
    let _ = env.call_private(other_sender, registry.non_interactive_handshake(other_sender, recipient));

    let discovered = env.execute_utility_opts(
        [recipient],
        ExecuteUtilityOptions::new().with_from(sender),
        registry.get_incoming_handshakes(recipient),
    );

    assert_eq(discovered.len(), 2);
    assert(discovered.get(0) != discovered.get(1), "distinct senders should produce distinct pre messaging secrets");
}

#[test]
unconstrained fn rescan_after_cursor_retraction_does_not_duplicate_handshakes() {
    let (env, registry_address, sender, _, recipient) = setup();
    let registry = HandshakeRegistry::at(registry_address);

    let _ = env.call_private(sender, registry.non_interactive_handshake(sender, recipient));

    let after_first = env.execute_utility_opts(
        [recipient],
        ExecuteUtilityOptions::new().with_from(sender),
        registry.get_incoming_handshakes(recipient),
    );
    assert_eq(after_first.len(), 1);

    // Emulate a reorg that pruned back past every recorded sync but not past the handshake log: syncs anchor at the
    // chain tip while handshake facts anchor at their earlier log blocks, so only the cursor facts get retracted.
    env.utility_context_at(registry_address, |_| SyncCursor::at(registry_address, recipient).clear());
    // Advance the anchor so a fact wrongly originated at the sync anchor would get a distinct origin and duplicate.
    env.mine_block();

    // With no cursor the rescan covers the full range again; re-recording the surviving handshake is a no-op.
    let after_rescan = env.execute_utility_opts(
        [recipient],
        ExecuteUtilityOptions::new().with_from(sender),
        registry.get_incoming_handshakes(recipient),
    );
    assert_eq(after_rescan.len(), 1);
    assert_eq(after_rescan.get(0), after_first.get(0));
}

unconstrained fn sync_at_block(
    env: TestEnvironment,
    registry_address: AztecAddress,
    recipient: AztecAddress,
    anchor_block_number: u32,
) {
    env.private_context_opts(
        PrivateContextOptions::new().at_contract_address(registry_address).at_anchor_block_number(anchor_block_number),
        |_| {
            handshake_registry_sync(
                registry_address,
                |_, _, _, _, _, _| Option::none(),
                |_, _, _, _, _, _, _| Option::none(),
                Option::none(),
                Option::none(),
                recipient,
            );
        },
    );
}

#[test]
unconstrained fn a_sync_at_an_earlier_block_keeps_what_a_later_one_recorded() {
    let (env, registry_address, sender, _, recipient) = setup();

    let earlier_block = env.last_block_number();
    let _ =
        env.call_private(sender, HandshakeRegistry::at(registry_address).non_interactive_handshake(sender, recipient));
    let handshake_block = env.last_block_number();

    sync_at_block(env, registry_address, recipient, handshake_block);
    sync_at_block(env, registry_address, recipient, earlier_block);

    env.utility_context_at(registry_address, |_| {
        assert_eq(get_all_discovered_handshakes(registry_address, recipient).len(), 1);
        assert_eq(SyncCursor::at(registry_address, recipient).next_block_to_scan().unwrap(), handshake_block + 1);
    });
}

#[test]
unconstrained fn a_handshake_established_after_the_anchor_block_is_skipped() {
    let (env, registry_address, sender, _, recipient) = setup();

    let earlier_block = env.last_block_number();
    let _ =
        env.call_private(sender, HandshakeRegistry::at(registry_address).non_interactive_handshake(sender, recipient));
    let handshake_block = env.last_block_number();
    sync_at_block(env, registry_address, recipient, handshake_block);

    let count_handshakes_at = |anchor_block_number: u32| {
        env.private_context_opts(
            PrivateContextOptions::new().at_contract_address(registry_address).at_anchor_block_number(
                anchor_block_number,
            ),
            |_| get_all_discovered_handshakes(registry_address, recipient).len(),
        )
    };
    assert_eq(count_handshakes_at(earlier_block), 0);
    assert_eq(count_handshakes_at(handshake_block), 1);
}

#[test]
unconstrained fn handshake_fact_originates_at_the_log_block() {
    let (env, registry_address, sender, _, recipient) = setup();
    let registry = HandshakeRegistry::at(registry_address);

    let _ = env.call_private(sender, registry.non_interactive_handshake(sender, recipient));
    let handshake_block = env.last_block_number();

    // The origin must be the log's block, not the sync anchor, so a reorg retracts exactly the handshakes carried by
    // pruned blocks.
    assert_eq(
        origin_block_number_of_only_discovered_handshake(env, registry_address, sender, recipient),
        handshake_block,
    );
}

#[test]
unconstrained fn post_quantum_handshake_fact_originates_at_the_log_block() {
    let (env, registry_address, sender, _, recipient) = setup();
    let registry = HandshakeRegistry::at(registry_address);
    register_post_quantum_public_key(
        env,
        recipient,
        txe_oracles::derive_post_quantum_public_key(recipient),
    );

    let _ = env.call_private(sender, registry.post_quantum_non_interactive_handshake(sender, recipient));
    let handshake_block = env.last_block_number();

    assert_eq(
        origin_block_number_of_only_discovered_handshake(env, registry_address, sender, recipient),
        handshake_block,
    );
}
