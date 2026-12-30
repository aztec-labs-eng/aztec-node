mod credits;
mod withdrawals;

use crate::{issue::issue, RelayLedger};
use aztec::{
    event::event_interface::EventInterface,
    hash::hash_args,
    oracle::{execution_cache, message_processing::get_tx_effect},
    protocol::{
        abis::{function_selector::FunctionSelector, gas_settings::GasSettings},
        address::{AztecAddress, EthAddress},
        constants::DOM_SEP__EVENT_LOG_TAG,
        hash::{compute_l2_to_l1_message_hash, compute_log_tag, compute_siloed_nullifier},
        messaging::l2_to_l1_message::L2ToL1Message,
        traits::{Empty, ToField},
    },
    state_vars::{Map, PublicMutable, StateVariable},
    test::helpers::{test_environment::{DeployOptions, TestEnvironment}, txe_oracles},
};
use relay_request_lib::{
    ledger::request_relay_selector,
    payload::MAX_PAYLOAD_BUCKET,
    request::{RelayDeployment, RelayRequest},
    terms::{MAX_TARGET_ARGS_LEN, RelayTerms},
    test::{DebitVector, RequestVector, vectors::{debit_calls, requests}},
};
use std::test::OracleMock;

global VAULT: Field = 0x1234;
global SALT: Field = 5;
global PAYLOAD_HASH: Field = 6;
global DAY: u64 = 24 * 3600;
/// Timestamp that the deadlines of the shared vectors assume.
global VECTORS_ANCHOR: u64 = 1_900_000_000;

unconstrained fn setup() -> (TestEnvironment, AztecAddress, AztecAddress) {
    setup_with_immutables_hash(VAULT)
}

unconstrained fn setup_with_immutables_hash(immutables_hash: Field) -> (TestEnvironment, AztecAddress, AztecAddress) {
    let mut env = TestEnvironment::new();
    let app = env.create_light_account();
    let ledger = env
        .deploy_opts(DeployOptions::new().with_immutables_hash(immutables_hash), "RelayLedger")
        .without_initializer();
    set_balance(env, ledger, app, 1_000_000_000_000);
    (env, ledger, app)
}

unconstrained fn set_balance(env: TestEnvironment, ledger: AztecAddress, app: AztecAddress, balance: u128) {
    env.public_context_at(ledger, |context| {
        let balances: Map<AztecAddress, PublicMutable<u128, _>, _> =
            Map::new(context, RelayLedger::storage_layout().balances.slot);
        balances.at(app).write(balance);
    });
}

/// Terms with both rewards, which reserve 30,000,000,500 units.
unconstrained fn valid_terms(env: TestEnvironment) -> RelayTerms {
    let anchor = env.last_block_timestamp();
    RelayTerms {
        max_total_gas_limit: 300_000,
        max_args_len: 4096,
        max_aztec_per_gas: 100_000,
        max_priority_aztec_per_gas: 12_000,
        execution_authority_id: 0,
        relay_tip: 200,
        deadline: anchor + DAY,
        latency_tip: 300,
        latency_deadline: anchor + 3600,
    }
}

unconstrained fn request_with_terms(change: unconstrained fn(RelayTerms) -> RelayTerms) {
    let (env, ledger, app) = setup();
    let terms = change(valid_terms(env));
    let _ = env.call_private(app, RelayLedger::at(ledger).request_relay_4_fields(terms, SALT, PAYLOAD_HASH, [0; 4]));
}

/// Makes a request in which one of the serialized arguments has a value that its type may not allow.
unconstrained fn request_with_raw_arg(index: u32, value: Field) {
    let (env, ledger, app) = setup();
    let mut call = RelayLedger::at(ledger).request_relay_4_fields(valid_terms(env), SALT, PAYLOAD_HASH, [0; 4]);
    call.args[index] = value;
    let _ = env.call_private(app, call);
}

unconstrained fn call_with_no_caller<let N: u32>(ledger: AztecAddress, selector: FunctionSelector, args: [Field; N]) {
    let _: [Field; 1] = txe_oracles::private_call_new_flow(
        Option::none(),
        ledger,
        selector,
        args,
        hash_args(args),
        false,
        [],
        [],
        GasSettings::empty(),
    );
}

/// The traces that a request leaves in its transaction.
struct ExpectedRequest {
    ledger: AztecAddress,
    id: Field,
    /// Hash of the message to the vault.
    message_hash: Field,
    event: [Field; 5],
}

unconstrained fn expected_request(
    env: TestEnvironment,
    ledger: AztecAddress,
    app: AztecAddress,
    terms: RelayTerms,
    salt: Field,
    payload_hash: Field,
) -> ExpectedRequest {
    let (l1_chain_id, rollup_version) = env.private_context(|context| (context.chain_id(), context.version()));
    let vault = EthAddress::from_field(VAULT);
    let (a, b) = terms.pack();
    let id = RelayRequest { app, salt, payload_hash, a, b }.id(
        RelayDeployment { l1_chain_id, rollup_version, ledger, vault },
    );
    let message = L2ToL1Message { recipient: vault, content: id };
    let message_hash = compute_l2_to_l1_message_hash(message.scope(ledger), rollup_version, l1_chain_id);
    ExpectedRequest { ledger, id, message_hash, event: [app.to_field(), salt, payload_hash, a, b] }
}

/// Checks that the last transaction made exactly one request, by its nullifier, its message and its raw public log.
unconstrained fn assert_last_tx_requested(env: TestEnvironment, request: ExpectedRequest) {
    let tx_hash = txe_oracles::get_last_tx_effects().tx_hash;
    let effect = env.utility_context(|_| get_tx_effect(tx_hash)).unwrap();
    // The first nullifier is the one of the transaction.
    assert_eq(effect.nullifiers[1], compute_siloed_nullifier(request.ledger, request.id));
    assert_eq(effect.nullifiers[2], 0);
    assert_eq(effect.l2_to_l1_msgs, [request.message_hash, 0, 0, 0, 0, 0, 0, 0]);

    let tag = compute_log_tag(
        RelayLedger::RelayRequested::get_event_type_id().to_field(),
        DOM_SEP__EVENT_LOG_TAG,
    );
    let logs = effect.public_logs;
    assert_eq(logs.length, 8);
    let expected = [6, request.ledger.to_field(), tag].concat(request.event);
    for i in 0..8 {
        assert_eq(logs.payload[i], expected[i]);
    }
}

/// Issues a request in the context of a ledger, and checks everything that the private call emits.
unconstrained fn check_private_effects<let N: u32>(
    deployment: RelayDeployment,
    app: AztecAddress,
    terms: RelayTerms,
    salt: Field,
    payload_hash: Field,
    payload: [Field; N],
    expected_debit_args: [Field; 6],
) -> Field {
    let env = TestEnvironment::new();
    env.private_context_at(deployment.ledger, |context| {
        // The test environment only takes public calls from contracts.
        let _ = OracleMock::mock("aztec_prv_assertValidPublicCalldata").returns(());
        let request_id = issue(context, deployment, app, terms, salt, payload_hash, payload);
        let effects = context.finish();

        assert_eq(effects.nullifiers.length, 1);
        assert_eq(effects.nullifiers.array[0].inner.value, request_id);
        assert_eq(effects.nullifiers.array[0].inner.note_hash, 0);

        assert_eq(effects.l2_to_l1_msgs.length, 1);
        assert_eq(effects.l2_to_l1_msgs.array[0].inner.recipient, deployment.vault);
        assert_eq(effects.l2_to_l1_msgs.array[0].inner.content, request_id);

        assert_eq(effects.public_call_requests.length, 1);
        let call = effects.public_call_requests.array[0].inner;
        assert_eq(call.contract_address, deployment.ledger);
        assert_eq(call.msg_sender, deployment.ledger);
        assert(!call.is_static_call);
        let calldata: [Field; 7 + N] = execution_cache::load(call.calldata_hash);
        assert_eq(calldata, [debit_selector()].concat(expected_debit_args).concat(payload));

        assert_eq(effects.note_hashes.length, 0);
        assert_eq(effects.private_logs.length, 0);
        assert_eq(effects.private_call_requests.length, 0);
        assert(effects.public_teardown_call_request.is_empty());
        request_id
    })
}

unconstrained fn debit_selector() -> Field {
    RelayLedger::at(AztecAddress::zero())._debit_v1(AztecAddress::zero(), 0, 0, 0, 0, 0).selector.to_field()
}

unconstrained fn check_request_vector<let A: u32, let M: u32, let H: u32>(vector: RequestVector<A, M, H>) {
    let expected_debit_args =
        [vector.app.to_field(), vector.reservation as Field, vector.salt, vector.payload_hash, vector.a, vector.b];
    let request_id = check_private_effects(
        vector.deployment,
        vector.app,
        vector.terms,
        vector.salt,
        vector.payload_hash,
        [],
        expected_debit_args,
    );
    assert_eq(request_id, vector.request_id);
}

unconstrained fn check_debit_vector<let A: u32, let M: u32, let H: u32, let Bucket: u32>(
    vector: DebitVector<A, M, H, Bucket>,
) {
    let deployment = requests::vanilla().deployment;
    let _ = check_private_effects(
        deployment,
        vector.app,
        vector.terms,
        vector.salt,
        vector.prefix[3],
        vector.payload_fields,
        vector.prefix,
    );
}

#[test]
unconstrained fn issues_the_agreed_requests() {
    check_request_vector(requests::vanilla());
    check_request_vector(requests::oxide_hash_only());
    check_request_vector(requests::l1_resolver());
    check_request_vector(requests::plain_http());
    check_request_vector(requests::proof_only());
}

#[test]
unconstrained fn appends_the_payload_to_the_debit_call() {
    check_debit_vector(debit_calls::vanilla());
    check_debit_vector(debit_calls::oxide());
    check_debit_vector(debit_calls::eight_references());
    check_debit_vector(debit_calls::proof_only());
}

#[test]
unconstrained fn appends_the_largest_payload_to_the_debit_call() {
    let vector = requests::vanilla();
    let mut payload = [0; MAX_PAYLOAD_BUCKET];
    for i in 0..MAX_PAYLOAD_BUCKET {
        payload[i] = i as Field + 1;
    }
    let expected_debit_args = debit_calls::vanilla().prefix;
    let _ = check_private_effects(
        vector.deployment,
        vector.app,
        vector.terms,
        vector.salt,
        vector.payload_hash,
        payload,
        expected_debit_args,
    );
}

#[test]
unconstrained fn takes_every_payload_size() {
    let (env, ledger, app) = setup();
    let terms = valid_terms(env);
    let expect = |salt| expected_request(env, ledger, app, terms, salt, PAYLOAD_HASH);

    let expected = expect(4);
    let request_id =
        env.call_private(app, RelayLedger::at(ledger).request_relay_4_fields(terms, 4, PAYLOAD_HASH, [1; 4]));
    assert_eq(request_id, expected.id);
    assert_last_tx_requested(env, expected);

    let expected = expect(8);
    let request_id =
        env.call_private(app, RelayLedger::at(ledger).request_relay_8_fields(terms, 8, PAYLOAD_HASH, [1; 8]));
    assert_eq(request_id, expected.id);
    assert_last_tx_requested(env, expected);

    let expected = expect(16);
    let request_id =
        env.call_private(app, RelayLedger::at(ledger).request_relay_16_fields(terms, 16, PAYLOAD_HASH, [1; 16]));
    assert_eq(request_id, expected.id);
    assert_last_tx_requested(env, expected);

    let expected = expect(32);
    let request_id =
        env.call_private(app, RelayLedger::at(ledger).request_relay_32_fields(terms, 32, PAYLOAD_HASH, [1; 32]));
    assert_eq(request_id, expected.id);
    assert_last_tx_requested(env, expected);

    let expected = expect(64);
    let request_id =
        env.call_private(app, RelayLedger::at(ledger).request_relay_64_fields(terms, 64, PAYLOAD_HASH, [1; 64]));
    assert_eq(request_id, expected.id);
    assert_last_tx_requested(env, expected);

    let expected = expect(128);
    let request_id =
        env.call_private(app, RelayLedger::at(ledger).request_relay_128_fields(terms, 128, PAYLOAD_HASH, [1; 128]));
    assert_eq(request_id, expected.id);
    assert_last_tx_requested(env, expected);

    let expected = expect(256);
    let request_id =
        env.call_private(app, RelayLedger::at(ledger).request_relay_256_fields(terms, 256, PAYLOAD_HASH, [1; 256]));
    assert_eq(request_id, expected.id);
    assert_last_tx_requested(env, expected);

    let expected = expect(512);
    let request_id =
        env.call_private(app, RelayLedger::at(ledger).request_relay_512_fields(terms, 512, PAYLOAD_HASH, [1; 512]));
    assert_eq(request_id, expected.id);
    assert_last_tx_requested(env, expected);

    let expected = expect(1024);
    let request_id =
        env.call_private(app, RelayLedger::at(ledger).request_relay_1024_fields(terms, 1024, PAYLOAD_HASH, [1; 1024]));
    assert_eq(request_id, expected.id);
    assert_last_tx_requested(env, expected);

    let expected = expect(2048);
    let request_id =
        env.call_private(app, RelayLedger::at(ledger).request_relay_2048_fields(terms, 2048, PAYLOAD_HASH, [1; 2048]));
    assert_eq(request_id, expected.id);
    assert_last_tx_requested(env, expected);

    assert_eq(env.view_public(RelayLedger::at(ledger).balance_of(app)), 1_000_000_000_000 - 10 * terms.reservation());
}

#[test]
unconstrained fn requests_only_a_proof() {
    let (env, ledger, app) = setup();
    let latency_deadline = env.last_block_timestamp() + 3600;
    let terms = RelayTerms::proof_only(300, latency_deadline);
    let expected = expected_request(env, ledger, app, terms, SALT, 0);

    let request_id = env.call_private(app, RelayLedger::at(ledger).request_proof(SALT, 300, latency_deadline));

    assert_eq(request_id, expected.id);
    assert_last_tx_requested(env, expected);
    assert_eq(env.view_public(RelayLedger::at(ledger).balance_of(app)), 1_000_000_000_000 - 300);
}

#[test]
unconstrained fn reserves_the_cost_of_the_shared_vectors() {
    let (env, ledger, app) = setup();
    env.mine_block_at(VECTORS_ANCHOR);

    let execution = debit_calls::vanilla();
    set_balance(env, ledger, app, 30_000_000_500);
    env.set_next_block_timestamp(VECTORS_ANCHOR);
    let _ = env.call_private(
        app,
        RelayLedger::at(ledger).request_relay_4_fields(
            execution.terms,
            SALT,
            execution.prefix[3],
            execution.payload_fields,
        ),
    );
    assert_eq(env.view_public(RelayLedger::at(ledger).balance_of(app)), 0);

    let proof_terms = debit_calls::proof_only().terms;
    set_balance(env, ledger, app, 300);
    let _ = env.call_private(
        app,
        RelayLedger::at(ledger).request_proof(SALT, proof_terms.latency_tip, proof_terms.latency_deadline),
    );
    assert_eq(env.view_public(RelayLedger::at(ledger).balance_of(app)), 0);
}

#[test]
unconstrained fn takes_the_largest_terms() {
    let (env, ledger, app) = setup();
    let anchor = env.last_block_timestamp();
    let terms = RelayTerms {
        max_total_gas_limit: 0xffffffff,
        max_args_len: MAX_TARGET_ARGS_LEN,
        max_aztec_per_gas: 0xffffffffffffffff,
        max_priority_aztec_per_gas: 0xffffffffffffffff,
        execution_authority_id: 0xffff,
        relay_tip: 0xffffffffffffffffffff,
        deadline: anchor + 7 * DAY,
        latency_tip: 0xffffffffffffffffffff,
        latency_deadline: anchor + DAY,
    };
    let largest_salt = -1;
    let largest_payload_hash = 0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff;
    let reservation: u128 = 0xffffffff * 0xffffffffffffffff + 2 * 0xffffffffffffffffffff;
    let expected = expected_request(env, ledger, app, terms, largest_salt, largest_payload_hash);
    set_balance(env, ledger, app, reservation + 1);

    let request_id = env.call_private(
        app,
        RelayLedger::at(ledger).request_relay_4_fields(terms, largest_salt, largest_payload_hash, [-1; 4]),
    );

    assert_eq(request_id, expected.id);
    assert_last_tx_requested(env, expected);
    assert_eq(env.view_public(RelayLedger::at(ledger).balance_of(app)), 1);
}

#[test]
unconstrained fn takes_malformed_payloads_and_unknown_executors() {
    let (env, ledger, app) = setup();
    let mut terms = valid_terms(env);
    terms.execution_authority_id = 54321;
    let _ = env.call_private(app, RelayLedger::at(ledger).request_relay_4_fields(terms, 1, PAYLOAD_HASH, [0; 4]));
    let _ = env.call_private(
        app,
        RelayLedger::at(ledger).request_relay_8_fields(terms, 2, PAYLOAD_HASH, [-1, 0, 0, 0, 0, 0, 0, 0]),
    );
    assert_eq(env.view_public(RelayLedger::at(ledger).balance_of(app)), 1_000_000_000_000 - 2 * terms.reservation());
}

#[test]
unconstrained fn takes_a_request_with_no_latency_tip_and_no_relay_tip() {
    let (env, ledger, app) = setup();
    let mut terms = valid_terms(env);
    terms.relay_tip = 0;
    terms.latency_tip = 0;
    terms.latency_deadline = 0;
    let _ = env.call_private(app, RelayLedger::at(ledger).request_relay_4_fields(terms, SALT, PAYLOAD_HASH, [0; 4]));
    assert_eq(env.view_public(RelayLedger::at(ledger).balance_of(app)), 1_000_000_000_000 - 30_000_000_000);
}

#[test]
unconstrained fn the_same_request_with_another_salt_works() {
    let (env, ledger, app) = setup();
    let terms = valid_terms(env);
    let first = env.call_private(app, RelayLedger::at(ledger).request_relay_4_fields(terms, 1, PAYLOAD_HASH, [0; 4]));
    let second = env.call_private(app, RelayLedger::at(ledger).request_relay_4_fields(terms, 2, PAYLOAD_HASH, [0; 4]));
    assert(first != second);
    assert_eq(env.view_public(RelayLedger::at(ledger).balance_of(app)), 1_000_000_000_000 - 2 * terms.reservation());
}

#[test(should_fail_with = "ullifier")]
unconstrained fn the_same_request_twice_fails() {
    let (env, ledger, app) = setup();
    let terms = valid_terms(env);
    let _ = env.call_private(app, RelayLedger::at(ledger).request_relay_4_fields(terms, SALT, PAYLOAD_HASH, [0; 4]));
    let _ = env.call_private(app, RelayLedger::at(ledger).request_relay_4_fields(terms, SALT, PAYLOAD_HASH, [0; 4]));
}

#[test]
unconstrained fn each_caller_pays_for_its_own_requests() {
    let (mut env, ledger, app) = setup();
    let other_app = env.create_light_account();
    set_balance(env, ledger, other_app, 40_000_000_000);
    let terms = valid_terms(env);

    let request_id =
        env.call_private(app, RelayLedger::at(ledger).request_relay_4_fields(terms, SALT, PAYLOAD_HASH, [0; 4]));
    assert_eq(env.view_public(RelayLedger::at(ledger).balance_of(other_app)), 40_000_000_000);
    let other_id =
        env.call_private(other_app, RelayLedger::at(ledger).request_relay_4_fields(terms, SALT, PAYLOAD_HASH, [0; 4]));

    assert(request_id != other_id);
    assert_eq(other_id, expected_request(env, ledger, other_app, terms, SALT, PAYLOAD_HASH).id);
    assert_eq(env.view_public(RelayLedger::at(ledger).balance_of(app)), 1_000_000_000_000 - 30_000_000_500);
    assert_eq(env.view_public(RelayLedger::at(ledger).balance_of(other_app)), 40_000_000_000 - 30_000_000_500);
}

#[test(should_fail_with = "Insufficient balance for the request")]
unconstrained fn insufficient_balance_fails() {
    let (env, ledger, app) = setup();
    set_balance(env, ledger, app, 30_000_000_499);
    let _ = env.call_private(
        app,
        RelayLedger::at(ledger).request_relay_4_fields(valid_terms(env), SALT, PAYLOAD_HASH, [0; 4]),
    );
}

#[test(should_fail_with = "Requests need a visible caller")]
unconstrained fn no_caller_fails() {
    let (env, ledger, _) = setup();
    let call = RelayLedger::at(ledger).request_relay_4_fields(valid_terms(env), SALT, PAYLOAD_HASH, [0; 4]);
    call_with_no_caller(ledger, call.selector, call.args);
}

#[test(should_fail_with = "Requests need a visible caller")]
unconstrained fn no_caller_fails_for_a_proof() {
    let (env, ledger, _) = setup();
    let call = RelayLedger::at(ledger).request_proof(SALT, 300, env.last_block_timestamp() + 1);
    call_with_no_caller(ledger, call.selector, call.args);
}

#[test(should_fail_with = "The ledger has no vault")]
unconstrained fn ledger_with_no_vault_fails() {
    let (env, ledger, app) = setup_with_immutables_hash(0);
    let _ = env.call_private(app, RelayLedger::at(ledger).request_proof(SALT, 300, env.last_block_timestamp() + 1));
}

#[test(should_fail_with = "call to assert_max_bit_size")]
unconstrained fn ledger_with_an_invalid_vault_fails() {
    let (env, ledger, app) = setup_with_immutables_hash(0x10000000000000000000000000000000000000000);
    let _ = env.call_private(app, RelayLedger::at(ledger).request_proof(SALT, 300, env.last_block_timestamp() + 1));
}

#[test(should_fail_with = "can only be called by the same contract")]
unconstrained fn external_debit_fails() {
    let (env, ledger, app) = setup();
    let (a, b) = valid_terms(env).pack();
    env.call_public(app, RelayLedger::at(ledger)._debit_v1(app, 30_000_000_500, SALT, PAYLOAD_HASH, a, b));
}

#[test(should_fail_with = "Reservation does not match the terms")]
unconstrained fn debit_with_a_wrong_reservation_fails() {
    let (env, ledger, app) = setup();
    let (a, b) = valid_terms(env).pack();
    env.call_public(ledger, RelayLedger::at(ledger)._debit_v1(app, 30_000_000_499, SALT, PAYLOAD_HASH, a, b));
}

#[test(should_fail_with = "Deadline is not after the anchor block")]
unconstrained fn deadline_at_the_anchor_fails() {
    request_with_terms(|terms| {
        let mut terms = terms;
        terms.deadline -= DAY;
        terms
    });
}

#[test(should_fail_with = "Deadline is not after the anchor block")]
unconstrained fn no_deadline_fails() {
    request_with_terms(|terms| {
        let mut terms = terms;
        terms.deadline = 0;
        terms
    });
}

#[test(should_fail_with = "Deadline is too far in the future")]
unconstrained fn deadline_over_the_limit_fails() {
    request_with_terms(
        |terms| {
            let mut terms = terms;
            terms.deadline += 6 * DAY + 1;
            terms
        },
    );
}

#[test(should_fail_with = "Deadline is not after the anchor block")]
unconstrained fn latency_deadline_at_the_anchor_fails() {
    request_with_terms(
        |terms| {
            let mut terms = terms;
            terms.latency_deadline -= 3600;
            terms
        },
    );
}

#[test(should_fail_with = "Deadline is too far in the future")]
unconstrained fn latency_deadline_over_the_limit_fails() {
    request_with_terms(
        |terms| {
            let mut terms = terms;
            terms.latency_deadline += DAY - 3600 + 1;
            terms
        },
    );
}

#[test(should_fail_with = "Deadline is not after the anchor block")]
unconstrained fn latency_tip_with_no_deadline_fails() {
    request_with_terms(
        |terms| {
            let mut terms = terms;
            terms.latency_deadline = 0;
            terms
        },
    );
}

#[test(should_fail_with = "A latency deadline needs a latency tip")]
unconstrained fn latency_deadline_with_no_tip_fails() {
    request_with_terms(|terms| {
        let mut terms = terms;
        terms.latency_tip = 0;
        terms
    });
}

#[test(should_fail_with = "Arguments limit is too high")]
unconstrained fn arguments_limit_over_the_maximum_fails() {
    request_with_terms(
        |terms| {
            let mut terms = terms;
            terms.max_args_len = MAX_TARGET_ARGS_LEN + 1;
            terms
        },
    );
}

#[test(should_fail_with = "call to assert_max_bit_size")]
unconstrained fn relay_tip_over_80_bits_fails() {
    request_with_terms(
        |terms| {
            let mut terms = terms;
            terms.relay_tip = 0x100000000000000000000;
            terms
        },
    );
}

#[test(should_fail_with = "call to assert_max_bit_size")]
unconstrained fn latency_tip_over_80_bits_fails() {
    request_with_terms(
        |terms| {
            let mut terms = terms;
            terms.latency_tip = 0x100000000000000000000;
            terms
        },
    );
}

#[test(should_fail_with = "A request for a call needs a payload hash")]
unconstrained fn zero_payload_hash_fails() {
    request_with_raw_arg(10, 0);
}

#[test(should_fail_with = "call to assert_max_bit_size")]
unconstrained fn payload_hash_over_248_bits_fails() {
    request_with_raw_arg(
        10,
        0x100000000000000000000000000000000000000000000000000000000000000,
    );
}

#[test(should_fail_with = "Cannot satisfy constraint")]
unconstrained fn gas_limit_over_32_bits_fails() {
    request_with_raw_arg(0, 0x100000000);
}

#[test(should_fail_with = "Cannot satisfy constraint")]
unconstrained fn price_cap_over_64_bits_fails() {
    request_with_raw_arg(2, 0x10000000000000000);
}

#[test(should_fail_with = "Cannot satisfy constraint")]
unconstrained fn priority_price_cap_over_64_bits_fails() {
    request_with_raw_arg(3, 0x10000000000000000);
}

#[test(should_fail_with = "Cannot satisfy constraint")]
unconstrained fn executor_id_over_16_bits_fails() {
    request_with_raw_arg(4, 0x10000);
}

#[test(should_fail_with = "A request for a proof needs a latency tip")]
unconstrained fn proof_with_no_latency_tip_fails() {
    let (env, ledger, app) = setup();
    let _ = env.call_private(app, RelayLedger::at(ledger).request_proof(SALT, 0, env.last_block_timestamp() + 1));
}

#[test(should_fail_with = "Deadline is not after the anchor block")]
unconstrained fn proof_with_no_deadline_fails() {
    let (env, ledger, app) = setup();
    let _ = env.call_private(app, RelayLedger::at(ledger).request_proof(SALT, 300, 0));
}

#[test(should_fail_with = "Deadline is not after the anchor block")]
unconstrained fn proof_deadline_at_the_anchor_fails() {
    let (env, ledger, app) = setup();
    let _ = env.call_private(app, RelayLedger::at(ledger).request_proof(SALT, 300, env.last_block_timestamp()));
}

#[test(should_fail_with = "Deadline is too far in the future")]
unconstrained fn proof_deadline_over_the_limit_fails() {
    let (env, ledger, app) = setup();
    let _ =
        env.call_private(app, RelayLedger::at(ledger).request_proof(SALT, 300, env.last_block_timestamp() + DAY + 1));
}

#[test]
unconstrained fn takes_deadlines_at_the_edges() {
    let (env, ledger, app) = setup();
    // Each deadline is at one edge while the other is far from both.
    let deadlines = [(1, 3600), (7 * DAY, 3600), (DAY, 1), (DAY, DAY)];
    for i in 0..deadlines.len() {
        let anchor = env.last_block_timestamp();
        let mut terms = valid_terms(env);
        terms.deadline = anchor + deadlines[i].0;
        terms.latency_deadline = anchor + deadlines[i].1;
        let _ = env.call_private(
            app,
            RelayLedger::at(ledger).request_relay_4_fields(terms, i as Field, PAYLOAD_HASH, [0; 4]),
        );
    }
    let _ = env.call_private(app, RelayLedger::at(ledger).request_proof(1, 300, env.last_block_timestamp() + 1));
    let _ = env.call_private(app, RelayLedger::at(ledger).request_proof(2, 300, env.last_block_timestamp() + DAY));
    assert_eq(
        env.view_public(RelayLedger::at(ledger).balance_of(app)),
        1_000_000_000_000 - 4 * 30_000_000_500 - 2 * 300,
    );
}

#[test]
unconstrained fn selectors_of_the_library_match() {
    let ledger = AztecAddress::zero();
    let terms = RelayTerms::proof_only(0, 0);
    assert_eq(
        request_relay_selector::<4>(),
        RelayLedger::at(ledger).request_relay_4_fields(terms, 0, 0, [0; 4]).selector,
    );
    assert_eq(
        request_relay_selector::<8>(),
        RelayLedger::at(ledger).request_relay_8_fields(terms, 0, 0, [0; 8]).selector,
    );
    assert_eq(
        request_relay_selector::<16>(),
        RelayLedger::at(ledger).request_relay_16_fields(terms, 0, 0, [0; 16]).selector,
    );
    assert_eq(
        request_relay_selector::<32>(),
        RelayLedger::at(ledger).request_relay_32_fields(terms, 0, 0, [0; 32]).selector,
    );
    assert_eq(
        request_relay_selector::<64>(),
        RelayLedger::at(ledger).request_relay_64_fields(terms, 0, 0, [0; 64]).selector,
    );
    assert_eq(
        request_relay_selector::<128>(),
        RelayLedger::at(ledger).request_relay_128_fields(terms, 0, 0, [0; 128]).selector,
    );
    assert_eq(
        request_relay_selector::<256>(),
        RelayLedger::at(ledger).request_relay_256_fields(terms, 0, 0, [0; 256]).selector,
    );
    assert_eq(
        request_relay_selector::<512>(),
        RelayLedger::at(ledger).request_relay_512_fields(terms, 0, 0, [0; 512]).selector,
    );
    assert_eq(
        request_relay_selector::<1024>(),
        RelayLedger::at(ledger).request_relay_1024_fields(terms, 0, 0, [0; 1024]).selector,
    );
    assert_eq(
        request_relay_selector::<2048>(),
        RelayLedger::at(ledger).request_relay_2048_fields(terms, 0, 0, [0; 2048]).selector,
    );
}
