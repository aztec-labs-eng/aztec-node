/** Every way in which relay data can be rejected. The values are stable: the shared fixtures refer to them. */
export const RELAY_ERROR_REASONS = [
  // Integers and fields
  'value_out_of_range',
  'non_canonical_field',
  // Payment core
  'wrong_field_count',
  'payload_hash_out_of_range',
  'unused_bits_set',
  'missing_deadline',
  'deadline_out_of_range',
  'latency_terms_mismatch',
  'invalid_proof_only_terms',
  // Debit call
  'truncated_debit_call',
  'debit_selector_mismatch',
  'reservation_mismatch',
  // Payload stream
  'missing_payload',
  'unexpected_payload',
  'invalid_bucket',
  'bucket_not_minimal',
  'payload_too_large',
  'truncated_payload',
  'invalid_chunk',
  'nonzero_padding',
  'zero_payload_type',
  'too_many_messages',
  'missing_message_reference',
  'invalid_message_reference',
  'payload_hash_mismatch',
  // Dispatch rules
  'invalid_target',
  'invalid_calldata',
  'unsupported_payload_type',
  'unsupported_flags',
  'message_flag_mismatch',
  'invalid_handler_flags',
  'invalid_handler_data',
  'max_args_len_out_of_range',
  'args_too_long',
  // Message lookup
  'source_transaction_not_found',
  'message_not_found',
  'message_index_out_of_range',
  'message_hash_mismatch',
  'ambiguous_message',
  // Outbox witnesses
  'truncated_witness',
  'trailing_witness_bytes',
  'invalid_checkpoint_count',
  'invalid_path_length',
  'invalid_leaf_index',
  // Executor call
  'proof_only_not_executable',
  'witness_count_mismatch',
  'missing_resolved_args',
  'unexpected_resolved_args',
  'missing_request_witness',
  'unexpected_request_witness',
  'settle_requires_proven',
  'invalid_placeholder',
  // Lookups of arguments
  'invalid_lookup_response',
  'invalid_return_data',
  'lookup_mismatch',
  // Withdrawals
  'invalid_recipient',
  // Retries
  'retry_without_messages',
  'duplicate_request',
  // Records
  'invalid_record',
  // Deployments
  'invalid_manifest',
  'unknown_deployment',
  'rollup_version_mismatch',
  'ambiguous_deployment',
  'wrong_deployment',
  'invalid_default_deployment',
  // Gas
  'total_gas_limit_too_low',
  'outer_gas_limit_too_high',
  'zero_fee_asset_price',
  'unknown_executor',
  // Offers
  'over_budget',
  'fee_takes_whole_tip',
] as const;

/** Machine-readable reason for rejecting relay data. */
export type RelayErrorReason = (typeof RELAY_ERROR_REASONS)[number];

/** Thrown by every function in this package that rejects its input. Callers branch on `reason`, not on the message. */
export class RelayCodecError extends Error {
  constructor(
    public readonly reason: RelayErrorReason,
    message: string,
  ) {
    super(message);
    this.name = 'RelayCodecError';
  }
}
