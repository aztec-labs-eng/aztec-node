use aztec::{
    context::UtilityContext,
    ephemeral::EphemeralArray,
    facts::{
        custom_type_id, deserialize_payload, Fact, FactScope, get_fact_collection, record_retractable_fact,
        serialize_payload,
    },
    messages::delivery::handshake::HandshakeDetails,
    oracle::block_reference::BlockReference,
    protocol::{address::AztecAddress, traits::{Deserialize, Serialize}},
};

/// A handshake discovered during sync.
#[derive(Deserialize, Eq, Serialize)]
pub(crate) struct DiscoveredHandshake {
    pub(crate) handshake_secret: Field,
    pub(crate) details: HandshakeDetails,
}

/// Type of the collection with the handshakes discovered for a recipient.
///
/// Each recipient has a single collection of this type. [`record_discovered_handshake`] adds to it, and
/// [`get_all_discovered_handshakes`] reads it.
///
/// ## Facts
///
/// - `HANDSHAKE_DISCOVERED`: a handshake was discovered.
///
/// ## States
///
/// - **Discovered**: the collection has a `HANDSHAKE_DISCOVERED` fact for each handshake discovered. Each discovery
///   records another fact.
///
/// ## Termination
///
/// The collection is never deleted, since messages can be sent over a handshake at any time after it is established.
///
/// ## Scope
///
/// The collection is in the scope of the recipient, which is the only one that uses its handshakes.
global DISCOVERED_HANDSHAKES_TYPE_ID: Field = custom_type_id("DISCOVERED_HANDSHAKES");

/// Collection id of the single collection of type `DISCOVERED_HANDSHAKES_TYPE_ID`.
global DISCOVERED_HANDSHAKES_COLLECTION_ID: Field = 0;

/// A handshake was discovered. Its payload is the [`DiscoveredHandshake`], and its origin block is that of the
/// transaction that stored the handshake.
global HANDSHAKE_DISCOVERED: Field = custom_type_id("HANDSHAKE_DISCOVERED");

/// Records a discovered handshake for `recipient`.
///
/// The handshake originates at the block of the transaction that stored it, so a reorg pruning that block makes
/// the handshake invisible again. Fact identity covers the payload and origin block, so re-recording the same handshake
/// at the same origin is a no-op.
pub(crate) unconstrained fn record_discovered_handshake(
    contract_address: AztecAddress,
    recipient: AztecAddress,
    handshake: DiscoveredHandshake,
    origin_block: BlockReference,
) {
    record_retractable_fact(
        contract_address,
        FactScope::account(recipient),
        DISCOVERED_HANDSHAKES_TYPE_ID,
        DISCOVERED_HANDSHAKES_COLLECTION_ID,
        HANDSHAKE_DISCOVERED,
        serialize_payload(handshake),
        origin_block,
    );
}

/// Returns the discovered handshakes for `recipient`, in no specified order.
///
/// Handshakes established after the anchor block are skipped, since no message up to that block uses them.
pub(crate) unconstrained fn get_all_discovered_handshakes(
    contract_address: AztecAddress,
    recipient: AztecAddress,
) -> EphemeralArray<DiscoveredHandshake> {
    let anchor_block_number = UtilityContext::new().block_number();
    get_fact_collection(
        contract_address,
        FactScope::account(recipient),
        DISCOVERED_HANDSHAKES_TYPE_ID,
        DISCOVERED_HANDSHAKES_COLLECTION_ID,
    )
        .map_or(EphemeralArray::empty(), |collection| {
            collection
                .facts
                .filter(|fact: Fact| fact.origin_block.unwrap().block_number <= anchor_block_number)
                .map(|fact| deserialize_payload(fact.payload))
        })
}

/// Returns the origin block number of each of `recipient`'s discovered handshakes. Only used by tests, to assert
/// that handshake facts originate at the block of the transaction that stored them rather than the sync anchor.
pub(crate) unconstrained fn origin_block_numbers(
    contract_address: AztecAddress,
    recipient: AztecAddress,
) -> EphemeralArray<u32> {
    get_fact_collection(
        contract_address,
        FactScope::account(recipient),
        DISCOVERED_HANDSHAKES_TYPE_ID,
        DISCOVERED_HANDSHAKES_COLLECTION_ID,
    )
        .map_or(EphemeralArray::empty(), |collection| {
            collection.facts.map(|fact| fact.origin_block.unwrap().block_number)
        })
}
