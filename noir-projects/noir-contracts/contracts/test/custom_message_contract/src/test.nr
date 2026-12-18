use crate::{handle_multi_log_message, MULTI_LOG_MSG_TYPE_ID, NUM_MULTI_LOG_PARTS};
use crate::multi_log::{delete_finalized_multi_logs, MULTI_LOG_TYPE_ID, MultiLog};
use aztec::{
    facts::{FactScope, get_fact_collections_by_type},
    messages::processing::ResolvedTx,
    protocol::address::AztecAddress,
    test::helpers::test_environment::TestEnvironment,
};

unconstrained fn setup() -> (TestEnvironment, AztecAddress) {
    let mut env = TestEnvironment::new();
    let recipient = env.create_light_account();
    (env, recipient)
}

/// Receives a part of a multi-log event, emitted in `block_number`.
unconstrained fn receive_part(
    contract_address: AztecAddress,
    recipient: AztecAddress,
    part_number: u32,
    block_number: u32,
) {
    let message_id = 1;
    handle_multi_log_message(
        contract_address,
        MULTI_LOG_MSG_TYPE_ID,
        MultiLog::<NUM_MULTI_LOG_PARTS>::pack_part_metadata(part_number),
        BoundedVec::from_array([message_id, 2, 3]),
        ResolvedTx {
            tx_hash: 4,
            unique_note_hashes_in_tx: BoundedVec::new(),
            first_nullifier_in_tx: 5,
            block_number,
            block_hash: 6,
        },
        recipient,
    );
}

unconstrained fn count_tracked_events(contract_address: AztecAddress, recipient: AztecAddress) -> u32 {
    get_fact_collections_by_type(
        contract_address,
        FactScope::account(recipient),
        MULTI_LOG_TYPE_ID,
    )
        .len()
}

#[test]
unconstrained fn a_complete_event_is_tracked_until_its_block_is_finalized() {
    let (env, recipient) = setup();
    // TXE finalizes every mined block, so only a block that is yet to be mined is not finalized.
    let pending_block_number = env.last_block_number() + 1;

    env.utility_context(|context| {
        let contract_address = context.this_address();
        receive_part(contract_address, recipient, 0, pending_block_number);
        receive_part(contract_address, recipient, 1, pending_block_number);

        delete_finalized_multi_logs(contract_address, recipient);
        assert_eq(count_tracked_events(contract_address, recipient), 1);
    });

    env.mine_block();

    env.utility_context(|context| {
        let contract_address = context.this_address();
        delete_finalized_multi_logs(contract_address, recipient);
        assert_eq(count_tracked_events(contract_address, recipient), 0);
    });
}

#[test]
unconstrained fn an_incomplete_event_is_tracked_until_its_block_is_finalized() {
    let (env, recipient) = setup();
    let pending_block_number = env.last_block_number() + 1;

    env.utility_context(|context| {
        let contract_address = context.this_address();
        receive_part(contract_address, recipient, 0, pending_block_number);

        delete_finalized_multi_logs(contract_address, recipient);
        assert_eq(count_tracked_events(contract_address, recipient), 1);
    });

    env.mine_block();

    env.utility_context(|context| {
        let contract_address = context.this_address();
        delete_finalized_multi_logs(contract_address, recipient);
        assert_eq(count_tracked_events(contract_address, recipient), 0);
    });
}
