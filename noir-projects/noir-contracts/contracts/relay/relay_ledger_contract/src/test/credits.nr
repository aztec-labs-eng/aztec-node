use crate::{credit::credit_content, RelayLedger, test::{set_balance, setup, setup_with_immutables_hash, VAULT}};
use aztec::{
    hash::{compute_l1_to_l2_message_hash, compute_l1_to_l2_message_nullifier, compute_secret_hash},
    oracle::message_processing::get_tx_effect,
    protocol::{address::{AztecAddress, EthAddress}, hash::compute_siloed_nullifier, traits::FromField},
    test::helpers::{test_environment::TestEnvironment, txe_oracles},
};
use relay_request_lib::test::{CreditVector, vectors::credits};

global APP: AztecAddress = AztecAddress { inner: 77 };
global AMOUNT: u128 = 1_000;
global MAX_U128: u128 = 0xffffffffffffffffffffffffffffffff;

/// A test environment with a ledger, and an account that delivers credits to other addresses.
struct Setup {
    env: TestEnvironment,
    ledger: AztecAddress,
    relayer: AztecAddress,
}

impl Setup {
    unconstrained fn new() -> Self {
        let (env, ledger, relayer) = setup();
        Self { env, ledger, relayer }
    }

    /// Sends a message from an L1 address to the ledger, with the shared secret hash of credits.
    unconstrained fn send(self, sender: Field, content: Field) -> Field {
        self.env.send_l1_to_l2_message_from_secret_hash(
            content,
            credits::SECRET_HASH,
            EthAddress::from_field(sender),
            self.ledger,
        )
    }

    unconstrained fn send_credit(self) -> Field {
        self.send(VAULT, credit_content(APP, AMOUNT))
    }

    unconstrained fn credit(self, in_public: bool, app: AztecAddress, amount: u128, leaf_index: Field) {
        if in_public {
            self.env.call_public(self.relayer, RelayLedger::at(self.ledger).credit_public(app, amount, leaf_index));
        } else {
            self.env.call_private(self.relayer, RelayLedger::at(self.ledger).credit_private(app, amount, leaf_index));
        }
    }

    unconstrained fn balance_of(self, app: AztecAddress) -> u128 {
        self.env.view_public(RelayLedger::at(self.ledger).balance_of(app))
    }

    /// Checks that the last transaction consumed a message, with the nullifier that the protocol defines for it.
    unconstrained fn assert_last_tx_consumed(self, content: Field, leaf_index: Field) {
        let tx_hash = txe_oracles::get_last_tx_effects().tx_hash;
        let nullifiers = self.env.utility_context(|_| get_tx_effect(tx_hash)).unwrap().nullifiers;
        let (chain_id, version) = self.env.private_context(|context| (context.chain_id(), context.version()));
        let message_hash = compute_l1_to_l2_message_hash(
            EthAddress::from_field(VAULT),
            chain_id,
            self.ledger,
            version,
            content,
            credits::SECRET_HASH,
            leaf_index,
        );
        let nullifier = compute_l1_to_l2_message_nullifier(message_hash, [credits::SECRET]);
        // The first nullifier is the one of the transaction.
        assert_eq(nullifiers[1], compute_siloed_nullifier(self.ledger, nullifier));
        assert_eq(nullifiers[2], 0);
    }
}

unconstrained fn delivers_the_shared_credits(in_public: bool) {
    let setup = Setup::new();
    let vectors = credits::all();
    for i in 0..vectors.len() {
        let CreditVector { app, amount, content } = vectors[i];
        set_balance(setup.env, setup.ledger, app, 0);
        let leaf_index = setup.send(VAULT, content);

        setup.credit(in_public, app, amount, leaf_index);

        setup.assert_last_tx_consumed(content, leaf_index);
        assert_eq(setup.balance_of(app), amount);
    }
}

unconstrained fn replays(first_in_public: bool, second_in_public: bool) {
    let setup = Setup::new();
    let leaf_index = setup.send_credit();
    setup.credit(first_in_public, APP, AMOUNT, leaf_index);
    assert_eq(setup.balance_of(APP), AMOUNT);
    setup.credit(second_in_public, APP, AMOUNT, leaf_index);
}

unconstrained fn overflows(in_public: bool) {
    let setup = Setup::new();
    set_balance(setup.env, setup.ledger, APP, MAX_U128 - AMOUNT + 1);
    setup.credit(in_public, APP, AMOUNT, setup.send_credit());
}

#[test]
unconstrained fn shared_credits_match() {
    let vectors = credits::all();
    for i in 0..vectors.len() {
        assert_eq(credit_content(vectors[i].app, vectors[i].amount), vectors[i].content);
    }
    assert_eq(compute_secret_hash([credits::SECRET]), credits::SECRET_HASH);
}

#[test]
unconstrained fn delivers_the_shared_credits_in_public() {
    delivers_the_shared_credits(true);
}

#[test]
unconstrained fn delivers_the_shared_credits_in_private() {
    delivers_the_shared_credits(false);
}

#[test]
unconstrained fn adds_credits_to_the_balance() {
    let setup = Setup::new();
    let other_app = AztecAddress::from_field(78);
    set_balance(setup.env, setup.ledger, APP, MAX_U128 - 2 * AMOUNT);

    // Both messages are the same but for their index.
    let first = setup.send_credit();
    let second = setup.send_credit();
    setup.credit(true, APP, AMOUNT, second);
    assert_eq(setup.balance_of(APP), MAX_U128 - AMOUNT);
    setup.credit(false, APP, AMOUNT, first);
    assert_eq(setup.balance_of(APP), MAX_U128);
    assert_eq(setup.balance_of(other_app), 0);
}

#[test(should_fail_with = "already nullified")]
unconstrained fn replay_in_public_after_public_fails() {
    replays(true, true);
}

#[test(should_fail_with = "already nullified")]
unconstrained fn replay_in_public_after_private_fails() {
    replays(false, true);
}

#[test(should_fail_with = "No non-nullified L1 to L2 message found")]
unconstrained fn replay_in_private_after_public_fails() {
    replays(true, false);
}

#[test(should_fail_with = "No non-nullified L1 to L2 message found")]
unconstrained fn replay_in_private_after_private_fails() {
    replays(false, false);
}

#[test(should_fail_with = "attempt to add with overflow")]
unconstrained fn overflow_in_public_fails() {
    overflows(true);
}

#[test(should_fail_with = "attempt to add with overflow")]
unconstrained fn overflow_in_private_fails() {
    overflows(false);
}

#[test(should_fail_with = "nonexistent L1-to-L2 message")]
unconstrained fn message_from_another_sender_fails_in_public() {
    let setup = Setup::new();
    setup.credit(true, APP, AMOUNT, setup.send(VAULT + 1, credit_content(APP, AMOUNT)));
}

#[test(should_fail_with = "No L1 to L2 message found")]
unconstrained fn message_from_another_sender_fails_in_private() {
    let setup = Setup::new();
    setup.credit(false, APP, AMOUNT, setup.send(VAULT + 1, credit_content(APP, AMOUNT)));
}

#[test(should_fail_with = "nonexistent L1-to-L2 message")]
unconstrained fn another_app_fails_in_public() {
    let setup = Setup::new();
    setup.credit(true, setup.relayer, AMOUNT, setup.send_credit());
}

#[test(should_fail_with = "No L1 to L2 message found")]
unconstrained fn another_app_fails_in_private() {
    let setup = Setup::new();
    setup.credit(false, setup.relayer, AMOUNT, setup.send_credit());
}

#[test(should_fail_with = "nonexistent L1-to-L2 message")]
unconstrained fn another_amount_fails_in_public() {
    let setup = Setup::new();
    setup.credit(true, APP, AMOUNT + 1, setup.send_credit());
}

#[test(should_fail_with = "No L1 to L2 message found")]
unconstrained fn another_amount_fails_in_private() {
    let setup = Setup::new();
    setup.credit(false, APP, AMOUNT + 1, setup.send_credit());
}

#[test(should_fail_with = "nonexistent L1-to-L2 message")]
unconstrained fn another_index_fails_in_public() {
    let setup = Setup::new();
    setup.credit(true, APP, AMOUNT, setup.send_credit() + 1);
}

#[test(should_fail_with = "No L1 to L2 message found")]
unconstrained fn another_index_fails_in_private() {
    let setup = Setup::new();
    setup.credit(false, APP, AMOUNT, setup.send_credit() + 1);
}

#[test(should_fail_with = "Cannot credit a zero amount")]
unconstrained fn zero_amount_fails_in_public() {
    Setup::new().credit(true, APP, 0, 0);
}

#[test(should_fail_with = "Cannot credit a zero amount")]
unconstrained fn zero_amount_fails_in_private() {
    Setup::new().credit(false, APP, 0, 0);
}

#[test(should_fail_with = "Cannot credit the zero address")]
unconstrained fn zero_app_fails_in_public() {
    Setup::new().credit(true, AztecAddress::zero(), AMOUNT, 0);
}

#[test(should_fail_with = "Cannot credit the zero address")]
unconstrained fn zero_app_fails_in_private() {
    Setup::new().credit(false, AztecAddress::zero(), AMOUNT, 0);
}

// Public functions take integers modulo their size, so a wider argument does not fail.
#[test]
unconstrained fn amount_over_128_bits_only_credits_the_message_in_public() {
    let setup = Setup::new();
    let mut call = RelayLedger::at(setup.ledger).credit_public(APP, AMOUNT, setup.send_credit());
    call.args[1] += 0x100000000000000000000000000000000;
    setup.env.call_public(setup.relayer, call);
    assert_eq(setup.balance_of(APP), AMOUNT);
}

#[test(should_fail_with = "Cannot satisfy constraint")]
unconstrained fn amount_over_128_bits_fails_in_private() {
    let setup = Setup::new();
    let mut call = RelayLedger::at(setup.ledger).credit_private(APP, AMOUNT, setup.send_credit());
    call.args[1] += 0x100000000000000000000000000000000;
    setup.env.call_private(setup.relayer, call);
}

#[test(should_fail_with = "The ledger has no vault")]
unconstrained fn ledger_with_no_vault_fails_in_public() {
    let (env, ledger, relayer) = setup_with_immutables_hash(0);
    env.call_public(relayer, RelayLedger::at(ledger).credit_public(APP, AMOUNT, 0));
}

#[test(should_fail_with = "The ledger has no vault")]
unconstrained fn ledger_with_no_vault_fails_in_private() {
    let (env, ledger, relayer) = setup_with_immutables_hash(0);
    env.call_private(relayer, RelayLedger::at(ledger).credit_private(APP, AMOUNT, 0));
}

#[test(should_fail_with = "call to assert_max_bit_size")]
unconstrained fn ledger_with_an_invalid_vault_fails_in_public() {
    let (env, ledger, relayer) = setup_with_immutables_hash(0x10000000000000000000000000000000000000000);
    env.call_public(relayer, RelayLedger::at(ledger).credit_public(APP, AMOUNT, 0));
}

#[test(should_fail_with = "can only be called by the same contract")]
unconstrained fn external_credit_without_a_message_fails() {
    let setup = Setup::new();
    setup.env.call_public(setup.relayer, RelayLedger::at(setup.ledger)._credit(APP, AMOUNT));
}
