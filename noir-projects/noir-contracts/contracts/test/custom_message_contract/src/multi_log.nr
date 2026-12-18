use aztec::{
    facts::{
        custom_type_id, delete_fact_collection, deserialize_payload, Fact, FactCollection, FactScope,
        get_fact_collection, get_fact_collections_by_type, record_retractable_fact, serialize_payload,
    },
    messages::encoding::MAX_MESSAGE_CONTENT_LEN,
    oracle::block_reference::BlockReference,
    protocol::{address::AztecAddress, traits::{Deserialize, Serialize}},
};

/// Type of the collections with the parts of the multi-log events being received.
///
/// Each event has its own collection, identified by its message_id.
///
/// ## Facts
///
/// - `MULTI_LOG_PART_RECEIVED`: a part was received.
///
/// ## States
///
/// - **Incomplete**: the collection has a `MULTI_LOG_PART_RECEIVED` fact for each part received, and some parts are
///   missing. Each part received records another fact.
/// - **Complete**: the collection has a `MULTI_LOG_PART_RECEIVED` fact for every part, and the event was enqueued for
///   validation.
///
/// ## Termination
///
/// All parts are emitted by the same transaction. Once its block is finalized there are no more parts to receive, and
/// the collection is deleted regardless of its state.
///
/// ## Scope
///
/// Collections are in the scope of the account that received the parts.
pub(crate) global MULTI_LOG_TYPE_ID: Field = custom_type_id("MULTI_LOG");

/// A part was received. Its payload is a [`MultiLogPart`], and its origin block is that of the transaction that
/// emitted the part.
global MULTI_LOG_PART_RECEIVED: Field = custom_type_id("MULTI_LOG_PART_RECEIVED");

#[derive(Deserialize, Serialize)]
struct MultiLogPart {
    part_number: u32,
    content: BoundedVec<Field, MAX_MESSAGE_CONTENT_LEN>,
}

/// The received parts of a multi-log event. Each part is placed at its index in the `parts` array. A part with
/// `len() == 0` has not yet arrived. `N` is the maximum number of parts.
pub struct MultiLog<let N: u32> {
    pub parts: [BoundedVec<Field, MAX_MESSAGE_CONTENT_LEN>; N],
}

impl<let N: u32> MultiLog<N> {
    /// Records a received part, and returns all the parts received so far.
    pub(crate) unconstrained fn receive_part(
        contract_address: AztecAddress,
        scope: AztecAddress,
        message_id: Field,
        part_number: u32,
        content: BoundedVec<Field, MAX_MESSAGE_CONTENT_LEN>,
        origin_block: BlockReference,
    ) -> Self {
        record_retractable_fact(
            contract_address,
            FactScope::account(scope),
            MULTI_LOG_TYPE_ID,
            message_id,
            MULTI_LOG_PART_RECEIVED,
            serialize_payload(MultiLogPart { part_number, content }),
            origin_block,
        );

        let received = get_fact_collection(
            contract_address,
            FactScope::account(scope),
            MULTI_LOG_TYPE_ID,
            message_id,
        )
            .unwrap()
            .facts;

        let mut parts = [BoundedVec::new(); N];
        for i in 0..received.len() {
            let part: MultiLogPart = deserialize_payload(received.get(i).payload);
            parts[part.part_number] = part.content;
        }
        Self { parts }
    }

    /// Returns true if the given part has already been received.
    pub unconstrained fn has_received_part(self, part_number: u32) -> bool {
        self.parts[part_number].len() != 0
    }

    /// Returns true if all parts have been received.
    pub unconstrained fn is_complete(self) -> bool {
        let mut complete = true;
        for i in 0..N {
            if !self.has_received_part(i) {
                complete = false;
            }
        }
        complete
    }

    /// Packs part_number and N (total_parts) into a u64 for use as msg_metadata.
    pub fn pack_part_metadata(part_number: u32) -> u64 {
        (part_number as u64) * 0x100000000 + (N as u64)
    }

    /// Unpacks part_number from msg_metadata.
    pub unconstrained fn unpack_part_number(packed: u64) -> u32 {
        (packed / 0x100000000) as u32
    }

    /// Unpacks total_parts from msg_metadata.
    pub unconstrained fn unpack_total_parts(packed: u64) -> u32 {
        (packed % 0x100000000) as u32
    }
}

/// Deletes the collections of the multi-log events whose block is finalized.
pub(crate) unconstrained fn delete_finalized_multi_logs(contract_address: AztecAddress, scope: AztecAddress) {
    get_fact_collections_by_type(
        contract_address,
        FactScope::account(scope),
        MULTI_LOG_TYPE_ID,
    )
        .for_each(|_i, multi_log: FactCollection| {
            if multi_log.facts.all(|part: Fact| part.origin_block.unwrap().block_state.is_finalized()) {
                delete_fact_collection(
                    multi_log.contract_address,
                    multi_log.scope,
                    multi_log.fact_collection_type_id,
                    multi_log.fact_collection_id,
                );
            }
        });
}
