use crate::ephemeral::EphemeralArray;
use crate::messages::delivery::messaging_secret_derivation::MessagingSecretKind;
use crate::messages::discovery::sync_secrets_options::{MAX_MESSAGING_SECRET_KINDS, SyncSecretsOptions};
use crate::messages::processing::{
    event_validation_request::EventValidationRequest, log_retrieval_request::LogRetrievalRequest,
    log_retrieval_response::LogRetrievalResponse, NoteValidationRequest, pending_tagged_log::PendingTaggedLog,
    provided_secret::ProvidedSecret,
};
use crate::oracle::block_reference::BlockReference;
use crate::protocol::address::AztecAddress;
use crate::protocol::blob_data::TxEffect;
use crate::protocol::traits::{Deserialize, Serialize};

/// Finds new private logs that may have been sent to `scope` in the current contract.
///
/// The search uses the secrets `sync_secrets` selects. Each log comes with the messaging secret that found it.
pub(crate) unconstrained fn get_pending_tagged_logs(
    scope: AztecAddress,
    sync_secrets: SyncSecretsOptions,
) -> EphemeralArray<PendingTaggedLog> {
    get_pending_tagged_logs_oracle(
        scope,
        sync_secrets.secret_kinds(),
        sync_secrets.legacy_secret_kinds(),
        sync_secrets.provided_secrets,
    )
}

#[oracle(aztec_utl_getPendingTaggedLogsV5)]
unconstrained fn get_pending_tagged_logs_oracle(
    scope: AztecAddress,
    secret_kinds: BoundedVec<MessagingSecretKind, MAX_MESSAGING_SECRET_KINDS>,
    legacy_secret_kinds: BoundedVec<MessagingSecretKind, MAX_MESSAGING_SECRET_KINDS>,
    provided_secrets: EphemeralArray<ProvidedSecret>,
) -> EphemeralArray<PendingTaggedLog> {}

/// Validates note/event requests stored in ephemeral arrays.
pub(crate) unconstrained fn validate_and_store_enqueued_notes_and_events(
    note_validation_requests: EphemeralArray<NoteValidationRequest>,
    event_validation_requests: EphemeralArray<EventValidationRequest>,
    scope: AztecAddress,
) {
    validate_and_store_enqueued_notes_and_events_oracle(note_validation_requests, event_validation_requests, scope);
}

#[oracle(aztec_utl_validateAndStoreEnqueuedNotesAndEvents)]
unconstrained fn validate_and_store_enqueued_notes_and_events_oracle(
    note_validation_requests: EphemeralArray<NoteValidationRequest>,
    event_validation_requests: EphemeralArray<EventValidationRequest>,
    scope: AztecAddress,
) {}

/// Fetches all logs matching each request's tag and returns a nested ephemeral array.
///
/// Each element in the outer array is an inner `EphemeralArray<LogRetrievalResponse>` containing all matching logs for
/// the request at the same index (which may be empty if no logs were found).
///
/// A request's public logs come before its private ones, and the logs of each source come in the order they were
/// emitted: by block, then by their transaction's position in the block, then by their position in the transaction.
///
/// For example, say block 1 has two transactions that emit logs under a request's tag: the first emits the private
/// log `a` and the public log `p`, and the second the private logs `b` and `c`, in that order. If block 2 then has a
/// transaction that emits the private log `d` and the public log `q` under it, the request's logs are
/// `[p, q, a, b, c, d]`.
pub unconstrained fn get_logs_by_tag(
    requests: EphemeralArray<LogRetrievalRequest>,
) -> EphemeralArray<EphemeralArray<LogRetrievalResponse>> {
    get_logs_by_tag_oracle(requests)
}

#[oracle(aztec_utl_getLogsByTagV2)]
unconstrained fn get_logs_by_tag_oracle(
    requests: EphemeralArray<LogRetrievalRequest>,
) -> EphemeralArray<EphemeralArray<LogRetrievalResponse>> {}

/// Fetches all effects of a settled transaction by its hash.
pub unconstrained fn get_tx_effect(tx_hash: Field) -> Option<TxEffect> {
    get_tx_effect_oracle(tx_hash)
}

#[oracle(aztec_utl_getTxEffect)]
unconstrained fn get_tx_effect_oracle(tx_hash: Field) -> Option<TxEffect> {}

/// Fetches all effects of settled transactions by hash, preserving request order.
pub unconstrained fn get_tx_effects(tx_hashes: EphemeralArray<Field>) -> EphemeralArray<Option<TxEffect>> {
    get_tx_effects_oracle(tx_hashes)
}

#[oracle(aztec_utl_getTxEffects)]
unconstrained fn get_tx_effects_oracle(tx_hashes: EphemeralArray<Field>) -> EphemeralArray<Option<TxEffect>> {}

/// A settled transaction's effects together with the block it was included in.
#[derive(Deserialize, Eq, Serialize)]
pub struct TxEffectWithBlock {
    pub effect: TxEffect,
    pub block: BlockReference,
}

/// Like [`get_tx_effects`], but pairs each effect with its block.
pub unconstrained fn get_tx_effects_with_block(
    tx_hashes: EphemeralArray<Field>,
) -> EphemeralArray<Option<TxEffectWithBlock>> {
    get_tx_effects_with_block_oracle(tx_hashes)
}

#[oracle(aztec_utl_getTxEffectsWithBlock)]
unconstrained fn get_tx_effects_with_block_oracle(
    tx_hashes: EphemeralArray<Field>,
) -> EphemeralArray<Option<TxEffectWithBlock>> {}
