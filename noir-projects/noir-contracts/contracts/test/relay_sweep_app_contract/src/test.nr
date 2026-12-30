use crate::SweepApp;
use aztec::{
    protocol::address::{AztecAddress, EthAddress},
    state_vars::{Map, PublicMutable, StateVariable},
    test::helpers::test_environment::{DeployOptions, TestEnvironment},
};
use relay_ledger_contract::RelayLedger;
use relay_request_lib::{
    payload::{RelayPayload, VANILLA_PAYLOAD_TYPE},
    request::{RelayDeployment, RelayRequest},
    terms::RelayTerms,
};

global VAULT: Field = 0x1234;
global SWEEP: Field = 0x5678;
global RECOVERY: Field = 0xbeef;
global SALT: Field = 5;
global BALANCE: u128 = 1_000_000;

struct Setup {
    env: TestEnvironment,
    owner: AztecAddress,
    stranger: AztecAddress,
    ledger: AztecAddress,
    app: AztecAddress,
    terms: RelayTerms,
}

unconstrained fn setup() -> Setup {
    let mut env = TestEnvironment::new();
    let owner = env.create_contract_account();
    let stranger = env.create_contract_account();
    let ledger = env
        .deploy_opts(DeployOptions::new().with_immutables_hash(VAULT), "@relay_ledger_contract/RelayLedger")
        .without_initializer();
    let app = env.deploy("SweepApp").with_public_initializer(
        owner,
        SweepApp::interface().constructor(
            owner,
            ledger,
            EthAddress::from_field(SWEEP),
            EthAddress::from_field(RECOVERY),
        ),
    );
    env.public_context_at(ledger, |context| {
        let balances: Map<AztecAddress, PublicMutable<u128, _>, _> =
            Map::new(context, RelayLedger::storage_layout().balances.slot);
        balances.at(app).write(BALANCE);
    });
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
    Setup { env, owner, stranger, ledger, app, terms }
}

impl Setup {
    unconstrained fn balance(self) -> u128 {
        self.env.view_public(RelayLedger::at(self.ledger).balance_of(self.app))
    }
}

#[test]
unconstrained fn the_owner_requests_a_sweep() {
    let setup = setup();
    let request_id =
        setup.env.call_private(setup.owner, SweepApp::at(setup.app).request_sweep(setup.terms, SALT, 7, 1000));

    let payload = RelayPayload {
        payload_type: VANILLA_PAYLOAD_TYPE,
        target: EthAddress::from_field(SWEEP),
        selector: 0xb7535bc8,
        flags: 0,
        fixed_args: 7.to_be_bytes::<32>().concat(1000.to_be_bytes::<32>()),
        messages: [],
        handler_data: [],
    };
    let (a, b) = setup.terms.pack();
    let (l1_chain_id, rollup_version) = setup.env.private_context(|context| (context.chain_id(), context.version()));
    let deployment =
        RelayDeployment { l1_chain_id, rollup_version, ledger: setup.ledger, vault: EthAddress::from_field(VAULT) };
    let request = RelayRequest { app: setup.app, salt: SALT, payload_hash: payload.hash(), a, b };
    assert_eq(request_id, request.id(deployment));
    assert_eq(setup.balance(), BALANCE - setup.terms.reservation());
}

#[test]
unconstrained fn the_owner_withdraws() {
    let setup = setup();
    setup.env.call_private(setup.owner, SweepApp::at(setup.app).withdraw(SALT, BALANCE));
    assert_eq(setup.balance(), 0);
}

#[test(should_fail)]
unconstrained fn a_stranger_cannot_request_a_sweep() {
    let setup = setup();
    let _ = setup.env.call_private(setup.stranger, SweepApp::at(setup.app).request_sweep(setup.terms, SALT, 7, 1000));
}

#[test(should_fail)]
unconstrained fn a_stranger_cannot_withdraw() {
    let setup = setup();
    setup.env.call_private(setup.stranger, SweepApp::at(setup.app).withdraw(SALT, BALANCE));
}
