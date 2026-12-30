pub(crate) mod cursor;
pub(crate) mod discovered_handshakes;
pub(crate) mod rewindable_register;

use crate::{
    interactive_handshake_message::process_interactive_handshake_message,
    non_interactive_handshake_message::{
        compute_non_interactive_handshake_log_tag, process_non_interactive_handshake_messages,
    },
    post_quantum_non_interactive_handshake_message::{
        compute_post_quantum_non_interactive_handshake_log_tag,
        POST_QUANTUM_NON_INTERACTIVE_HANDSHAKE_MESSAGE_LOG_COUNT,
        process_post_quantum_non_interactive_handshake_messages,
    },
    sync::cursor::SyncCursor,
};
use aztec::{
    context::UtilityContext,
    ephemeral::EphemeralArray,
    messages::{
        discovery::{
            ComputeNoteHash, ComputeNoteNullifier, CustomMessageHandler, do_sync_state_with_secrets,
            sync_secrets_options::SyncSecretsOptions,
        },
        processing::{
            log_retrieval_request::{LogRetrievalRequest, LogSource},
            log_retrieval_response::LogRetrievalResponse,
            offchain::OffchainInboxSync,
        },
    },
    oracle::message_processing,
    protocol::address::AztecAddress,
};

/// Discovers handshakes addressed to `recipient`.
pub(crate) unconstrained fn handshake_registry_sync(
    contract_address: AztecAddress,
    compute_note_hash: ComputeNoteHash,
    compute_note_nullifier: ComputeNoteNullifier,
    _process_custom_message: Option<CustomMessageHandler>,
    _offchain_inbox_sync: Option<OffchainInboxSync>,
    recipient: AztecAddress,
) {
    // Handshakes are delivered to their recipients via two different mechanisms:
    //  - non-interactive ones, post-quantum or not, are placed by the sender in logs with public tags (i.e. with no
    //    secrets other than the recipient's address).
    //  - interactive ones are encrypted and tagged by the recipient, who hands the raw payload to the sender, and are
    //    processed as standard custom messages.
    //
    // We must therefore manually scan these recipient-keyed tags of non-interactive handshakes. We do it over the
    // blocks mined since the previous sync, decoding each matching message to recover the material the handshake
    // secret derives from, deriving the handshake secret, and recording it as a retractable fact.
    let cursor = SyncCursor::at(contract_address, recipient);
    let from_block = cursor.next_block_to_scan();
    let anchor_block_header = UtilityContext::new().block_header();
    let anchor_block = anchor_block_header.block_number();

    // `to_block` is exclusive, so we add 1 to include the anchor block in the scan
    let next_block = anchor_block + 1;

    // A previous sync at this anchor block or a later one already found every message up to it, so there is nothing
    // left to do.
    //
    // This is only correct because the registry controls everything it searches for: the public tags of non-interactive
    // handshakes and the recipient-tsk secret, all of which derive from the recipient alone. It receives no messages in
    // any other way, so new sources of messages in PXE, such as a newly registered sender or secret, never reveal a
    // message in a block that was already synced.
    //
    // Other contracts cannot do this: a new source can reveal messages to them in any past block, and they can receive
    // messages offchain at any time. They must instead do a full sync whenever PXE requests one, as it is PXE that
    // keeps track of these changes and decides when a contract needs to sync again.
    let should_sync = from_block.map_or(true, |b| b < next_block);
    if should_sync {
        // Find all handshakes for the given recipient, requesting the logs of every tag at once.
        let non_interactive_tag = compute_non_interactive_handshake_log_tag(recipient);
        let mut post_quantum_tags = [0; POST_QUANTUM_NON_INTERACTIVE_HANDSHAKE_MESSAGE_LOG_COUNT];
        for i in 0..post_quantum_tags.len() {
            post_quantum_tags[i] = compute_post_quantum_non_interactive_handshake_log_tag(recipient, i);
        }
        let logs_by_tag = get_handshake_logs_in_range(
            contract_address,
            [non_interactive_tag].concat(post_quantum_tags),
            from_block,
            Option::some(next_block),
        );
        // The logs of each tag come in the order of the tags.
        let non_interactive_logs = logs_by_tag.get(0);
        let post_quantum_tags_offset = 1;

        // Record all valid handshakes
        process_non_interactive_handshake_messages(recipient, contract_address, non_interactive_logs);

        let post_quantum_logs = [0; POST_QUANTUM_NON_INTERACTIVE_HANDSHAKE_MESSAGE_LOG_COUNT].mapi(|i, _| {
            logs_by_tag.get(post_quantum_tags_offset + i)
        });
        process_post_quantum_non_interactive_handshake_messages(recipient, contract_address, post_quantum_logs);

        // The registry delivers no messages offchain, and those it delivers onchain all derive from their recipient's
        // recipient-tsk secret.
        do_sync_state_with_secrets(
            contract_address,
            compute_note_hash,
            compute_note_nullifier,
            Option::some(process_interactive_handshake_message),
            Option::none(),
            recipient,
            SyncSecretsOptions::new().with_recipient_tsk(),
        );

        cursor.advance(anchor_block_header);
    }
}

/// Fetches all private logs emitted under each of `tags` in the block range `[from_block, to_block)`.
///
/// Thin wrapper around [`message_processing::get_logs_by_tag`] that batches a request per tag. Returns the logs of
/// each tag, in the order of `tags`.
unconstrained fn get_handshake_logs_in_range<let N: u32>(
    contract_address: AztecAddress,
    tags: [Field; N],
    from_block: Option<u32>,
    to_block: Option<u32>,
) -> EphemeralArray<EphemeralArray<LogRetrievalResponse>> {
    let requests = EphemeralArray::empty();
    for tag in tags {
        requests.push(
            LogRetrievalRequest {
                contract_address,
                unsiloed_tag: tag,
                source: LogSource.PRIVATE,
                from_block: from_block.map(|b| b as Field),
                to_block: to_block.map(|b| b as Field),
            },
        );
    }

    message_processing::get_logs_by_tag(requests)
}
