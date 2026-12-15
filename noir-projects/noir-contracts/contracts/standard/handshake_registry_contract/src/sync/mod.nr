pub(crate) mod cursor;
pub(crate) mod discovered_handshakes;
pub(crate) mod rewindable_register;

use crate::{
    interactive_handshake_message::process_interactive_handshake_message,
    sync::{cursor::SyncCursor, discovered_handshakes::{DiscoveredHandshake, record_discovered_handshake}},
};
use aztec::{
    context::UtilityContext,
    ephemeral::EphemeralArray,
    messages::{
        discovery::{
            ComputeNoteHash, ComputeNoteNullifier, CustomMessageHandler, do_sync_state_with_secrets,
            sync_secrets_options::SyncSecretsOptions,
        },
        encryption::aes128,
        processing::{
            log_retrieval_request::{LogRetrievalRequest, LogSource},
            log_retrieval_response::LogRetrievalResponse,
            offchain::OffchainInboxSync,
        },
    },
    oracle::{block_reference::BlockReference, message_processing, shared_secret::get_shared_secret},
    protocol::{
        address::AztecAddress,
        constants::DOM_SEP__NON_INTERACTIVE_HANDSHAKE_LOG_TAG,
        hash::{compute_log_tag, sha256_to_field},
        traits::ToField,
    },
    utils::point::point_from_x_coord_and_sign,
};

/// Ephemeral-array slot used by [`get_handshake_logs_in_range`] to batch a single log-retrieval request to the oracle.
global LOG_RETRIEVAL_REQUEST_ARRAY_SLOT: Field =
    sha256_to_field("HANDSHAKE_REGISTRY::LOG_RETRIEVAL_REQUEST_ARRAY".as_bytes());

/// Discovers handshakes addressed to the syncing account.
///
/// On every sync, scans the recipient-keyed tag of non-interactive handshake logs over the blocks mined since the
/// previous sync, decrypts each matching log to recover the handshake's ephemeral public key, derives the handshake
/// secret from it, and records it as a retractable fact whose origin is the block the log landed in, so a reorg pruning
/// that block makes the handshake invisible again. It then performs normal message discovery (limited to the delivery
/// mechanisms used by it): it finds the notes of the handshakes `recipient` initiated, which they sent themselves, and
/// passes the messages of the interactive handshakes `recipient` signed to [`process_interactive_handshake_message`].
///
/// `recipient` is the account PXE is syncing for: the recipient of the handshakes and messages discovered, and the
/// scope facts are persisted under, so handshakes for one account never leak into another's list.
pub(crate) unconstrained fn handshake_registry_sync(
    contract_address: AztecAddress,
    compute_note_hash: ComputeNoteHash,
    compute_note_nullifier: ComputeNoteNullifier,
    _process_custom_message: Option<CustomMessageHandler>,
    _offchain_inbox_sync: Option<OffchainInboxSync>,
    recipient: AztecAddress,
) {
    let cursor = SyncCursor::at(contract_address, recipient);
    let from_block = cursor.next_block_to_scan();
    let anchor_block_header = UtilityContext::new().block_header();
    let anchor_block = anchor_block_header.block_number();

    // `to_block` is exclusive, so we add 1 to include the anchor block in the scan
    let next_block = anchor_block + 1;
    let should_scan = from_block.map(|b| b != next_block).unwrap_or(true);
    if should_scan {
        // Find all handshakes for the given recipient
        let tag = compute_log_tag(
            recipient.to_field(),
            DOM_SEP__NON_INTERACTIVE_HANDSHAKE_LOG_TAG,
        );
        let logs = get_handshake_logs_in_range(contract_address, tag, from_block, Option::some(next_block));

        // Record all valid handshakes
        logs.for_each(|_i, log| {
            let ciphertext = aztec::utils::array::subbvec(log.log_payload, 0);

            let _ = aes128::decrypt_with_ecdh_secret(ciphertext, recipient, contract_address)
                .and_then(|pt| point_from_x_coord_and_sign(pt.get(0), true))
                // The handshake secret is the handshake's ECDH secret siloed to the registry, which is what PXE derives
                // for the registry's own requests.
                .and_then(|eph_pk| get_shared_secret(recipient, eph_pk, contract_address))
                .map(|handshake_secret| record_discovered_handshake(
                    contract_address,
                    recipient,
                    DiscoveredHandshake { handshake_secret },
                    BlockReference { block_number: log.block_number, block_hash: log.block_hash },
                ));
        });

        cursor.advance(anchor_block_header);
    }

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
}

/// Fetches all private logs emitted under `tag` in the block range `[from_block, to_block)`.
///
/// Thin wrapper around [`message_processing::get_logs_by_tag`] that batches a single request and unwraps the single
/// matching response array.
unconstrained fn get_handshake_logs_in_range(
    contract_address: AztecAddress,
    tag: Field,
    from_block: Option<u32>,
    to_block: Option<u32>,
) -> EphemeralArray<LogRetrievalResponse> {
    let requests = EphemeralArray::empty_at(LOG_RETRIEVAL_REQUEST_ARRAY_SLOT);
    requests.push(
        LogRetrievalRequest {
            contract_address,
            unsiloed_tag: tag,
            source: LogSource.PRIVATE,
            from_block: from_block.map(|b| b as Field),
            to_block: to_block.map(|b| b as Field),
        },
    );

    message_processing::get_logs_by_tag(requests).get(0)
}
