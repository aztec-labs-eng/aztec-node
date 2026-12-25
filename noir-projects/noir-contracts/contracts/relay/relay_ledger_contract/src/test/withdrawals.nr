use crate::{
    credit::credit_content,
    RelayLedger,
    test::{PAYLOAD_HASH, set_balance, setup, setup_with_immutables_hash, valid_terms, VAULT},
};
use aztec::{
    event::event_interface::EventInterface,
    oracle::message_processing::get_tx_effect,
    protocol::{
        abis::function_selector::FunctionSelector,
        address::{AztecAddress, EthAddress},
        constants::DOM_SEP__EVENT_LOG_TAG,
        hash::{compute_l2_to_l1_message_hash, compute_log_tag, compute_siloed_nullifier},
        messaging::l2_to_l1_message::L2ToL1Message,
        traits::ToField,
    },
    test::helpers::{test_environment::TestEnvironment, txe_oracles},
};
use relay_request_lib::{request::RelayDeployment, test::vectors::credits, withdrawal::RelayWithdrawal};

global RECIPIENT: EthAddress = EthAddress::from_field(0xbeef);
global SALT: Field = 5;
global BALANCE: u128 = 1_000;
global MAX_U128: u128 = 0xffffffffffffffffffffffffffffffff;

/// A test environment with a ledger, and an app with a balance of [`BALANCE`].
struct Setup {
    env: TestEnvironment,
    ledger: AztecAddress,
    app: AztecAddress,
    deployment: RelayDeployment,
}

impl Setup {
    unconstrained fn new() -> Self {
        let (env, ledger, app) = setup();
        set_balance(env, ledger, app, BALANCE);
        let (l1_chain_id, rollup_version) = env.private_context(|context| (context.chain_id(), context.version()));
        let deployment = RelayDeployment { l1_chain_id, rollup_version, ledger, vault: EthAddress::from_field(VAULT) };
        Self { env, ledger, app, deployment }
    }

    unconstrained fn withdraw(self, amount: u128, salt: Field) {
        self.withdraw_to(RECIPIENT, amount, salt);
    }

    unconstrained fn withdraw_to(self, recipient: EthAddress, amount: u128, salt: Field) {
        self.env.call_public(self.app, RelayLedger::at(self.ledger).withdraw(amount, recipient, salt));
    }

    unconstrained fn balance_of(self, app: AztecAddress) -> u128 {
        self.env.view_public(RelayLedger::at(self.ledger).balance_of(app))
    }

    /// Checks that the last transaction only authorized a withdrawal: its nullifier, its message and its raw log.
    unconstrained fn assert_last_tx_withdrew(
        self,
        app: AztecAddress,
        recipient: EthAddress,
        amount: u128,
        salt: Field,
    ) {
        let RelayDeployment { l1_chain_id, rollup_version, ledger: _, vault } = self.deployment;
        let id = RelayWithdrawal { app, salt, amount, recipient }.id(self.deployment);

        let tx_hash = txe_oracles::get_last_tx_effects().tx_hash;
        let effect = self.env.utility_context(|_| get_tx_effect(tx_hash)).unwrap();
        // The first nullifier is the one of the transaction.
        assert_eq(effect.nullifiers[1], compute_siloed_nullifier(self.ledger, id));
        assert_eq(effect.nullifiers[2], 0);
        let message = L2ToL1Message { recipient: vault, content: id };
        let message_hash = compute_l2_to_l1_message_hash(message.scope(self.ledger), rollup_version, l1_chain_id);
        assert_eq(effect.l2_to_l1_msgs, [message_hash, 0, 0, 0, 0, 0, 0, 0]);

        let tag = compute_log_tag(
            RelayLedger::WithdrawalRequested::get_event_type_id().to_field(),
            DOM_SEP__EVENT_LOG_TAG,
        );
        let expected = [5, self.ledger.to_field(), tag, app.to_field(), salt, amount as Field, recipient.to_field()];
        assert_eq(effect.public_logs.length, expected.len());
        for i in 0..expected.len() {
            assert_eq(effect.public_logs.payload[i], expected[i]);
        }
    }
}

#[test]
unconstrained fn withdraws_in_parts_to_the_last_unit() {
    let setup = Setup::new();
    setup.withdraw(BALANCE - 1, 1);
    setup.assert_last_tx_withdrew(setup.app, RECIPIENT, BALANCE - 1, 1);
    assert_eq(setup.balance_of(setup.app), 1);

    setup.withdraw(1, 2);
    setup.assert_last_tx_withdrew(setup.app, RECIPIENT, 1, 2);
    assert_eq(setup.balance_of(setup.app), 0);
}

#[test]
unconstrained fn withdraws_the_largest_values() {
    let setup = Setup::new();
    set_balance(setup.env, setup.ledger, setup.app, MAX_U128);
    let recipient = EthAddress::from_field(0xffffffffffffffffffffffffffffffffffffffff);
    setup.withdraw_to(recipient, MAX_U128, -1);
    setup.assert_last_tx_withdrew(setup.app, recipient, MAX_U128, -1);
    assert_eq(setup.balance_of(setup.app), 0);
}

#[test]
unconstrained fn withdraws_twice_with_other_salts() {
    let setup = Setup::new();
    setup.withdraw(300, 1);
    setup.withdraw(300, 2);
    setup.assert_last_tx_withdrew(setup.app, RECIPIENT, 300, 2);
    assert_eq(setup.balance_of(setup.app), BALANCE - 600);
}

#[test(should_fail_with = "ullifier")]
unconstrained fn the_same_withdrawal_twice_fails() {
    let setup = Setup::new();
    setup.withdraw(300, SALT);
    setup.withdraw(300, SALT);
}

#[test(should_fail_with = "Insufficient balance for the withdrawal")]
unconstrained fn more_than_the_balance_fails() {
    Setup::new().withdraw(BALANCE + 1, SALT);
}

#[test]
unconstrained fn each_caller_withdraws_from_its_own_balance() {
    let mut setup = Setup::new();
    let other_app = setup.env.create_light_account();
    set_balance(setup.env, setup.ledger, other_app, 400);

    setup.withdraw(300, SALT);
    assert_eq(setup.balance_of(other_app), 400);
    // The same values are another withdrawal if another app asks for it.
    setup.env.call_public(other_app, RelayLedger::at(setup.ledger).withdraw(300, RECIPIENT, SALT));
    setup.assert_last_tx_withdrew(other_app, RECIPIENT, 300, SALT);
    assert_eq(setup.balance_of(other_app), 100);
    assert_eq(setup.balance_of(setup.app), BALANCE - 300);
}

#[test(should_fail_with = "Insufficient balance for the withdrawal")]
unconstrained fn a_caller_that_is_not_the_app_fails() {
    let mut setup = Setup::new();
    let other = setup.env.create_light_account();
    setup.env.call_public(other, RelayLedger::at(setup.ledger).withdraw(1, RECIPIENT, SALT));
}

#[test(should_fail_with = "Withdrawals need a visible caller")]
unconstrained fn hidden_caller_fails() {
    let setup = Setup::new();
    setup.env.call_public_incognito(RelayLedger::at(setup.ledger).withdraw(1, RECIPIENT, SALT));
}

#[test]
unconstrained fn leaves_what_is_reserved_for_requests() {
    let setup = Setup::new();
    let terms = valid_terms(setup.env);
    set_balance(setup.env, setup.ledger, setup.app, terms.reservation() + 7);
    let request = RelayLedger::at(setup.ledger).request_relay_4_fields(terms, SALT, PAYLOAD_HASH, [0; 4]);
    let _ = setup.env.call_private(setup.app, request);
    assert_eq(setup.balance_of(setup.app), 7);
    // The salt of a request can also be the one of a withdrawal.
    setup.withdraw(7, SALT);
    assert_eq(setup.balance_of(setup.app), 0);
}

#[test(should_fail_with = "Insufficient balance for the withdrawal")]
unconstrained fn what_is_reserved_for_requests_fails() {
    let setup = Setup::new();
    let terms = valid_terms(setup.env);
    set_balance(setup.env, setup.ledger, setup.app, terms.reservation() + 7);
    let request = RelayLedger::at(setup.ledger).request_relay_4_fields(terms, SALT, PAYLOAD_HASH, [0; 4]);
    let _ = setup.env.call_private(setup.app, request);
    setup.withdraw(8, SALT);
}

#[test]
unconstrained fn withdraws_a_credit_of_one_unit() {
    let setup = Setup::new();
    setup.withdraw(BALANCE, 1);
    let leaf_index = setup.env.send_l1_to_l2_message_from_secret_hash(
        credit_content(setup.app, 1),
        credits::SECRET_HASH,
        EthAddress::from_field(VAULT),
        setup.ledger,
    );
    setup.env.call_public(setup.app, RelayLedger::at(setup.ledger).credit_public(setup.app, 1, leaf_index));
    assert_eq(setup.balance_of(setup.app), 1);
    setup.withdraw(1, 2);
    setup.assert_last_tx_withdrew(setup.app, RECIPIENT, 1, 2);
    assert_eq(setup.balance_of(setup.app), 0);
}

#[test(should_fail_with = "Cannot withdraw a zero amount")]
unconstrained fn zero_amount_fails() {
    Setup::new().withdraw(0, SALT);
}

#[test(should_fail_with = "Cannot withdraw to the zero address")]
unconstrained fn zero_recipient_fails() {
    Setup::new().withdraw_to(EthAddress::zero(), 1, SALT);
}

#[test(should_fail_with = "Cannot withdraw to the vault")]
unconstrained fn vault_as_recipient_fails() {
    Setup::new().withdraw_to(EthAddress::from_field(VAULT), 1, SALT);
}

#[test(should_fail_with = "call to assert_max_bit_size")]
unconstrained fn recipient_over_160_bits_fails() {
    let setup = Setup::new();
    let mut call = RelayLedger::at(setup.ledger).withdraw(1, RECIPIENT, SALT);
    call.args[1] = 0x10000000000000000000000000000000000000000;
    setup.env.call_public(setup.app, call);
}

// Public functions take integers modulo their size, so a wider argument does not fail.
#[test]
unconstrained fn amount_over_128_bits_only_withdraws_what_it_debits() {
    let setup = Setup::new();
    let mut call = RelayLedger::at(setup.ledger).withdraw(300, RECIPIENT, SALT);
    call.args[0] += 0x100000000000000000000000000000000;
    setup.env.call_public(setup.app, call);
    setup.assert_last_tx_withdrew(setup.app, RECIPIENT, 300, SALT);
    assert_eq(setup.balance_of(setup.app), BALANCE - 300);
}

#[test(should_fail_with = "The ledger has no vault")]
unconstrained fn ledger_with_no_vault_fails() {
    let (env, ledger, app) = setup_with_immutables_hash(0);
    env.call_public(app, RelayLedger::at(ledger).withdraw(1, RECIPIENT, SALT));
}

/// Apps can call the ledger with this selector, without a dependency on the contract.
#[test]
unconstrained fn has_the_agreed_selector() {
    let call = RelayLedger::at(AztecAddress::zero()).withdraw(1, RECIPIENT, SALT);
    assert_eq(call.selector, FunctionSelector::from_signature("withdraw(u128,(Field),Field)"));
}
