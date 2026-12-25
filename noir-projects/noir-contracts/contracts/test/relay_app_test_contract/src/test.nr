use crate::{exit_payload, finalization_payload, RelayAppTest};
use aztec::{
    oracle::message_processing::get_tx_effect,
    protocol::{
        address::{AztecAddress, EthAddress},
        blob_data::TxEffect,
        hash::{compute_l2_to_l1_message_hash, compute_siloed_nullifier},
        messaging::l2_to_l1_message::L2ToL1Message,
    },
    state_vars::{Map, PublicMutable, StateVariable},
    test::helpers::{test_environment::{DeployOptions, TestEnvironment}, txe_oracles},
};
use relay_ledger_contract::RelayLedger;
use relay_request_lib::{
    payload::{MessageReference, RelayPayload, VANILLA_PAYLOAD_TYPE, WITNESSES_FLAG},
    request::{RelayDeployment, RelayRequest},
    terms::RelayTerms,
    test::vectors::{credits, requests, withdrawals},
    withdrawal::RelayWithdrawal,
};

global VAULT: Field = 0x1234;
global PORTAL: Field = 0x5678;
global BALANCE: u128 = 1_000_000;
global RESERVATION: u128 = 1_200;

struct Setup {
    env: TestEnvironment,
    user: AztecAddress,
    app: AztecAddress,
    deployment: RelayDeployment,
    terms: RelayTerms,
}

unconstrained fn setup() -> Setup {
    let mut env = TestEnvironment::new();
    let user = env.create_light_account();
    let app = env.deploy("RelayAppTest").without_initializer();
    let ledger = env
        .deploy_opts(DeployOptions::new().with_immutables_hash(VAULT), "@relay_ledger_contract/RelayLedger")
        .without_initializer();
    env.public_context_at(ledger, |context| {
        let balances: Map<AztecAddress, PublicMutable<u128, _>, _> =
            Map::new(context, RelayLedger::storage_layout().balances.slot);
        balances.at(app).write(BALANCE);
    });

    let (l1_chain_id, rollup_version) = env.private_context(|context| (context.chain_id(), context.version()));
    let terms = RelayTerms {
        max_total_gas_limit: 100,
        max_args_len: 1000,
        max_aztec_per_gas: 10,
        max_priority_aztec_per_gas: 1,
        execution_authority_id: 0,
        relay_tip: 200,
        deadline: env.last_block_timestamp() + 3600,
        latency_tip: 0,
        latency_deadline: 0,
    };
    let deployment = RelayDeployment { l1_chain_id, rollup_version, ledger, vault: EthAddress::from_field(VAULT) };
    Setup { env, user, app, deployment, terms }
}

impl Setup {
    unconstrained fn expected_id(self, terms: RelayTerms, salt: Field, payload_hash: Field) -> Field {
        let (a, b) = terms.pack();
        RelayRequest { app: self.app, salt, payload_hash, a, b }.id(self.deployment)
    }

    unconstrained fn balance(self) -> u128 {
        self.env.view_public(RelayLedger::at(self.deployment.ledger).balance_of(self.app))
    }

    unconstrained fn last_effects(self) -> TxEffect {
        let tx_hash = txe_oracles::get_last_tx_effects().tx_hash;
        self.env.utility_context(|_| get_tx_effect(tx_hash)).unwrap()
    }
}

#[test]
unconstrained fn the_app_pays_for_the_call_that_it_builds() {
    let setup = setup();
    let payload = RelayPayload {
        payload_type: VANILLA_PAYLOAD_TYPE,
        target: EthAddress::from_field(PORTAL),
        selector: 0x11223344,
        flags: 0,
        fixed_args: 7.to_be_bytes::<32>(),
        messages: [],
        handler_data: [],
    };
    let expected = setup.expected_id(setup.terms, 5, payload.hash());

    let request_id = setup.env.call_private(
        setup.user,
        RelayAppTest::at(setup.app).call_l1(setup.deployment.ledger, setup.terms, 5, payload.target, 7),
    );

    assert_eq(request_id, expected);
    assert_eq(setup.balance(), BALANCE - RESERVATION);
}

#[test]
unconstrained fn a_transaction_makes_two_requests() {
    let setup = setup();
    let portal = EthAddress::from_field(PORTAL);
    let content = 7;
    let message = L2ToL1Message { recipient: portal, content }.scope(setup.app);
    let message_hash = compute_l2_to_l1_message_hash(
        message,
        setup.deployment.rollup_version,
        setup.deployment.l1_chain_id,
    );
    let payload = RelayPayload {
        payload_type: VANILLA_PAYLOAD_TYPE,
        target: portal,
        selector: 0x11223344,
        flags: WITNESSES_FLAG,
        fixed_args: content.to_be_bytes::<32>().concat([0; 96]),
        messages: [MessageReference::new(message_hash)],
        handler_data: [],
    };
    let expected = [
        setup.expected_id(setup.terms, 5, payload.hash()),
        setup.expected_id(RelayTerms::proof_only(300, setup.terms.deadline), 5, 0),
    ];

    let request_ids = setup.env.call_private(
        setup.user,
        RelayAppTest::at(setup.app).send_message_and_request_proof(
            setup.deployment.ledger,
            setup.terms,
            5,
            portal,
            content,
        ),
    );

    assert_eq(request_ids, expected);
    let nullifiers = setup.last_effects().nullifiers;
    let ledger = setup.deployment.ledger;
    assert_eq(nullifiers[1], compute_siloed_nullifier(ledger, expected[0]));
    assert_eq(nullifiers[2], compute_siloed_nullifier(ledger, expected[1]));
    assert_eq(setup.balance(), BALANCE - RESERVATION - 300);
}

#[test]
unconstrained fn an_exit_is_requested_again_without_sending_its_messages() {
    let setup = setup();
    let RelayDeployment { l1_chain_id, rollup_version, ledger, vault } = setup.deployment;
    let portal = EthAddress::from_field(PORTAL);
    let contents = [7, 8];
    let first_id = setup.env.call_private(
        setup.user,
        RelayAppTest::at(setup.app).exit_and_request_relay(ledger, setup.terms, 5, portal, contents),
    );
    let exit_tx = txe_oracles::get_last_tx_effects().tx_hash;
    let payload = exit_payload(
        setup.app,
        portal,
        contents,
        Option::none(),
        rollup_version,
        l1_chain_id,
    );
    assert_eq(first_id, setup.expected_id(setup.terms, 5, payload.hash()));

    let second_id = setup.env.call_private(
        setup.user,
        RelayAppTest::at(setup.app).request_relay_of_exit(ledger, setup.terms, 6, portal, contents, exit_tx),
    );

    // Both make the same call, which consumes the messages of the first transaction.
    assert_eq(second_id, setup.expected_id(setup.terms, 6, payload.hash()));
    let request_message = L2ToL1Message { recipient: vault, content: second_id }.scope(ledger);
    let request_message_hash = compute_l2_to_l1_message_hash(request_message, rollup_version, l1_chain_id);
    assert_eq(setup.last_effects().l2_to_l1_msgs, [request_message_hash, 0, 0, 0, 0, 0, 0, 0]);
    assert_eq(setup.balance(), BALANCE - 2 * RESERVATION);
}

/// The tests of the vault run the call of this vector on L1.
#[test]
unconstrained fn the_call_that_finalizes_a_withdrawal_matches_the_vector() {
    let vector = withdrawals::withdrawal();
    let expected = requests::finalize_withdrawal();
    assert_eq(finalization_payload(vector.withdrawal, vector.deployment).hash(), expected.payload_hash);
}

#[test]
unconstrained fn a_transaction_withdraws_and_requests_the_call_that_finalizes_it() {
    let setup = setup();
    let RelayDeployment { l1_chain_id, rollup_version, ledger, vault } = setup.deployment;
    let recipient = EthAddress::from_field(0xbeef);
    // All that the request does not reserve.
    let amount = BALANCE - RESERVATION;
    let withdrawal = RelayWithdrawal { app: setup.app, salt: 5, amount, recipient };
    let withdrawal_id = withdrawal.id(setup.deployment);
    let payload = finalization_payload(withdrawal, setup.deployment);
    let message_hash = |content| compute_l2_to_l1_message_hash(
        L2ToL1Message { recipient: vault, content }.scope(ledger),
        rollup_version,
        l1_chain_id,
    );
    let expected = setup.expected_id(setup.terms, 5, payload.hash());

    let request_id = setup.env.call_private(
        setup.user,
        RelayAppTest::at(setup.app).withdraw_and_request_relay(ledger, vault, setup.terms, 5, amount, recipient),
    );

    assert_eq(request_id, expected);
    assert_eq(setup.balance(), 0);
    let effects = setup.last_effects();
    // Private effects come before the public ones, whatever the order of the calls.
    assert_eq(effects.nullifiers[1], compute_siloed_nullifier(ledger, request_id));
    assert_eq(effects.nullifiers[2], compute_siloed_nullifier(ledger, withdrawal_id));
    assert_eq(effects.l2_to_l1_msgs, [message_hash(request_id), message_hash(withdrawal_id), 0, 0, 0, 0, 0, 0]);
}

#[test(should_fail_with = "Duplicate siloed nullifier")]
unconstrained fn the_same_request_twice_in_a_transaction_fails() {
    let setup = setup();
    let _ = setup.env.call_private(
        setup.user,
        RelayAppTest::at(setup.app).request_proof_twice(setup.deployment.ledger, 5, setup.terms.deadline),
    );
}

#[test(should_fail_with = "already nullified")]
unconstrained fn the_same_credit_twice_in_a_transaction_fails() {
    let Setup { env, user, app, deployment, terms: _ } = setup();
    let credit = credits::credit();
    let leaf_index = env.send_l1_to_l2_message_from_secret_hash(
        credit.content,
        credits::SECRET_HASH,
        deployment.vault,
        deployment.ledger,
    );
    env.call_private(
        user,
        RelayAppTest::at(app).deliver_credit_twice(deployment.ledger, credit.app, credit.amount, leaf_index),
    );
}

#[test(should_fail_with = "Insufficient balance for the request")]
unconstrained fn requests_that_only_fit_the_balance_one_by_one_fail_together() {
    let setup = setup();
    let mut terms = setup.terms;
    terms.relay_tip = BALANCE / 2;
    let _ = setup.env.call_private(
        setup.user,
        RelayAppTest::at(setup.app).request_largest(setup.deployment.ledger, terms, 2),
    );
}

#[test]
unconstrained fn the_calldata_of_seven_of_the_largest_requests_is_valid() {
    let setup = setup();
    let _ = setup.env.call_private(
        setup.user,
        RelayAppTest::at(setup.app).request_largest(setup.deployment.ledger, setup.terms, 7),
    );
    assert_eq(setup.balance(), BALANCE - 7 * RESERVATION);
}

#[test(should_fail_with = "Too many total args to all enqueued public calls")]
unconstrained fn the_calldata_of_eight_of_the_largest_requests_is_too_long() {
    let setup = setup();
    let _ = setup.env.call_private(
        setup.user,
        RelayAppTest::at(setup.app).request_largest(setup.deployment.ledger, setup.terms, 8),
    );
}
