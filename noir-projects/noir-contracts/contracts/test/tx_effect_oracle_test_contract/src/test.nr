use crate::TxEffectOracleTest;
use aztec::{
    oracle::message_processing::get_tx_effect,
    protocol::{
        address::{AztecAddress, EthAddress},
        hash::compute_l2_to_l1_message_hash,
        messaging::l2_to_l1_message::L2ToL1Message,
    },
    test::helpers::{test_environment::TestEnvironment, txe_oracles},
};

#[test]
unconstrained fn tx_effects_agree_across_oracles_and_carry_their_block() {
    let mut env = TestEnvironment::new();

    let contract_address = env.deploy("TxEffectOracleTest").without_initializer();
    let first_tx_hash = txe_oracles::get_last_tx_effects().tx_hash;
    let first_block = env.last_block_number();

    let _ = env.deploy("TxEffectOracleTest").without_initializer();
    let second_tx_hash = txe_oracles::get_last_tx_effects().tx_hash;
    let second_block = env.last_block_number();

    let singular = [
        env.execute_utility([], TxEffectOracleTest::at(contract_address).get_tx_effect_hash(first_tx_hash)),
        env.execute_utility([], TxEffectOracleTest::at(contract_address).get_tx_effect_hash(second_tx_hash)),
    ];

    let batch = env.execute_utility(
        [],
        TxEffectOracleTest::at(contract_address).get_tx_effects_hashes([first_tx_hash, second_tx_hash]),
    );

    let batch_with_block = env.execute_utility(
        [],
        TxEffectOracleTest::at(contract_address).get_tx_effect_with_block_hashes([first_tx_hash, second_tx_hash]),
    );

    // All three oracles return the same effect for a given tx, in request order.
    assert_eq(batch, singular);
    assert_eq(batch_with_block, singular);

    let blocks = env.execute_utility(
        [],
        TxEffectOracleTest::at(contract_address).get_tx_effect_blocks([first_tx_hash, second_tx_hash]),
    );

    assert_eq(blocks[0].block_number, first_block);
    assert_eq(blocks[1].block_number, second_block);
}

#[test]
unconstrained fn get_tx_effect_returns_none_for_unknown_tx() {
    let mut env = TestEnvironment::new();
    let contract_address = env.deploy("TxEffectOracleTest").without_initializer();

    env.execute_utility([], TxEffectOracleTest::at(contract_address).assert_is_none(0x1234));
}

/// Checks that the last transaction sent a single message to L1.
unconstrained fn assert_last_tx_sent(env: TestEnvironment, sender: AztecAddress, message: L2ToL1Message) {
    let tx_hash = txe_oracles::get_last_tx_effects().tx_hash;
    let messages = env.utility_context(|_| get_tx_effect(tx_hash)).unwrap().l2_to_l1_msgs;
    let (chain_id, version) = env.private_context(|context| (context.chain_id(), context.version()));
    let expected = compute_l2_to_l1_message_hash(message.scope(sender), version, chain_id);
    assert_eq(messages, [expected, 0, 0, 0, 0, 0, 0, 0]);
}

#[test]
unconstrained fn tx_effect_has_the_messages_sent_to_l1() {
    let mut env = TestEnvironment::new();
    let account = env.create_light_account();
    let sender = env.deploy("TxEffectOracleTest").without_initializer();
    let recipient = EthAddress::from_field(5);

    env.call_private(account, TxEffectOracleTest::at(sender).send_message_in_private(recipient, 6));
    assert_last_tx_sent(env, sender, L2ToL1Message { recipient, content: 6 });

    env.call_public(account, TxEffectOracleTest::at(sender).send_message_in_public(recipient, 7));
    assert_last_tx_sent(env, sender, L2ToL1Message { recipient, content: 7 });
}
