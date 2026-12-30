use crate::{RelayScenarioApp, SCENARIO_LEN, URL_PREFIX_LEN};
use aztec::{
    oracle::message_processing::get_tx_effect,
    protocol::{
        address::{AztecAddress, EthAddress},
        blob_data::TxEffect,
        hash::{compute_l2_to_l1_message_hash, compute_siloed_nullifier},
        messaging::l2_to_l1_message::L2ToL1Message,
    },
    state_vars::{Map, PublicMutable, StateVariable},
    test::helpers::{
        authwit::add_private_authwit_from_call,
        test_environment::{DeployOptions, TestEnvironment},
        txe_oracles,
    },
};
use relay_ledger_contract::RelayLedger;
use relay_request_lib::{
    payload::{MessageReference, RelayPayload, VANILLA_PAYLOAD_TYPE, WITNESSES_FLAG},
    request::{RelayDeployment, RelayRequest},
    terms::RelayTerms,
    withdrawal::RelayWithdrawal,
};
use relay_test_bridge_contract::{DEPOSIT_SECRET, exit_content, RelayTestBridge};
use token::Token;
use token_portal_content_hash_lib::get_mint_to_private_content_hash;

global VAULT: Field = 0x1234;
global TARGET: Field = 0x5678;
global RESOLVER: Field = 0x9abc;
global RECOVERY: Field = 0xbeef;
global URL_PREFIX: str<URL_PREFIX_LEN> =
    "https://relay.test/0000000000000000000000000000000000000000000000000000000000000000000000000/";
global SCENARIO: str<SCENARIO_LEN> = "fail-2?0000000000000000000000000";

global SALT: Field = 5;
global QUESTION: Field = 7;
global BALANCE: u128 = 1_000_000;
global RESERVATION: u128 = 1_200;
global TOKENS: u128 = 1_000;

// The hashes of the payloads that the requests of these tests have. The TypeScript package that prepares the requests
// computes them from the ABI of the L1 contracts, and its tests have the same values.
global SWEEP_PAYLOAD_HASH: Field = 0x19ca026a62c4fcbfa7118153a23af5ab5f72ffe8f2e57668e4c4590eede5ff;
global SERVER_PAYLOAD_HASH: Field = 0x8586bde346113f443a76a6193aa153a13bea75b7efa6b1750ee0f9b8804d;
global RESOLVER_PAYLOAD_HASH: Field = 0xb80027fc40644c55cd5e3c0cad2bee04cea00dd63272c70a272ff9691502f9;

struct Setup {
    env: TestEnvironment,
    operator: AztecAddress,
    stranger: AztecAddress,
    token: AztecAddress,
    bridge: AztecAddress,
    app: AztecAddress,
    deployment: RelayDeployment,
    terms: RelayTerms,
}

unconstrained fn setup() -> Setup {
    let mut env = TestEnvironment::new();
    let operator = env.create_contract_account();
    let stranger = env.create_contract_account();
    let ledger = env
        .deploy_opts(DeployOptions::new().with_immutables_hash(VAULT), "@relay_ledger_contract/RelayLedger")
        .without_initializer();
    let token = env.deploy("@token_contract/Token").with_public_initializer(
        operator,
        Token::interface().constructor(
            operator,
            "RelayTest0000000000000000000000",
            "RT00000000000000000000000000000",
            18,
        ),
    );
    let bridge_config = RelayTestBridge::Config { operator, token, portal: EthAddress::from_field(TARGET) };
    let bridge = env.deploy("@relay_test_bridge_contract/RelayTestBridge").with_public_initializer(
        operator,
        RelayTestBridge::interface().constructor(bridge_config),
    );
    env.call_public(operator, Token::at(token).set_minter(bridge, true));

    let config = RelayScenarioApp::Config {
        operator,
        ledger,
        vault: EthAddress::from_field(VAULT),
        sweep: EthAddress::from_field(TARGET),
        target: EthAddress::from_field(TARGET),
        resolver: EthAddress::from_field(RESOLVER),
        bridge,
        recovery: EthAddress::from_field(RECOVERY),
    };
    let app = env.deploy("RelayScenarioApp").with_public_initializer(
        operator,
        RelayScenarioApp::interface().constructor(config, URL_PREFIX),
    );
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
    Setup { env, operator, stranger, token, bridge, app, deployment, terms }
}

impl Setup {
    unconstrained fn request_id(self, terms: RelayTerms, payload_hash: Field) -> Field {
        let (a, b) = terms.pack();
        RelayRequest { app: self.app, salt: SALT, payload_hash, a, b }.id(self.deployment)
    }

    unconstrained fn balance(self) -> u128 {
        self.env.view_public(RelayLedger::at(self.deployment.ledger).balance_of(self.app))
    }

    unconstrained fn tokens(self) -> u128 {
        self.env.execute_utility([self.operator], Token::at(self.token).balance_of_private(self.operator))
    }

    unconstrained fn last_effects(self) -> TxEffect {
        let tx_hash = txe_oracles::get_last_tx_effects().tx_hash;
        self.env.utility_context(|_| get_tx_effect(tx_hash)).unwrap()
    }

    unconstrained fn message_hash(self, sender: AztecAddress, recipient: EthAddress, content: Field) -> Field {
        compute_l2_to_l1_message_hash(
            L2ToL1Message { recipient, content }.scope(sender),
            self.deployment.rollup_version,
            self.deployment.l1_chain_id,
        )
    }

    /// Gives tokens to the operator, and authorizes the bridge to burn some of them.
    unconstrained fn prepare_exit(self, amount: u128) {
        let leaf_index = self.env.send_l1_to_l2_message(
            get_mint_to_private_content_hash(TOKENS),
            DEPOSIT_SECRET,
            EthAddress::from_field(TARGET),
            self.bridge,
        );
        self.env.call_private(self.operator, RelayTestBridge::at(self.bridge).claim(TOKENS, leaf_index));
        let burn = Token::at(self.token).burn_private(self.operator, amount, SALT);
        add_private_authwit_from_call(self.env, self.operator, self.bridge, burn);
    }
}

#[test]
unconstrained fn requests_a_sweep() {
    let setup = setup();
    let request_id = setup.env.call_private(
        setup.operator,
        RelayScenarioApp::at(setup.app).request_sweep(setup.terms, SALT, 7, 1000),
    );
    assert_eq(request_id, setup.request_id(setup.terms, SWEEP_PAYLOAD_HASH));
    assert_eq(setup.balance(), BALANCE - RESERVATION);
}

#[test]
unconstrained fn requests_an_answer_from_a_server() {
    let setup = setup();
    let request_id = setup.env.call_private(
        setup.operator,
        RelayScenarioApp::at(setup.app).request_answer_from_server(setup.terms, SALT, QUESTION, SCENARIO),
    );
    assert_eq(request_id, setup.request_id(setup.terms, SERVER_PAYLOAD_HASH));
    assert_eq(setup.balance(), BALANCE - RESERVATION);
}

#[test]
unconstrained fn requests_an_answer_from_a_resolver() {
    let setup = setup();
    let request_id = setup.env.call_private(
        setup.operator,
        RelayScenarioApp::at(setup.app).request_answer_from_resolver(setup.terms, SALT, QUESTION, SCENARIO),
    );
    assert_eq(request_id, setup.request_id(setup.terms, RESOLVER_PAYLOAD_HASH));
    assert_eq(setup.balance(), BALANCE - RESERVATION);
}

#[test]
unconstrained fn exits_with_a_latency_tip() {
    let setup = setup();
    setup.prepare_exit(300);
    let mut terms = setup.terms;
    terms.latency_tip = 40;
    terms.latency_deadline = terms.deadline;
    let request_id = setup.env.call_private(setup.operator, RelayScenarioApp::at(setup.app).exit(terms, SALT, 300));

    let portal = EthAddress::from_field(TARGET);
    let exit_message = setup.message_hash(setup.bridge, portal, exit_content(SALT, 300));
    let payload = RelayPayload {
        payload_type: VANILLA_PAYLOAD_TYPE,
        target: portal,
        selector: 0x22befe41,
        flags: WITNESSES_FLAG,
        fixed_args: SALT.to_be_bytes::<32>().concat(300.to_be_bytes::<32>()).concat(96.to_be_bytes::<32>()),
        messages: [MessageReference::new(exit_message)],
        handler_data: [],
    };
    assert_eq(request_id, setup.request_id(terms, payload.hash()));
    let request_message = setup.message_hash(setup.deployment.ledger, setup.deployment.vault, request_id);
    assert_eq(setup.last_effects().l2_to_l1_msgs, [exit_message, request_message, 0, 0, 0, 0, 0, 0]);
    assert_eq(setup.balance(), BALANCE - RESERVATION - 40);
    assert_eq(setup.tokens(), TOKENS - 300);
}

#[test(should_fail_with = "Unknown auth witness for message hash")]
unconstrained fn an_exit_needs_the_authorization_of_the_burn() {
    let setup = setup();
    setup.prepare_exit(300);
    let _ = setup.env.call_private(setup.operator, RelayScenarioApp::at(setup.app).exit(setup.terms, SALT, 301));
}

#[test]
unconstrained fn requests_only_a_proof() {
    let setup = setup();
    let deadline = setup.terms.deadline;
    let request_id =
        setup.env.call_private(setup.operator, RelayScenarioApp::at(setup.app).request_fast_proof(SALT, 300, deadline));
    assert_eq(request_id, setup.request_id(RelayTerms::proof_only(300, deadline), 0));
    assert_eq(setup.balance(), BALANCE - 300);
}

#[test]
unconstrained fn withdraws_everything_to_the_recovery_account() {
    let setup = setup();
    setup.env.call_private(setup.operator, RelayScenarioApp::at(setup.app).withdraw(SALT, BALANCE));
    let withdrawal =
        RelayWithdrawal { app: setup.app, salt: SALT, amount: BALANCE, recipient: EthAddress::from_field(RECOVERY) };
    let deployment = setup.deployment;
    let message = setup.message_hash(deployment.ledger, deployment.vault, withdrawal.id(deployment));
    assert_eq(setup.last_effects().l2_to_l1_msgs, [message, 0, 0, 0, 0, 0, 0, 0]);
    assert_eq(setup.balance(), 0);
}

#[test]
unconstrained fn withdraws_and_requests_the_call_that_pays() {
    let setup = setup();
    let request_id = setup.env.call_private(
        setup.operator,
        RelayScenarioApp::at(setup.app).withdraw_and_request_relay(setup.terms, SALT, 500),
    );
    let withdrawal =
        RelayWithdrawal { app: setup.app, salt: SALT, amount: 500, recipient: EthAddress::from_field(RECOVERY) };
    let payload = withdrawal.finalization_payload(setup.deployment);
    assert_eq(request_id, setup.request_id(setup.terms, payload.hash()));
    let ledger = setup.deployment.ledger;
    let nullifiers = setup.last_effects().nullifiers;
    assert_eq(nullifiers[1], compute_siloed_nullifier(ledger, request_id));
    assert_eq(nullifiers[2], compute_siloed_nullifier(ledger, withdrawal.id(setup.deployment)));
    assert_eq(setup.balance(), BALANCE - RESERVATION - 500);
}

/// Deploys an instance that can only request proofs and withdraw.
unconstrained fn setup_without_targets() -> Setup {
    let mut setup = setup();
    let config = RelayScenarioApp::Config {
        operator: setup.operator,
        ledger: setup.deployment.ledger,
        vault: setup.deployment.vault,
        sweep: EthAddress::zero(),
        target: EthAddress::zero(),
        resolver: EthAddress::zero(),
        bridge: AztecAddress::zero(),
        recovery: EthAddress::from_field(RECOVERY),
    };
    let no_url: str<URL_PREFIX_LEN> = [0; URL_PREFIX_LEN].as_str_unchecked();
    setup.app = setup.env.deploy("RelayScenarioApp").with_public_initializer(
        setup.operator,
        RelayScenarioApp::interface().constructor(config, no_url),
    );
    setup
}

#[test(should_fail_with = "This instance has no sweep")]
unconstrained fn an_instance_without_a_sweep_does_not_request_one() {
    let setup = setup_without_targets();
    let _ = setup.env.call_private(
        setup.operator,
        RelayScenarioApp::at(setup.app).request_sweep(setup.terms, SALT, 7, 1000),
    );
}

#[test(should_fail_with = "This instance has no server")]
unconstrained fn an_instance_without_a_server_does_not_ask_one() {
    let setup = setup_without_targets();
    let call = RelayScenarioApp::at(setup.app).request_answer_from_server(setup.terms, SALT, QUESTION, SCENARIO);
    let _ = setup.env.call_private(setup.operator, call);
}

#[test(should_fail_with = "This instance has no resolver")]
unconstrained fn an_instance_without_a_resolver_does_not_ask_one() {
    let setup = setup_without_targets();
    let call = RelayScenarioApp::at(setup.app).request_answer_from_resolver(setup.terms, SALT, QUESTION, SCENARIO);
    let _ = setup.env.call_private(setup.operator, call);
}

#[test(should_fail_with = "This instance has no bridge")]
unconstrained fn an_instance_without_a_bridge_does_not_exit() {
    let setup = setup_without_targets();
    let _ = setup.env.call_private(setup.operator, RelayScenarioApp::at(setup.app).exit(setup.terms, SALT, 300));
}

#[test(should_fail_with = "Only the operator can use this app")]
unconstrained fn strangers_cannot_request_a_sweep() {
    let setup = setup();
    let _ = setup.env.call_private(
        setup.stranger,
        RelayScenarioApp::at(setup.app).request_sweep(setup.terms, SALT, 7, 1000),
    );
}

#[test(should_fail_with = "Only the operator can use this app")]
unconstrained fn strangers_cannot_request_an_answer_from_a_server() {
    let setup = setup();
    let call = RelayScenarioApp::at(setup.app).request_answer_from_server(setup.terms, SALT, QUESTION, SCENARIO);
    let _ = setup.env.call_private(setup.stranger, call);
}

#[test(should_fail_with = "Only the operator can use this app")]
unconstrained fn strangers_cannot_request_an_answer_from_a_resolver() {
    let setup = setup();
    let call = RelayScenarioApp::at(setup.app).request_answer_from_resolver(setup.terms, SALT, QUESTION, SCENARIO);
    let _ = setup.env.call_private(setup.stranger, call);
}

#[test(should_fail_with = "Only the operator can use this app")]
unconstrained fn strangers_cannot_exit() {
    let setup = setup();
    // Even with an authorization that the operator gave for an exit of its own.
    setup.prepare_exit(300);
    let _ = setup.env.call_private(setup.stranger, RelayScenarioApp::at(setup.app).exit(setup.terms, SALT, 300));
}

#[test(should_fail_with = "Only the operator can use this app")]
unconstrained fn strangers_cannot_request_a_proof() {
    let setup = setup();
    let call = RelayScenarioApp::at(setup.app).request_fast_proof(SALT, 300, setup.terms.deadline);
    let _ = setup.env.call_private(setup.stranger, call);
}

#[test(should_fail_with = "Only the operator can use this app")]
unconstrained fn strangers_cannot_withdraw() {
    let setup = setup();
    setup.env.call_private(setup.stranger, RelayScenarioApp::at(setup.app).withdraw(SALT, 500));
}

#[test(should_fail_with = "Only the operator can use this app")]
unconstrained fn strangers_cannot_withdraw_and_request_a_relay() {
    let setup = setup();
    let call = RelayScenarioApp::at(setup.app).withdraw_and_request_relay(setup.terms, SALT, 500);
    let _ = setup.env.call_private(setup.stranger, call);
}
