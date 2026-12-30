use crate::{DEPOSIT_SECRET, exit_content, RelayTestBridge};
use aztec::{
    hash::compute_secret_hash,
    oracle::message_processing::get_tx_effect,
    protocol::{
        address::{AztecAddress, EthAddress},
        hash::compute_l2_to_l1_message_hash,
        messaging::l2_to_l1_message::L2ToL1Message,
        traits::FromField,
    },
    test::helpers::{
        authwit::add_private_authwit_from_call,
        test_environment::{CallPrivateOptions, TestEnvironment},
        txe_oracles,
    },
};
use token::Token;
use token_portal_content_hash_lib::get_mint_to_private_content_hash;

global PORTAL: Field = 0x5678;
global EXIT_ID: Field = 5;
global AMOUNT: u128 = 1000;

struct Setup {
    env: TestEnvironment,
    operator: AztecAddress,
    stranger: AztecAddress,
    token: AztecAddress,
    bridge: AztecAddress,
}

/// Deploys the token and the bridge, and leaves the bridge as the only one that can mint.
unconstrained fn setup() -> Setup {
    let mut env = TestEnvironment::new();
    let operator = env.create_contract_account();
    let stranger = env.create_contract_account();
    let token = env.deploy("@token_contract/Token").with_public_initializer(
        operator,
        Token::interface().constructor(
            operator,
            "RelayTest0000000000000000000000",
            "RT00000000000000000000000000000",
            18,
        ),
    );
    let bridge = deploy_bridge(&mut env, operator, token, PORTAL);
    env.call_public(operator, Token::at(token).set_minter(bridge, true));
    env.call_public(operator, Token::at(token).set_minter(operator, false));
    env.call_public(operator, Token::at(token).set_admin(bridge));
    Setup { env, operator, stranger, token, bridge }
}

unconstrained fn deploy_bridge(
    env: &mut TestEnvironment,
    operator: AztecAddress,
    token: AztecAddress,
    portal: Field,
) -> AztecAddress {
    let config = RelayTestBridge::Config { operator, token, portal: EthAddress::from_field(portal) };
    env.deploy("RelayTestBridge").with_public_initializer(operator, RelayTestBridge::interface().constructor(config))
}

impl Setup {
    /// Sends the message of a deposit from an L1 address, and returns its index.
    unconstrained fn send_deposit(self, portal: Field) -> Field {
        self.env.send_l1_to_l2_message_from_secret_hash(
            get_mint_to_private_content_hash(AMOUNT),
            compute_secret_hash([DEPOSIT_SECRET]),
            EthAddress::from_field(portal),
            self.bridge,
        )
    }

    unconstrained fn deposit(self) {
        let leaf_index = self.send_deposit(PORTAL);
        self.env.call_private(self.operator, RelayTestBridge::at(self.bridge).claim(AMOUNT, leaf_index));
    }

    unconstrained fn authorize_exit(self, amount: u128) {
        let burn = Token::at(self.token).burn_private(self.operator, amount, EXIT_ID);
        add_private_authwit_from_call(self.env, self.operator, self.bridge, burn);
    }

    unconstrained fn balance_of(self, owner: AztecAddress) -> u128 {
        self.env.execute_utility([owner], Token::at(self.token).balance_of_private(owner))
    }

    unconstrained fn supply(self) -> u128 {
        self.env.view_public(Token::at(self.token).total_supply())
    }
}

/// The tests of the portal have the same value.
#[test]
unconstrained fn the_content_of_an_exit_matches_the_one_of_the_portal() {
    assert_eq(exit_content(EXIT_ID, AMOUNT), 0x001a9bcaec971b7254244e5a18102bce56b7842b5cfc0193db93bd3da6c01e96);
}

/// The portal has the same value as a constant.
#[test]
unconstrained fn the_secret_of_deposits_has_the_hash_that_the_portal_sends() {
    assert_eq(
        compute_secret_hash([DEPOSIT_SECRET]),
        0x1f8eff65d91ed781c2e7a28a2ff99b7f7506b7293121b5ffcf3cd339c84d2250,
    );
}

#[test]
unconstrained fn a_deposit_is_minted_to_the_operator() {
    let setup = setup();
    setup.deposit();
    assert_eq(setup.balance_of(setup.operator), AMOUNT);
    assert_eq(setup.supply(), AMOUNT);
}

#[test(should_fail_with = "Only the operator can claim")]
unconstrained fn strangers_cannot_claim() {
    let setup = setup();
    let leaf_index = setup.send_deposit(PORTAL);
    setup.env.call_private(setup.stranger, RelayTestBridge::at(setup.bridge).claim(AMOUNT, leaf_index));
}

#[test(should_fail)]
unconstrained fn a_deposit_is_claimed_once() {
    let setup = setup();
    let leaf_index = setup.send_deposit(PORTAL);
    let claim = RelayTestBridge::at(setup.bridge).claim(AMOUNT, leaf_index);
    setup.env.call_private(setup.operator, claim);
    assert_eq(setup.supply(), AMOUNT);
    setup.env.call_private(setup.operator, claim);
}

#[test(should_fail)]
unconstrained fn only_deposits_of_the_portal_are_claimed() {
    let setup = setup();
    let leaf_index = setup.send_deposit(PORTAL + 1);
    setup.env.call_private(setup.operator, RelayTestBridge::at(setup.bridge).claim(AMOUNT, leaf_index));
}

#[test]
unconstrained fn an_exit_burns_and_sends_its_message() {
    let setup = setup();
    setup.deposit();
    setup.authorize_exit(300);
    let content = setup.env.call_private(setup.operator, RelayTestBridge::at(setup.bridge).exit(EXIT_ID, 300));

    assert_eq(content, exit_content(EXIT_ID, 300));
    let tx_hash = txe_oracles::get_last_tx_effects().tx_hash;
    let effects = setup.env.utility_context(|_| get_tx_effect(tx_hash)).unwrap();
    let (chain_id, version) = setup.env.private_context(|context| (context.chain_id(), context.version()));
    let message = L2ToL1Message { recipient: EthAddress::from_field(PORTAL), content }.scope(setup.bridge);
    assert_eq(effects.l2_to_l1_msgs, [compute_l2_to_l1_message_hash(message, version, chain_id), 0, 0, 0, 0, 0, 0, 0]);
    assert_eq(setup.balance_of(setup.operator), AMOUNT - 300);
    assert_eq(setup.supply(), AMOUNT - 300);
}

#[test(should_fail_with = "Unknown auth witness for message hash")]
unconstrained fn strangers_cannot_exit_without_an_authorization() {
    let setup = setup();
    setup.deposit();
    // Even if they could read the notes of the operator.
    let options = CallPrivateOptions::new().with_additional_scopes([setup.operator]);
    let _ = setup.env.call_private_opts(setup.stranger, options, RelayTestBridge::at(setup.bridge).exit(EXIT_ID, 300));
}

#[test(should_fail_with = "Unknown auth witness for message hash")]
unconstrained fn an_authorization_is_for_one_amount() {
    let setup = setup();
    setup.deposit();
    setup.authorize_exit(300);
    let _ = setup.env.call_private(setup.operator, RelayTestBridge::at(setup.bridge).exit(EXIT_ID, 301));
}

#[test(should_fail)]
unconstrained fn the_same_exit_does_not_work_twice() {
    let setup = setup();
    setup.deposit();
    setup.authorize_exit(300);
    let exit = RelayTestBridge::at(setup.bridge).exit(EXIT_ID, 300);
    let _ = setup.env.call_private(setup.operator, exit);
    assert_eq(setup.balance_of(setup.operator), AMOUNT - 300);
    let _ = setup.env.call_private(setup.operator, exit);
}

#[test(should_fail_with = "caller is not minter")]
unconstrained fn the_first_admin_cannot_mint_after_the_setup() {
    let setup = setup();
    setup.env.call_public(setup.operator, Token::at(setup.token).mint_to_public(setup.operator, 1));
}

#[test(should_fail_with = "caller is not admin")]
unconstrained fn the_first_admin_cannot_become_a_minter_again() {
    let setup = setup();
    setup.env.call_public(setup.operator, Token::at(setup.token).set_minter(setup.operator, true));
}

#[test(should_fail_with = "The portal cannot be zero")]
unconstrained fn the_bridge_needs_a_portal() {
    let mut env = TestEnvironment::new();
    let operator = env.create_light_account();
    let _ = deploy_bridge(&mut env, operator, AztecAddress::from_field(1), 0);
}
