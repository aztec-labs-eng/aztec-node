mod multi_log;
mod test;

use crate::multi_log::{delete_finalized_multi_logs, MultiLog};
use ::aztec::{
    event::{event_interface::compute_private_serialized_event_commitment, EventSelector},
    messages::{
        discovery::{ComputeNoteHash, ComputeNoteNullifier, CustomMessageHandler, do_sync_state},
        encoding::MAX_MESSAGE_CONTENT_LEN,
        logs::event::MAX_EVENT_SERIALIZED_LEN,
        msg_type::custom_msg_type_id,
        processing::{enqueue_event_for_validation, offchain::OffchainInboxSync, ResolvedTx},
    },
    protocol::{address::AztecAddress, traits::FromField},
};
use ::aztec::macros::aztec;

/// Custom message type ID for multi-log messages.
global MULTI_LOG_MSG_TYPE_ID: u64 = custom_msg_type_id(0);

/// Number of parts this contract splits multi-log events into.
global NUM_MULTI_LOG_PARTS: u32 = 2;

/// Reassembles multi-log messages.
///
/// Parts of an event are recorded as facts, in a collection identified by `message_id`. When all parts are present, the
/// full event is reconstructed and enqueued for validation.
// #[contract_library_method]
unconstrained fn handle_multi_log_message(
    contract_address: AztecAddress,
    msg_type_id: u64,
    msg_metadata: u64,
    msg_content: BoundedVec<Field, MAX_MESSAGE_CONTENT_LEN>,
    resolved_tx: ResolvedTx,
    scope: AztecAddress,
) {
    if msg_type_id == MULTI_LOG_MSG_TYPE_ID {
        let part_number = MultiLog::<NUM_MULTI_LOG_PARTS>::unpack_part_number(msg_metadata);

        // First field of every part's content is the message_id (= randomness).
        let message_id = msg_content.get(0);
        let multi_log = MultiLog::<NUM_MULTI_LOG_PARTS>::receive_part(
            contract_address,
            scope,
            message_id,
            part_number,
            msg_content,
            resolved_tx.block_reference(),
        );

        if multi_log.is_complete() {
            // All parts present, reassemble the event in part order.
            // Part 0 content: [randomness, event_type_id, ...event_fields]
            // Part N content: [randomness, ...event_fields]
            let randomness = message_id;
            let mut event_type_id_field: Field = 0;
            let mut serialized_event: BoundedVec<Field, MAX_EVENT_SERIALIZED_LEN> = BoundedVec::new();

            for part_index in 0..NUM_MULTI_LOG_PARTS {
                let content = multi_log.parts[part_index];
                let content_start = if part_index == 0 {
                    // Part 0: content[1] is event_type_id, content[2..] are event fields
                    event_type_id_field = content.get(1);
                    2
                } else {
                    // Other parts: content[1..] are event fields
                    1
                };

                for content_index in content_start..content.len() {
                    serialized_event.push(content.get(content_index));
                }
            }

            let event_type_id = EventSelector::from_field(event_type_id_field);
            let event_commitment =
                compute_private_serialized_event_commitment(serialized_event, randomness, event_type_id_field);

            enqueue_event_for_validation(
                contract_address,
                event_type_id,
                randomness,
                serialized_event,
                event_commitment,
                resolved_tx.tx_hash,
            );
        }
    } else {
        panic(f"Unknown message type id: {msg_type_id}");
    }
}

/// Processes all messages, and then deletes the multi-log events that are finalized.
unconstrained fn sync_multi_logs(
    contract_address: AztecAddress,
    compute_note_hash: ComputeNoteHash,
    compute_note_nullifier: ComputeNoteNullifier,
    process_custom_message: Option<CustomMessageHandler>,
    offchain_inbox_sync: Option<OffchainInboxSync>,
    scope: AztecAddress,
) {
    do_sync_state(
        contract_address,
        compute_note_hash,
        compute_note_nullifier,
        process_custom_message,
        offchain_inbox_sync,
        scope,
    );
    delete_finalized_multi_logs(contract_address, scope);
}

/// Tests the custom message handler feature by implementing a multi-log event pattern: a single event is split across
/// multiple private messages (each carrying a part), and the custom message handler reassembles the parts into the full
/// event before enqueueing it for validation. This exercises custom message type IDs, the `AztecConfig` builder, and
/// fact-based accumulation of out-of-order message parts.
#[aztec(
    ::aztec::macros::AztecConfig::new().custom_message_handler(crate::handle_multi_log_message).custom_sync_state(
        crate::sync_multi_logs,
    ),
)]
contract CustomMessage {
    use crate::multi_log::MultiLog;
    use crate::{MULTI_LOG_MSG_TYPE_ID, NUM_MULTI_LOG_PARTS};
    use aztec::{
        event::event_interface::{compute_private_event_commitment, EventInterface},
        macros::{events::event, functions::external},
        messages::{delivery::{do_private_message_delivery, MessageDelivery}, encoding::encode_message},
        oracle::random::random,
        protocol::{address::AztecAddress, traits::ToField},
    };

    /// An event with 4 fields, too large to demonstrate fitting in one message content.
    ///
    /// In practice we'd probably use this for events exceeding MAX_EVENT_SERIALIZED_LEN.
    #[event]
    struct MultiLogEvent {
        value0: Field,
        value1: Field,
        value2: Field,
        value3: Field,
    }

    /// Emits a multi-log event split across 2 private messages.
    ///
    /// This demonstrates the multi-log event pattern: the event data is split into parts, each sent as a separate
    /// message with a custom message type. The receiver's custom message handler reassembles them.
    ///
    /// Each part includes `randomness` as its first content field, which serves as a `message_id` for correlating
    /// parts belonging to the same multi-log event (allowing multiple multi-log events per transaction).
    ///
    /// # Privacy considerations
    ///
    /// Each part is sent as a separate onchain message (using private logs as transport). While the content is
    /// encrypted, the number of logs per transaction is publicly observable. This means an observer can distinguish
    /// transactions using the multi-log pattern (N logs) from those emitting standard single-log messages, and can
    /// infer the number of parts from the log count.
    ///
    /// Split layout:
    ///   Part 0 (metadata=pack(0,2)): content = [randomness, event_type_id, value0, value1]
    ///   Part 1 (metadata=pack(1,2)): content = [randomness, value2, value3]
    #[external("private")]
    fn emit_multi_log_event(value0: Field, value1: Field, value2: Field, value3: Field, recipient: AztecAddress) {
        let event = MultiLogEvent { value0, value1, value2, value3 };

        // Safety: randomness produced by the sender, same trust model as standard events.
        let randomness = unsafe { random() };

        // Emit commitment as nullifier computed from FULL event (same as standard events)
        let commitment = compute_private_event_commitment(event, randomness);
        self.context.push_nullifier_unsafe(commitment);

        let event_type_id = MultiLogEvent::get_event_type_id().to_field();

        // Part 0: randomness (message_id), event_type_id, and first 2 event fields
        let msg0 = encode_message(
            MULTI_LOG_MSG_TYPE_ID,
            MultiLog::<NUM_MULTI_LOG_PARTS>::pack_part_metadata(0),
            [randomness, event_type_id, value0, value1],
        );
        do_private_message_delivery(
            self.context,
            || msg0,
            Option::none(),
            recipient,
            MessageDelivery::onchain_unconstrained(),
        );

        // Part 1: randomness (message_id) and remaining event fields
        let msg1 = encode_message(
            MULTI_LOG_MSG_TYPE_ID,
            MultiLog::<NUM_MULTI_LOG_PARTS>::pack_part_metadata(1),
            [randomness, value2, value3],
        );
        do_private_message_delivery(
            self.context,
            || msg1,
            Option::none(),
            recipient,
            MessageDelivery::onchain_unconstrained(),
        );
    }
}
