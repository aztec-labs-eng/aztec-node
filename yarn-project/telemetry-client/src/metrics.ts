/**
 * @file Metric names used in Aztec.
 * Metric names must be unique and not clash with {@link attributes.ts | Attribute names}.
 * Prefix metric names with `aztec` and use dots `.` to separate namespaces.
 *
 * @see {@link https://opentelemetry.io/docs/specs/semconv/general/metrics/ | OpenTelemetry Metrics} for naming conventions.
 */
import { ValueType } from '@opentelemetry/api';

/**
 * Defines the complete metadata for a metric.
 * Co-locates name, description, unit, and value type in a single definition.
 */
export interface MetricDefinition {
  /** The metric name (e.g., 'aztec.sequencer.block.build_duration') */
  readonly name: string;

  /** Human-readable description of what this metric measures */
  readonly description: string;

  /**
   * The unit of measurement.
   * Common units: 'ms', 's', 'By', 'gas', 'mana', 'mana/s', 'gwei', 'eth', 'peers', 'requests', 'tx', 'blobs', 'blocks'
   * @see https://opentelemetry.io/docs/specs/semconv/general/metrics/ for conventions
   */
  readonly unit?: string;

  /**
   * The type of value reported.
   * INT for counts/integers, DOUBLE for fractional values.
   * @default ValueType.DOUBLE (OpenTelemetry default)
   */
  readonly valueType?: ValueType;
}

export const JSON_RPC_SERVER_REQUEST_COUNT: MetricDefinition = {
  name: 'aztec.json_rpc.server.request_count',
  description: 'Number of completed JSON-RPC server requests',
  valueType: ValueType.INT,
};
export const JSON_RPC_SERVER_REQUEST_DURATION: MetricDefinition = {
  name: 'aztec.json_rpc.server.request_duration',
  description: 'JSON-RPC server request handler duration',
  unit: 'ms',
  valueType: ValueType.DOUBLE,
};
export const JSON_RPC_SERVER_REQUEST_VALIDATION_DURATION: MetricDefinition = {
  name: 'aztec.json_rpc.server.request_validation_duration',
  description: 'JSON-RPC server request parameter validation duration',
  unit: 'ms',
  valueType: ValueType.DOUBLE,
};
export const JSON_RPC_SERVER_REJECTED_REQUEST_COUNT: MetricDefinition = {
  name: 'aztec.json_rpc.server.rejected_request_count',
  description: 'Number of JSON-RPC requests rejected before handler dispatch',
  valueType: ValueType.INT,
};
export const JSON_RPC_SERVER_BATCH_COUNT: MetricDefinition = {
  name: 'aztec.json_rpc.server.batch_count',
  description: 'Number of JSON-RPC batches received',
  valueType: ValueType.INT,
};
export const JSON_RPC_SERVER_BATCH_DURATION: MetricDefinition = {
  name: 'aztec.json_rpc.server.batch_duration',
  description: 'JSON-RPC batch processing duration',
  unit: 'ms',
  valueType: ValueType.DOUBLE,
};
export const JSON_RPC_SERVER_BATCH_SIZE: MetricDefinition = {
  name: 'aztec.json_rpc.server.batch_size',
  description: 'Number of requests in a JSON-RPC batch',
  unit: 'requests',
  valueType: ValueType.INT,
};

export const BLOB_CLIENT_UPLOAD_ATTEMPT_COUNT: MetricDefinition = {
  name: 'aztec.blob_client.upload_attempt_count',
  description: 'Number of blob filestore upload attempts, by upload type and attempt outcome',
  valueType: ValueType.INT,
};
export const BLOB_CLIENT_UPLOAD_REQUEST_COUNT: MetricDefinition = {
  name: 'aztec.blob_client.upload_request_count',
  description: 'Number of blob filestore upload requests, by upload type and final outcome after retries',
  valueType: ValueType.INT,
};
export const BLOB_CLIENT_UPLOAD_DURATION: MetricDefinition = {
  name: 'aztec.blob_client.upload_duration',
  description: 'Duration of blob filestore upload requests including retries, by upload type and final outcome',
  unit: 'ms',
  valueType: ValueType.DOUBLE,
};

export const BLOB_SINK_STORE_REQUESTS: MetricDefinition = {
  name: 'aztec.blob_sink.store_request_count',
  description: 'Number of blob store requests',
  valueType: ValueType.INT,
};
export const BLOB_SINK_RETRIEVE_REQUESTS: MetricDefinition = {
  name: 'aztec.blob_sink.retrieve_request_count',
  description: 'Number of blob retrieve requests',
  valueType: ValueType.INT,
};
export const BLOB_SINK_OBJECTS_IN_BLOB_STORE: MetricDefinition = {
  name: 'aztec.blob_sink.objects_in_blob_store',
  description: 'Number of objects in the blob store',
  valueType: ValueType.INT,
};
export const BLOB_SINK_BLOB_SIZE: MetricDefinition = {
  name: 'aztec.blob_sink.blob_size',
  description: 'Size of blobs',
  unit: 'By',
  valueType: ValueType.INT,
};

export const BLOB_SINK_ARCHIVE_BLOB_REQUEST_COUNT: MetricDefinition = {
  name: 'aztec.blob_sink.archive.block_request_count',
  description: 'Number of archive blob requests',
  valueType: ValueType.INT,
};
export const BLOB_SINK_ARCHIVE_BLOCK_REQUEST_COUNT: MetricDefinition = {
  name: 'aztec.blob_sink.archive.blob_request_count',
  description: 'Number of archive block requests',
  valueType: ValueType.INT,
};
export const BLOB_SINK_ARCHIVE_BLOB_COUNT: MetricDefinition = {
  name: 'aztec.blob_sink.archive.blob_count',
  description: 'Number of blobs in archive',
  valueType: ValueType.INT,
};

export const CIRCUIT_SIMULATION_DURATION: MetricDefinition = {
  name: 'aztec.circuit.simulation.duration',
  description: 'Records how long it takes to simulate a circuit',
  unit: 'ms',
  valueType: ValueType.INT,
};
export const CIRCUIT_SIMULATION_INPUT_SIZE: MetricDefinition = {
  name: 'aztec.circuit.simulation.input_size',
  description: 'Size of the input to the circuit simulation',
  unit: 'By',
  valueType: ValueType.INT,
};
export const CIRCUIT_SIMULATION_OUTPUT_SIZE: MetricDefinition = {
  name: 'aztec.circuit.simulation.output_size',
  description: 'Size of the output of the circuit simulation',
  unit: 'By',
  valueType: ValueType.INT,
};

export const CIRCUIT_WITNESS_GEN_DURATION: MetricDefinition = {
  name: 'aztec.circuit.witness_generation.duration',
  description: 'Records how long it takes to generate the partial witness for a circuit',
  unit: 's',
  valueType: ValueType.DOUBLE,
};
export const CIRCUIT_WITNESS_GEN_INPUT_SIZE: MetricDefinition = {
  name: 'aztec.circuit.witness_generation.input_size',
  description: 'Records the size of the input to the witness generation',
  unit: 'By',
  valueType: ValueType.INT,
};
export const CIRCUIT_WITNESS_GEN_OUTPUT_SIZE: MetricDefinition = {
  name: 'aztec.circuit.witness_generation.output_size',
  description: 'Records the size of the output of the witness generation',
  unit: 'By',
  valueType: ValueType.INT,
};

export const CIRCUIT_PROVING_DURATION: MetricDefinition = {
  name: 'aztec.circuit.proving.duration',
  description: 'Records how long it takes to prove a circuit',
  unit: 's',
  valueType: ValueType.DOUBLE,
};
export const CIRCUIT_PROVING_FALLBACK_COUNT: MetricDefinition = {
  name: 'aztec.circuit.proving.fallback_count',
  description: 'Number of proof attempts retried with stable bb after boosted bb failed',
  valueType: ValueType.INT,
};
export const CIRCUIT_PROVING_INPUT_SIZE: MetricDefinition = {
  name: 'aztec.circuit.proving.input_size',
  description: 'Size of the input to the circuit proving',
  unit: 'By',
  valueType: ValueType.INT,
};
export const CIRCUIT_PROVING_PROOF_SIZE: MetricDefinition = {
  name: 'aztec.circuit.proving.proof_size',
  description: 'Records the size of the proof generated for a circuit',
  unit: 'By',
  valueType: ValueType.INT,
};

export const CIRCUIT_PUBLIC_INPUTS_COUNT: MetricDefinition = {
  name: 'aztec.circuit.public_inputs_count',
  description: 'Records the number of public inputs in a circuit',
  valueType: ValueType.INT,
};
export const CIRCUIT_GATE_COUNT: MetricDefinition = {
  name: 'aztec.circuit.gate_count',
  description: 'Records the gate count of a circuit',
  valueType: ValueType.INT,
};
export const CIRCUIT_SIZE: MetricDefinition = {
  name: 'aztec.circuit.size',
  description: 'Records the size of the circuit in gates',
  valueType: ValueType.INT,
};

export const MEMPOOL_TX_COUNT: MetricDefinition = {
  name: 'aztec.mempool.tx_count',
  description: 'The current number of transactions in the mempool',
  valueType: ValueType.INT,
};
export const MEMPOOL_TX_SIZE: MetricDefinition = {
  name: 'aztec.mempool.tx_size',
  description: 'The size of transactions in the mempool',
  unit: 'By',
  valueType: ValueType.INT,
};
export const MEMPOOL_TX_ADDED_COUNT: MetricDefinition = {
  name: 'aztec.mempool.tx_added_count',
  description: 'The number of transactions added to the mempool',
  valueType: ValueType.INT,
};
export const MEMPOOL_TX_MINED_DELAY: MetricDefinition = {
  name: 'aztec.mempool.tx_mined_delay',
  description: 'Delay (ms) from a transaction being received into the pool to being mined',
  unit: 'ms',
  valueType: ValueType.INT,
};

export const MEMPOOL_TX_POOL_V2_EVICTED_COUNT: MetricDefinition = {
  name: 'aztec.mempool.tx_pool_v2.evicted_count',
  description: 'The number of transactions evicted from the tx pool',
  valueType: ValueType.INT,
};
export const MEMPOOL_TX_POOL_V2_IGNORED_COUNT: MetricDefinition = {
  name: 'aztec.mempool.tx_pool_v2.ignored_count',
  description: 'The number of transactions ignored in addPendingTxs',
  valueType: ValueType.INT,
};
export const MEMPOOL_TX_POOL_V2_REJECTED_COUNT: MetricDefinition = {
  name: 'aztec.mempool.tx_pool_v2.rejected_count',
  description: 'The number of transactions rejected in addPendingTxs',
  valueType: ValueType.INT,
};
export const MEMPOOL_TX_POOL_V2_SOFT_DELETED_HITS: MetricDefinition = {
  name: 'aztec.mempool.tx_pool_v2.soft_deleted_hits',
  description: 'The number of transactions found in the soft-deleted pool',
  valueType: ValueType.INT,
};
export const MEMPOOL_TX_POOL_V2_MISSING_ON_PROTECT: MetricDefinition = {
  name: 'aztec.mempool.tx_pool_v2.missing_on_protect',
  description: 'The number of truly missing transactions in protectTxs',
  valueType: ValueType.INT,
};
export const MEMPOOL_TX_POOL_V2_MISSING_PREVIOUSLY_EVICTED: MetricDefinition = {
  name: 'aztec.mempool.tx_pool_v2.missing_previously_evicted',
  description: 'The number of truly missing transactions in protectTxs that were previously evicted',
  valueType: ValueType.INT,
};
export const MEMPOOL_TX_POOL_V2_METADATA_MEMORY: MetricDefinition = {
  name: 'aztec.mempool.tx_pool_v2.metadata_memory',
  description: 'Estimated total memory consumed by in-memory transaction metadata',
  unit: 'By',
  valueType: ValueType.INT,
};

export const MEMPOOL_TX_POOL_V2_QUEUE_WAIT: MetricDefinition = {
  name: 'aztec.mempool.tx_pool_v2.queue_wait',
  description: 'Time an operation waits in the tx pool serial queue before executing, keyed by mempool.operation',
  unit: 'ms',
  valueType: ValueType.INT,
};
export const MEMPOOL_TX_POOL_V2_QUEUE_EXECUTION: MetricDefinition = {
  name: 'aztec.mempool.tx_pool_v2.queue_execution',
  description: 'Time an operation spends executing in the tx pool serial queue, keyed by mempool.operation',
  unit: 'ms',
  valueType: ValueType.INT,
};
export const MEMPOOL_TX_POOL_V2_QUEUE_LENGTH: MetricDefinition = {
  name: 'aztec.mempool.tx_pool_v2.queue_length',
  description: 'Number of operations waiting in the tx pool serial queue',
  valueType: ValueType.INT,
};

export const MEMPOOL_TX_POOL_V2_DUPLICATE_ADD: MetricDefinition = {
  name: 'aztec.mempool.tx_pool_v2.duplicate_add',
  description: 'Transactions received via addPendingTxs that were already in the pool',
  valueType: ValueType.INT,
};

export const MEMPOOL_TX_POOL_V2_ALREADY_PROTECTED_ADD: MetricDefinition = {
  name: 'aztec.mempool.tx_pool_v2.already_protected_add',
  description: 'Transactions received via addPendingTxs that were already pre-protected',
  valueType: ValueType.INT,
};

export const DB_NUM_ITEMS: MetricDefinition = {
  name: 'aztec.db.num_items',
  description: 'LMDB Num Items',
  valueType: ValueType.INT,
};
export const DB_MAP_SIZE: MetricDefinition = {
  name: 'aztec.db.map_size',
  description: 'LMDB Map Size',
  unit: 'By',
  valueType: ValueType.INT,
};
export const DB_PHYSICAL_FILE_SIZE: MetricDefinition = {
  name: 'aztec.db.physical_file_size',
  description: 'LMDB Physical File Size',
  unit: 'By',
  valueType: ValueType.INT,
};
export const DB_USED_SIZE: MetricDefinition = {
  name: 'aztec.db.used_size',
  description: 'LMDB Used Size',
  unit: 'By',
  valueType: ValueType.INT,
};

export const MEMPOOL_ATTESTATIONS_COUNT: MetricDefinition = {
  name: 'aztec.mempool.attestations_count',
  description: 'The current number of attestations in the mempool',
  valueType: ValueType.INT,
};
export const MEMPOOL_ATTESTATIONS_SIZE: MetricDefinition = {
  name: 'aztec.mempool.attestations_size',
  description: 'The size of attestations in the mempool',
  unit: 'By',
  valueType: ValueType.INT,
};
export const MEMPOOL_ATTESTATIONS_ADDED_COUNT: MetricDefinition = {
  name: 'aztec.mempool.attestations_added_count',
  description: 'The number of attestations added to the mempool',
  valueType: ValueType.INT,
};
export const MEMPOOL_ATTESTATIONS_MINED_DELAY: MetricDefinition = {
  name: 'aztec.mempool.attestations_mined_delay',
  description: 'Delay between attestation added and evicted from the mempool',
  unit: 'ms',
  valueType: ValueType.INT,
};

export const ARCHIVER_L1_BLOCK_HEIGHT: MetricDefinition = {
  name: 'aztec.archiver.l1_block_height',
  description: 'The height of the latest L1 block processed by the archiver',
  valueType: ValueType.INT,
};
export const ARCHIVER_BLOCK_HEIGHT: MetricDefinition = {
  name: 'aztec.archiver.block_height',
  description: 'The height of the latest block processed by the archiver',
  valueType: ValueType.INT,
};
export const ARCHIVER_CHECKPOINT_HEIGHT: MetricDefinition = {
  name: 'aztec.archiver.checkpoint_height',
  description: 'The height of the latest checkpoint processed by the archiver',
  valueType: ValueType.INT,
};
export const ARCHIVER_ROLLUP_PROOF_DELAY: MetricDefinition = {
  name: 'aztec.archiver.rollup_proof_delay',
  description: 'Time after a block is submitted until its proof is published',
  unit: 'ms',
  valueType: ValueType.INT,
};
export const ARCHIVER_ROLLUP_PROOF_COUNT: MetricDefinition = {
  name: 'aztec.archiver.rollup_proof_count',
  description: 'Number of proofs submitted',
  valueType: ValueType.INT,
};

export const ARCHIVER_MANA_PER_BLOCK: MetricDefinition = {
  name: 'aztec.archiver.block.mana_count',
  description: 'The mana consumed by blocks',
  unit: 'Mmana',
  valueType: ValueType.DOUBLE,
};
export const ARCHIVER_TXS_PER_BLOCK: MetricDefinition = {
  name: 'aztec.archiver.block.tx_count',
  description: 'The block tx count',
  unit: 'tx',
  valueType: ValueType.INT,
};
export const ARCHIVER_SYNC_PER_BLOCK: MetricDefinition = {
  name: 'aztec.archiver.block.sync_per_item_duration',
  description: 'Duration to sync a block',
  unit: 'ms',
  valueType: ValueType.INT,
};
export const ARCHIVER_SYNC_PER_CHECKPOINT: MetricDefinition = {
  name: 'aztec.archiver.checkpoint.sync_per_item_duration',
  description: 'Duration to sync a checkpoint',
  unit: 'ms',
  valueType: ValueType.INT,
};
export const ARCHIVER_SYNC_BLOCK_COUNT: MetricDefinition = {
  name: 'aztec.archiver.block.sync_count',
  description: 'Number of blocks synced from L1',
  valueType: ValueType.INT,
};

export const ARCHIVER_SYNC_PER_MESSAGE: MetricDefinition = {
  name: 'aztec.archiver.message.sync_per_item_duration',
  description: 'Duration to sync a message',
  unit: 'ms',
  valueType: ValueType.INT,
};
export const ARCHIVER_SYNC_MESSAGE_COUNT: MetricDefinition = {
  name: 'aztec.archiver.message.sync_count',
  description: 'Number of L1 to L2 messages synced',
  valueType: ValueType.INT,
};

export const ARCHIVER_PRUNE_DURATION: MetricDefinition = {
  name: 'aztec.archiver.prune_duration',
  description: 'Duration of a prune operation',
  unit: 'ms',
  valueType: ValueType.INT,
};
export const ARCHIVER_PRUNE_COUNT: MetricDefinition = {
  name: 'aztec.archiver.prune_count',
  description:
    "Number of prunes detected, dimensioned by prune_type: unproven (epoch prune of checkpoints that will not be proven), uncheckpointed (proposed blocks whose slot ended without a checkpoint), l1_conflict (proposed blocks conflicting with an L1 checkpoint), orphan (proposed blocks whose matching proposed checkpoint never arrived before the deadline), abandoned (proposed blocks this node's own sequencer gave up before proposing their checkpoint), and l1_mismatch (the local checkpointed tip diverged from L1 — an L1 reorg or a pruned/missed-proof checkpoint — rewinding already-checkpointed blocks).",
  valueType: ValueType.INT,
};

export const ARCHIVER_TOTAL_TXS: MetricDefinition = {
  name: 'aztec.archiver.tx_count',
  description: 'The total number of transactions',
  valueType: ValueType.INT,
};

export const ARCHIVER_BLOCK_PROPOSAL_TX_TARGET_COUNT: MetricDefinition = {
  name: 'aztec.archiver.block_proposal_tx_target_count',
  description: 'Number of block proposals by tx target',
  valueType: ValueType.INT,
};

export const ARCHIVER_CHECKPOINT_CALLDATA_UNAVAILABLE_COUNT: MetricDefinition = {
  name: 'aztec.archiver.checkpoint_calldata_unavailable_count',
  description:
    'Number of attempts to read a checkpoint whose L1 propose calldata could not be extracted because neither ' +
    'trace_transaction nor debug_traceTransaction succeeded. L1 sync retries the checkpoint, so this keeps rising ' +
    'while the archiver is stuck on it.',
  valueType: ValueType.INT,
};

export const ARCHIVER_CHECKPOINT_L1_INCLUSION_DELAY: MetricDefinition = {
  name: 'aztec.archiver.checkpoint_l1_inclusion_delay',
  description: 'Seconds into the L2 slot when the checkpoint L1 tx was included',
  unit: 's',
  valueType: ValueType.INT,
};

export const ARCHIVER_CHECKPOINT_PROMOTED_COUNT: MetricDefinition = {
  name: 'aztec.archiver.checkpoint_promoted_count',
  description: 'Number of checkpoints promoted from proposed (blob fetch skipped)',
  valueType: ValueType.INT,
};

export const NODE_RECEIVE_TX_DURATION: MetricDefinition = {
  name: 'aztec.node.receive_tx.duration',
  description: 'The duration of the receiveTx method',
  unit: 'ms',
  valueType: ValueType.INT,
};
export const NODE_RECEIVE_TX_COUNT: MetricDefinition = {
  name: 'aztec.node.receive_tx.count',
  description: 'Number of transactions received',
  valueType: ValueType.INT,
};

export const NODE_SNAPSHOT_DURATION: MetricDefinition = {
  name: 'aztec.node.snapshot_duration',
  description: 'How long taking a snapshot takes',
  unit: 'ms',
  valueType: ValueType.INT,
};
export const NODE_SNAPSHOT_ERROR_COUNT: MetricDefinition = {
  name: 'aztec.node.snapshot_error_count',
  description: 'How many snapshot errors have happened',
  valueType: ValueType.INT,
};

export const SEQUENCER_STATE_TRANSITION_BUFFER_DURATION: MetricDefinition = {
  name: 'aztec.sequencer.state_transition_buffer.duration',
  description:
    'The time difference between when the sequencer needed to transition to a new state and when it actually did',
  unit: 'ms',
  valueType: ValueType.INT,
};
export const SEQUENCER_STATE_DURATION: MetricDefinition = {
  name: 'aztec.sequencer.state_duration',
  description: 'Wall-clock time spent in each sequencer state, labelled by the state being left',
  unit: 'ms',
  valueType: ValueType.INT,
};
export const SEQUENCER_BLOCK_BUILD_DURATION: MetricDefinition = {
  name: 'aztec.sequencer.block.build_duration',
  description: 'Duration to build a block',
  unit: 'ms',
  valueType: ValueType.INT,
};
export const SEQUENCER_BLOCK_BUILD_MANA_PER_SECOND: MetricDefinition = {
  name: 'aztec.sequencer.block.build_mana_per_second',
  description: 'Mana per second when building a block',
  unit: 'mana/s',
  valueType: ValueType.INT,
};
export const SEQUENCER_BLOCK_COUNT: MetricDefinition = {
  name: 'aztec.sequencer.block.count',
  description: 'Number of blocks built by this sequencer',
  valueType: ValueType.INT,
};
export const SEQUENCER_BLOCK_INTER_BLOCK_TIME: MetricDefinition = {
  name: 'aztec.sequencer.block.inter_block_time',
  description: 'Wall-clock time elapsed between consecutive blocks being built by this sequencer',
  unit: 'ms',
  valueType: ValueType.INT,
};
export const SEQUENCER_CURRENT_SLOT_REWARDS: MetricDefinition = {
  name: 'aztec.sequencer.current_slot_rewards',
  description: 'The rewards earned per filled slot',
  valueType: ValueType.DOUBLE,
};
export const SEQUENCER_SLOT_COUNT: MetricDefinition = {
  name: 'aztec.sequencer.slot.total_count',
  description: 'The number of slots this sequencer was selected for',
  valueType: ValueType.INT,
};
export const SEQUENCER_FILLED_SLOT_COUNT: MetricDefinition = {
  name: 'aztec.sequencer.slot.filled_count',
  description: 'The number of slots this sequencer has filled',
  valueType: ValueType.INT,
};

export const SEQUENCER_CHECKPOINT_ATTESTATION_DELAY: MetricDefinition = {
  name: 'aztec.sequencer.checkpoint.attestation_delay',
  description: 'The time difference between checkpoint proposal and minimal attestation count reached',
  unit: 'ms',
  valueType: ValueType.INT,
};

export const SEQUENCER_COLLECTED_ATTESTATIONS_COUNT: MetricDefinition = {
  name: 'aztec.sequencer.attestations.collected_count',
  description: 'The number of attestations collected for a checkpoint proposal',
  valueType: ValueType.INT,
};
export const SEQUENCER_REQUIRED_ATTESTATIONS_COUNT: MetricDefinition = {
  name: 'aztec.sequencer.attestations.required_count',
  description: 'The minimum number of attestations required to publish a checkpoint',
  valueType: ValueType.INT,
};
export const SEQUENCER_COLLECT_ATTESTATIONS_DURATION: MetricDefinition = {
  name: 'aztec.sequencer.attestations.collect_duration',
  description: 'The time spent collecting attestations from committee members',
  unit: 'ms',
  valueType: ValueType.INT,
};
export const SEQUENCER_COLLECT_ATTESTATIONS_TIME_ALLOWANCE: MetricDefinition = {
  name: 'aztec.sequencer.attestations.collect_allowance',
  description: 'Maximum amount of time to collect attestations',
  unit: 'ms',
  valueType: ValueType.INT,
};

export const SEQUENCER_BLOCK_PROPOSAL_FAILED_COUNT: MetricDefinition = {
  name: 'aztec.sequencer.block.proposal_failed_count',
  description: 'The number of times block proposal failed (including validation builds)',
  valueType: ValueType.INT,
};
export const SEQUENCER_CHECKPOINT_PROPOSAL_SUCCESS_COUNT: MetricDefinition = {
  name: 'aztec.sequencer.checkpoint.proposal_success_count',
  description: 'The number of times checkpoint proposal succeeded',
  valueType: ValueType.INT,
};
export const SEQUENCER_CHECKPOINT_PRECHECK_FAILED_COUNT: MetricDefinition = {
  name: 'aztec.sequencer.checkpoint.precheck_failed_count',
  description: 'The number of times checkpoint pre-build checks failed',
  valueType: ValueType.INT,
};
export const SEQUENCER_CHECKPOINT_PROPOSAL_FAILED_COUNT: MetricDefinition = {
  name: 'aztec.sequencer.checkpoint.proposal_failed_count',
  description: 'The number of times checkpoint proposal failed',
  valueType: ValueType.INT,
};
export const SEQUENCER_CHECKPOINT_BUILD_DURATION: MetricDefinition = {
  name: 'aztec.sequencer.checkpoint.build_duration',
  description: 'Total duration to build all blocks in a checkpoint',
  unit: 'ms',
  valueType: ValueType.INT,
};
export const SEQUENCER_CHECKPOINT_START_TO_FIRST_BLOCK_DURATION: MetricDefinition = {
  name: 'aztec.sequencer.checkpoint.start_to_first_block_duration',
  description: 'Time from starting checkpoint work to the first block finishing build',
  unit: 'ms',
  valueType: ValueType.INT,
};
export const SEQUENCER_CHECKPOINT_LAST_BLOCK_TO_BROADCAST_DURATION: MetricDefinition = {
  name: 'aztec.sequencer.checkpoint.last_block_to_broadcast_duration',
  description: 'Time from the final block finishing build to the checkpoint proposal being broadcast',
  unit: 'ms',
  valueType: ValueType.INT,
};
export const SEQUENCER_PIPELINED_CHECKPOINT_BUILD_START_OFFSET_FROM_SLOT_BOUNDARY: MetricDefinition = {
  name: 'aztec.sequencer.pipelined_checkpoint.build_start_offset_from_slot_boundary',
  description:
    'Absolute offset from the wall-clock slot boundary when a pipelined checkpoint build starts. Use aztec.slot_boundary_side to distinguish before vs after the boundary.',
  unit: 'ms',
  valueType: ValueType.INT,
};
export const SEQUENCER_CHECKPOINT_BLOCK_COUNT: MetricDefinition = {
  name: 'aztec.sequencer.checkpoint.block_count',
  description: 'Number of blocks built in a checkpoint',
  valueType: ValueType.INT,
};
export const SEQUENCER_CHECKPOINT_TX_COUNT: MetricDefinition = {
  name: 'aztec.sequencer.checkpoint.tx_count',
  description: 'Total number of transactions across all blocks in a checkpoint',
  unit: 'tx',
  valueType: ValueType.INT,
};
export const SEQUENCER_CHECKPOINT_TOTAL_MANA: MetricDefinition = {
  name: 'aztec.sequencer.checkpoint.total_mana',
  description: 'Total L2 mana used across all blocks in a checkpoint',
  unit: 'mana',
  valueType: ValueType.INT,
};
export const SEQUENCER_SLASHING_ATTEMPTS_COUNT: MetricDefinition = {
  name: 'aztec.sequencer.slashing.attempts_count',
  description: 'The number of slashing action attempts',
  valueType: ValueType.INT,
};
export const SLASHER_ROUND_EXECUTED_COUNT: MetricDefinition = {
  name: 'aztec.slasher.round.executed_count',
  description: 'The number of slashing rounds executed',
  valueType: ValueType.INT,
};
export const SLASHER_OWN_VALIDATOR_TARGETED_COUNT: MetricDefinition = {
  name: 'aztec.slasher.own_validator.targeted_count',
  description:
    "The number of times one of the node's own validators was named as a slash target by an onchain vote, counted " +
    'once per vote per validator. Votes cast while the node is offline or starting up are not counted, and L1 ' +
    'reorgs can cause small drift within a round.',
  valueType: ValueType.INT,
};
export const SLASHER_OWN_VALIDATOR_CURRENT_ROUND_VOTES_MAX: MetricDefinition = {
  name: 'aztec.slasher.own_validator.current_round_votes_max',
  description:
    "Highest number of votes cast against any committee position held by the node's own validators in the current " +
    'slashing round, to compare against aztec.slasher.quorum_size (the contract tallies quorum per position). ' +
    'Resets to zero when a new round starts. Votes cast while the node is offline or starting up are not counted, ' +
    'and L1 reorgs can cause small drift within a round.',
  valueType: ValueType.INT,
};
export const SLASHER_QUORUM_SIZE: MetricDefinition = {
  name: 'aztec.slasher.quorum_size',
  description: 'The number of votes a validator must receive in a round to be slashed',
  valueType: ValueType.INT,
};
export const SLASHER_OWN_VALIDATOR_SLASHED_COUNT: MetricDefinition = {
  name: 'aztec.slasher.own_validator.slashed_count',
  description: "The number of times one of the node's own validators was slashed, from executed Slashed events",
  valueType: ValueType.INT,
};
export const SLASHER_OWN_VALIDATOR_SLASHED_AMOUNT: MetricDefinition = {
  name: 'aztec.slasher.own_validator.slashed_amount',
  description:
    "Cumulative amount slashed from the node's own validators in whole staking-asset tokens, from executed " +
    'Slashed events',
  unit: 'tokens',
  valueType: ValueType.DOUBLE,
};
export const SEQUENCER_CHECKPOINT_SUCCESS_COUNT: MetricDefinition = {
  name: 'aztec.sequencer.checkpoint.success_count',
  description: 'The number of times checkpoint publishing succeeded',
  valueType: ValueType.INT,
};
export const SEQUENCER_PIPELINE_DEPTH: MetricDefinition = {
  name: 'aztec.sequencer.pipeline.depth',
  description: 'Current pipeline depth when builder pipelining is enabled',
  valueType: ValueType.INT,
};
export const SEQUENCER_PIPELINE_DISCARDS_COUNT: MetricDefinition = {
  name: 'aztec.sequencer.pipeline.discards_count',
  description: 'The number of times a pipeline was discarded',
  valueType: ValueType.INT,
};
export const SEQUENCER_PIPELINE_PARENT_CHECKPOINT_MISMATCH_COUNT: MetricDefinition = {
  name: 'aztec.sequencer.pipeline.parent_checkpoint_mismatch_count',
  description: 'The number of times a pipelined checkpoint was discarded because the parent did not match expectations',
  valueType: ValueType.INT,
};

// Fisherman fee analysis metrics
export const FISHERMAN_FEE_ANALYSIS_WOULD_BE_INCLUDED: MetricDefinition = {
  name: 'aztec.fisherman.fee_analysis.would_be_included',
  description: 'Whether the transaction would have been included in the block',
  valueType: ValueType.INT,
};
export const FISHERMAN_FEE_ANALYSIS_TIME_BEFORE_BLOCK: MetricDefinition = {
  name: 'aztec.fisherman.fee_analysis.time_before_block',
  description: 'Time in ms between fee analysis and block being mined',
  unit: 'ms',
  valueType: ValueType.INT,
};
export const FISHERMAN_FEE_ANALYSIS_PENDING_BLOB_TX_COUNT: MetricDefinition = {
  name: 'aztec.fisherman.fee_analysis.pending_blob_tx_count',
  description: 'Number of blob transactions seen in the pending block',
  valueType: ValueType.INT,
};
export const FISHERMAN_FEE_ANALYSIS_INCLUDED_BLOB_TX_COUNT: MetricDefinition = {
  name: 'aztec.fisherman.fee_analysis.included_blob_tx_count',
  description: 'Number of blob transactions that got included in the mined block',
  valueType: ValueType.INT,
};
export const FISHERMAN_FEE_ANALYSIS_CALCULATED_PRIORITY_FEE: MetricDefinition = {
  name: 'aztec.fisherman.fee_analysis.calculated_priority_fee',
  description: 'Priority fee calculated by each strategy',
  unit: 'gwei',
  valueType: ValueType.DOUBLE,
};
export const FISHERMAN_FEE_ANALYSIS_PRIORITY_FEE_DELTA: MetricDefinition = {
  name: 'aztec.fisherman.fee_analysis.priority_fee_delta',
  description: 'Difference between our priority fee and minimum included priority fee',
  unit: 'gwei',
  valueType: ValueType.DOUBLE,
};
export const FISHERMAN_FEE_ANALYSIS_ESTIMATED_COST: MetricDefinition = {
  name: 'aztec.fisherman.fee_analysis.estimated_cost',
  description: 'Estimated total cost in ETH for the transaction with this strategy',
  unit: 'eth',
  valueType: ValueType.DOUBLE,
};
export const FISHERMAN_FEE_ANALYSIS_ESTIMATED_OVERPAYMENT: MetricDefinition = {
  name: 'aztec.fisherman.fee_analysis.estimated_overpayment',
  description: 'Estimated overpayment in ETH vs minimum required for inclusion',
  unit: 'eth',
  valueType: ValueType.DOUBLE,
};
export const FISHERMAN_FEE_ANALYSIS_MINED_BLOB_TX_PRIORITY_FEE: MetricDefinition = {
  name: 'aztec.fisherman.fee_analysis.mined_blob_tx_priority_fee',
  description: 'Priority fee per gas for blob transactions in mined blocks',
  unit: 'gwei',
  valueType: ValueType.DOUBLE,
};
export const FISHERMAN_FEE_ANALYSIS_MINED_BLOB_TX_TOTAL_COST: MetricDefinition = {
  name: 'aztec.fisherman.fee_analysis.mined_blob_tx_total_cost',
  description: 'Total cost in ETH for blob transactions in mined blocks',
  unit: 'eth',
  valueType: ValueType.DOUBLE,
};
export const FISHERMAN_FEE_ANALYSIS_PENDING_BLOB_COUNT: MetricDefinition = {
  name: 'aztec.fisherman.fee_analysis.pending_blob_count',
  description: 'Total number of blobs in pending blob transactions',
  unit: 'blobs',
  valueType: ValueType.INT,
};
export const FISHERMAN_FEE_ANALYSIS_INCLUDED_BLOB_COUNT: MetricDefinition = {
  name: 'aztec.fisherman.fee_analysis.included_blob_count',
  description: 'Total number of blobs included in the mined block',
  unit: 'blobs',
  valueType: ValueType.INT,
};
export const FISHERMAN_FEE_ANALYSIS_BLOCK_BLOBS_FULL: MetricDefinition = {
  name: 'aztec.fisherman.fee_analysis.block_blobs_full',
  description: 'Whether the mined block reached 100% blob capacity',
  valueType: ValueType.INT,
};
export const FISHERMAN_FEE_ANALYSIS_MAX_BLOB_CAPACITY: MetricDefinition = {
  name: 'aztec.fisherman.fee_analysis.max_blob_capacity',
  description: 'Maximum blob capacity for the analyzed block based on L1 upgrade schedule',
  unit: 'blobs',
  valueType: ValueType.INT,
};

export const VALIDATOR_INVALID_ATTESTATION_RECEIVED_COUNT: MetricDefinition = {
  name: 'aztec.validator.invalid_attestation_received_count',
  description: 'Number of invalid attestations received',
  valueType: ValueType.INT,
};

export const L1_PUBLISHER_LOADED_COUNT: MetricDefinition = {
  name: 'aztec.l1_publisher.loaded_count',
  description: 'Number of L1 publishers loaded by this node',
  valueType: ValueType.INT,
};
export const L1_PUBLISHER_GAS_PRICE: MetricDefinition = {
  name: 'aztec.l1_publisher.gas_price',
  description: 'The gas price used for transactions',
  unit: 'gwei',
  valueType: ValueType.DOUBLE,
};
export const L1_PUBLISHER_TX_COUNT: MetricDefinition = {
  name: 'aztec.l1_publisher.tx_count',
  description: 'The number of transactions processed',
};
export const L1_PUBLISHER_TX_DURATION: MetricDefinition = {
  name: 'aztec.l1_publisher.tx_duration',
  description: 'The duration of transaction processing',
  unit: 'ms',
  valueType: ValueType.INT,
};
export const L1_PUBLISHER_TX_GAS: MetricDefinition = {
  name: 'aztec.l1_publisher.tx_gas',
  description: 'The gas consumed by transactions',
  unit: 'gas',
  valueType: ValueType.INT,
};
export const L1_PUBLISHER_TX_CALLDATA_SIZE: MetricDefinition = {
  name: 'aztec.l1_publisher.tx_calldata_size',
  description: 'The size of the calldata in transactions',
  unit: 'By',
  valueType: ValueType.INT,
};
export const L1_PUBLISHER_TX_CALLDATA_GAS: MetricDefinition = {
  name: 'aztec.l1_publisher.tx_calldata_gas',
  description: 'The gas consumed by the calldata in transactions',
  unit: 'gas',
  valueType: ValueType.INT,
};
export const L1_PUBLISHER_TX_BLOBDATA_GAS_USED: MetricDefinition = {
  name: 'aztec.l1_publisher.tx_blobdata_gas_used',
  description: 'The amount of blob gas used in transactions',
  unit: 'gas',
  valueType: ValueType.INT,
};
export const L1_PUBLISHER_TX_BLOBDATA_GAS_COST: MetricDefinition = {
  name: 'aztec.l1_publisher.tx_blobdata_gas_cost',
  description: 'The gas cost of blobs in transactions',
  unit: 'gwei',
  valueType: ValueType.INT,
};
export const L1_PUBLISHER_BLOB_COUNT: MetricDefinition = {
  name: 'aztec.l1_publisher.blob_count',
  description: 'Number of blobs in L1 transactions',
  unit: 'blobs',
  valueType: ValueType.INT,
};
export const L1_PUBLISHER_BLOB_INCLUSION_BLOCKS: MetricDefinition = {
  name: 'aztec.l1_publisher.blob_inclusion_blocks',
  description: 'Number of L1 blocks between blob tx submission and inclusion',
  unit: 'blocks',
  valueType: ValueType.INT,
};
export const L1_PUBLISHER_BLOB_TX_SUCCESS: MetricDefinition = {
  name: 'aztec.l1_publisher.blob_tx_success',
  description: 'Number of successful L1 transactions with blobs',
};
export const L1_PUBLISHER_BLOB_TX_FAILURE: MetricDefinition = {
  name: 'aztec.l1_publisher.blob_tx_failure',
  description: 'Number of failed L1 transactions with blobs',
};
export const L1_PUBLISHER_BALANCE: MetricDefinition = {
  name: 'aztec.l1_publisher.balance',
  description: 'ETH balance of a publisher, read every minute',
  unit: 'eth',
  valueType: ValueType.DOUBLE,
};
export const L1_PUBLISHER_REQUIRED_BALANCE: MetricDefinition = {
  name: 'aztec.l1_publisher.required_balance',
  description:
    'ETH a publisher must hold to afford a reference send at current fees: a first-of-epoch checkpoint proposal ' +
    'without invalidation for sequencers, an epoch proof submission for provers, 1,000,000 gas for relayers',
  unit: 'eth',
  valueType: ValueType.DOUBLE,
};
export const L1_PUBLISHER_SENDS_AFFORDABLE: MetricDefinition = {
  name: 'aztec.l1_publisher.sends_affordable',
  description:
    'Number of reference sends (see aztec.l1_publisher.required_balance) a publisher balance covers at current fees, ' +
    '0 while it is backed off after an insufficient funds rejection',
  valueType: ValueType.INT,
};
/** Same values as {@link L1_PUBLISHER_BALANCE}, kept while the docs monitoring installer still alerts on it. */
export const L1_BALANCE_ETH: MetricDefinition = {
  name: 'aztec.l1.balance',
  description: 'Deprecated, use aztec.l1_publisher.balance instead. ETH balance of a publisher, read every minute',
  unit: 'eth',
  valueType: ValueType.DOUBLE,
};
export const L1_FUNDER_BALANCE: MetricDefinition = {
  name: 'aztec.l1_publisher.funder_balance',
  description: 'ETH balance of the funding account that tops up publishers, read every minute',
  unit: 'eth',
  valueType: ValueType.DOUBLE,
};
export const L1_PUBLISHER_FUNDING_COUNT: MetricDefinition = {
  name: 'aztec.l1_publisher.funding_count',
  description:
    'Number of times that the funding account had to top up publishers, by whether the transaction worked, it failed, ' +
    'or the account could not pay for all of them',
  valueType: ValueType.INT,
};
export const PROVER_NODE_PROOF_SUBMISSION_UNAFFORDABLE_COUNT: MetricDefinition = {
  name: 'aztec.prover_node.proof_submission_unaffordable_count',
  description: 'Number of finished epoch proofs held back from submission because no publisher could afford sending it',
  valueType: ValueType.INT,
};
export const L1_PUBLISHER_TX_TOTAL_FEE: MetricDefinition = {
  name: 'aztec.l1_publisher.tx_total_fee',
  description: 'How much L1 tx costs',
  unit: 'eth',
  valueType: ValueType.DOUBLE,
};
export const PROVER_NODE_ESTIMATED_SUBMISSION_GAS: MetricDefinition = {
  name: 'aztec.prover_node.estimated_submission.gas',
  description: 'Estimated gas for a proof submission tx (proof publishing disabled, not actually sent)',
  unit: 'gas',
  valueType: ValueType.INT,
};
export const PROVER_NODE_ESTIMATED_SUBMISSION_GAS_PRICE: MetricDefinition = {
  name: 'aztec.prover_node.estimated_submission.gas_price',
  description: 'Estimated effective gas price for a proof submission tx (proof publishing disabled, not actually sent)',
  unit: 'gwei',
  valueType: ValueType.DOUBLE,
};
export const PROVER_NODE_ESTIMATED_SUBMISSION_TOTAL_FEE: MetricDefinition = {
  name: 'aztec.prover_node.estimated_submission.total_fee',
  description: 'Estimated total L1 fee for a proof submission tx (proof publishing disabled, not actually sent)',
  unit: 'eth',
  valueType: ValueType.DOUBLE,
};

export const L1_BLOCK_HEIGHT: MetricDefinition = {
  name: 'aztec.l1.block_height',
  description: 'The current L1 block height',
  valueType: ValueType.INT,
};
export const L1_GAS_PRICE_WEI: MetricDefinition = {
  name: 'aztec.l1.gas_price',
  description: 'Current L1 gas price',
  unit: 'wei',
  valueType: ValueType.INT,
};
export const L1_BLOB_BASE_FEE_WEI: MetricDefinition = {
  name: 'aztec.l1.blob_base_fee',
  description: 'Current L1 blob base fee',
  unit: 'wei',
  valueType: ValueType.INT,
};

export const L1_TX_MINED_DURATION: MetricDefinition = {
  name: 'aztec.l1_tx.mined_duration',
  description: 'Duration from L1 tx submission to mining',
  unit: 'ms',
  valueType: ValueType.INT,
};
export const L1_TX_MINED_COUNT: MetricDefinition = {
  name: 'aztec.l1_tx.mined_count',
  description: 'Number of L1 transactions mined',
  valueType: ValueType.INT,
};
export const L1_TX_REVERTED_COUNT: MetricDefinition = {
  name: 'aztec.l1_tx.reverted_count',
  description: 'Number of L1 transactions reverted',
  valueType: ValueType.INT,
};
export const L1_TX_CANCELLED_COUNT: MetricDefinition = {
  name: 'aztec.l1_tx.cancelled_count',
  description: 'Number of L1 transactions cancelled',
  valueType: ValueType.INT,
};
export const L1_TX_NOT_MINED_COUNT: MetricDefinition = {
  name: 'aztec.l1_tx.not_mined_count',
  description: 'Number of L1 transactions not mined',
  valueType: ValueType.INT,
};
export const L1_TX_ATTEMPTS_UNTIL_MINED: MetricDefinition = {
  name: 'aztec.l1_tx.attempts_until_mined',
  description: 'Number of attempts until L1 tx was mined',
  valueType: ValueType.INT,
};
export const L1_TX_MAX_PRIORITY_FEE: MetricDefinition = {
  name: 'aztec.l1_tx.max_priority_fee',
  description: 'Max priority fee used for L1 tx',
  unit: 'gwei',
  valueType: ValueType.DOUBLE,
};
export const L1_TX_MAX_FEE: MetricDefinition = {
  name: 'aztec.l1_tx.max_fee',
  description: 'Max fee used for L1 tx',
  unit: 'gwei',
  valueType: ValueType.DOUBLE,
};
export const L1_TX_BLOB_FEE: MetricDefinition = {
  name: 'aztec.l1_tx.blob_fee',
  description: 'Blob fee used for L1 tx',
  unit: 'gwei',
  valueType: ValueType.DOUBLE,
};

export const PEER_MANAGER_GOODBYES_SENT: MetricDefinition = {
  name: 'aztec.peer_manager.goodbyes_sent',
  description: 'Number of goodbyes sent to peers',
  unit: 'peers',
  valueType: ValueType.INT,
};
export const PEER_MANAGER_GOODBYES_RECEIVED: MetricDefinition = {
  name: 'aztec.peer_manager.goodbyes_received',
  description: 'Number of goodbyes received from peers',
  unit: 'peers',
  valueType: ValueType.INT,
};
export const PEER_MANAGER_PEER_COUNT: MetricDefinition = {
  name: 'aztec.peer_manager.peer_count',
  description: 'Number of peers',
  unit: 'peers',
  valueType: ValueType.INT,
};
export const PEER_MANAGER_HEALTHY_PEER_COUNT: MetricDefinition = {
  name: 'aztec.peer_manager.healthy_peer_count',
  description: 'Number of healthy (non-protected, non-banned) peers',
  unit: 'peers',
  valueType: ValueType.INT,
};
export const PEER_MANAGER_LOW_SCORE_DISCONNECTS: MetricDefinition = {
  name: 'aztec.peer_manager.low_score_disconnects',
  description: 'Number of peers disconnected due to low score',
  unit: 'peers',
  valueType: ValueType.INT,
};
export const PEER_MANAGER_PEER_CONNECTION_DURATION: MetricDefinition = {
  name: 'aztec.peer_manager.peer_connection_duration',
  description: 'Time duration between peer connection and disconnection',
  unit: 'ms',
  valueType: ValueType.INT,
};
export const P2P_PEER_STATE_COUNT: MetricDefinition = {
  name: 'aztec.p2p.peer_state_count',
  description: 'Number of peers in each state',
  unit: 'peers',
  valueType: ValueType.INT,
};

export const P2P_REQ_RESP_SENT_REQUESTS: MetricDefinition = {
  name: 'aztec.p2p.req_resp.sent_requests',
  description: 'Number of requests sent to peers',
  unit: 'requests',
  valueType: ValueType.INT,
};
export const P2P_REQ_RESP_RECEIVED_REQUESTS: MetricDefinition = {
  name: 'aztec.p2p.req_resp.received_requests',
  description: 'Number of requests received from peers',
  unit: 'requests',
  valueType: ValueType.INT,
};
export const P2P_REQ_RESP_FAILED_OUTBOUND_REQUESTS: MetricDefinition = {
  name: 'aztec.p2p.req_resp.failed_outbound_requests',
  description: 'Number of failed outbound requests - nodes not getting valid responses',
  unit: 'requests',
  valueType: ValueType.INT,
};
export const P2P_REQ_RESP_FAILED_INBOUND_REQUESTS: MetricDefinition = {
  name: 'aztec.p2p.req_resp.failed_inbound_requests',
  description: 'Number of failed inbound requests - node failing to respond to requests',
  unit: 'requests',
  valueType: ValueType.INT,
};

export const P2P_GOSSIP_MESSAGE_VALIDATION_DURATION: MetricDefinition = {
  name: 'aztec.p2p.gossip.message_validation_duration',
  description: 'Duration to validate a gossip message',
  unit: 'ms',
  valueType: ValueType.INT,
};
export const P2P_GOSSIP_MESSAGE_PREVALIDATION_COUNT: MetricDefinition = {
  name: 'aztec.p2p.gossip.message_validation_count',
  description: 'Number of gossip messages validated',
  valueType: ValueType.INT,
};
export const P2P_GOSSIP_MESSAGE_LATENCY: MetricDefinition = {
  name: 'aztec.p2p.gossip.message_latency',
  description: 'Latency of gossip messages',
  unit: 'ms',
  valueType: ValueType.INT,
};
export const P2P_GOSSIP_TX_RECEIVED_COUNT: MetricDefinition = {
  name: 'aztec.p2p.gossip.tx_received_count',
  description: 'Number of transactions received via gossip',
  valueType: ValueType.INT,
};

export const P2P_GOSSIP_AGG_MESSAGE_LATENCY_MIN: MetricDefinition = {
  name: 'aztec.p2p.gossip.agg_message_latency_min',
  description: 'Minimum aggregated gossip message latency',
  unit: 'ms',
  valueType: ValueType.INT,
};
export const P2P_GOSSIP_AGG_MESSAGE_LATENCY_MAX: MetricDefinition = {
  name: 'aztec.p2p.gossip.agg_message_latency_max',
  description: 'Maximum aggregated gossip message latency',
  unit: 'ms',
  valueType: ValueType.INT,
};
export const P2P_GOSSIP_AGG_MESSAGE_LATENCY_P50: MetricDefinition = {
  name: 'aztec.p2p.gossip.agg_message_latency_p50',
  description: 'P50 aggregated gossip message latency',
  unit: 'ms',
  valueType: ValueType.INT,
};
export const P2P_GOSSIP_AGG_MESSAGE_LATENCY_P90: MetricDefinition = {
  name: 'aztec.p2p.gossip.agg_message_latency_p90',
  description: 'P90 aggregated gossip message latency',
  unit: 'ms',
  valueType: ValueType.INT,
};
export const P2P_GOSSIP_AGG_MESSAGE_LATENCY_AVG: MetricDefinition = {
  name: 'aztec.p2p.gossip.agg_message_latency_avg',
  description: 'Average aggregated gossip message latency',
  unit: 'ms',
  valueType: ValueType.INT,
};

export const P2P_GOSSIP_AGG_MESSAGE_VALIDATION_DURATION_MIN: MetricDefinition = {
  name: 'aztec.p2p.gossip.agg_message_validation_duration_min',
  description: 'Minimum aggregated gossip message validation duration',
  unit: 'ms',
  valueType: ValueType.INT,
};
export const P2P_GOSSIP_AGG_MESSAGE_VALIDATION_DURATION_MAX: MetricDefinition = {
  name: 'aztec.p2p.gossip.agg_message_validation_duration_max',
  description: 'Maximum aggregated gossip message validation duration',
  unit: 'ms',
  valueType: ValueType.INT,
};
export const P2P_GOSSIP_AGG_MESSAGE_VALIDATION_DURATION_P50: MetricDefinition = {
  name: 'aztec.p2p.gossip.agg_message_validation_duration_p50',
  description: 'P50 aggregated gossip message validation duration',
  unit: 'ms',
  valueType: ValueType.INT,
};
export const P2P_GOSSIP_AGG_MESSAGE_VALIDATION_DURATION_P90: MetricDefinition = {
  name: 'aztec.p2p.gossip.agg_message_validation_duration_p90',
  description: 'P90 aggregated gossip message validation duration',
  unit: 'ms',
  valueType: ValueType.INT,
};
export const P2P_GOSSIP_AGG_MESSAGE_VALIDATION_DURATION_AVG: MetricDefinition = {
  name: 'aztec.p2p.gossip.agg_message_validation_duration_avg',
  description: 'Average aggregated gossip message validation duration',
  unit: 'ms',
  valueType: ValueType.INT,
};

export const P2P_GOSSIP_SLOW_VALIDATION_COUNT: MetricDefinition = {
  name: 'aztec.p2p.gossip.slow_validation_count',
  description: 'Number of gossip validations that exceeded 75% of the mcache eviction window',
  valueType: ValueType.INT,
};

export const P2P_GOSSIP_TX_VALIDATION_STAGE_DURATION: MetricDefinition = {
  name: 'aztec.p2p.gossip.tx_validation_stage_duration',
  description: 'Duration of each stage of gossiped tx validation, keyed by the tx_validation_stage attribute',
  unit: 'ms',
  valueType: ValueType.INT,
};

export const PUBLIC_PROCESSOR_TX_DURATION: MetricDefinition = {
  name: 'aztec.public_processor.tx_duration',
  description: 'Duration to process a public transaction',
  unit: 'ms',
  valueType: ValueType.INT,
};
export const PUBLIC_PROCESSOR_TX_COUNT: MetricDefinition = {
  name: 'aztec.public_processor.tx_count',
  description: 'Number of public transactions processed',
  valueType: ValueType.INT,
};
export const PUBLIC_PROCESSOR_TX_PHASE_COUNT: MetricDefinition = {
  name: 'aztec.public_processor.tx_phase_count',
  description: 'Number of phases in public transaction processing',
  valueType: ValueType.INT,
};
export const PUBLIC_PROCESSOR_TX_GAS: MetricDefinition = {
  name: 'aztec.public_processor.tx_gas',
  description: 'Gas consumed by public transaction',
  unit: 'gas',
  valueType: ValueType.INT,
};
export const PUBLIC_PROCESSOR_PHASE_DURATION: MetricDefinition = {
  name: 'aztec.public_processor.phase_duration',
  description: 'Duration of public processing phase',
  unit: 'ms',
  valueType: ValueType.INT,
};
export const PUBLIC_PROCESSOR_PHASE_COUNT: MetricDefinition = {
  name: 'aztec.public_processor.phase_count',
  description: 'Number of public processing phases',
  valueType: ValueType.INT,
};
export const PUBLIC_PROCESSOR_DEPLOY_BYTECODE_SIZE: MetricDefinition = {
  name: 'aztec.public_processor.deploy_bytecode_size',
  description: 'Size of deployed bytecode',
  unit: 'By',
  valueType: ValueType.INT,
};
export const PUBLIC_PROCESSOR_TOTAL_GAS: MetricDefinition = {
  name: 'aztec.public_processor.total_gas',
  description: 'Total gas consumed by public processor',
  unit: 'gas',
  valueType: ValueType.INT,
};
export const PUBLIC_PROCESSOR_TOTAL_GAS_HISTOGRAM: MetricDefinition = {
  name: 'aztec.public_processor.total_gas_histogram',
  description: 'Histogram of total gas consumed by public processor',
  unit: 'gas',
  valueType: ValueType.INT,
};
export const PUBLIC_PROCESSOR_GAS_RATE: MetricDefinition = {
  name: 'aztec.public_processor.gas_rate',
  description: 'Gas rate in public processor',
  unit: 'gas/s',
  valueType: ValueType.DOUBLE,
};
export const PUBLIC_PROCESSOR_TREE_INSERTION: MetricDefinition = {
  name: 'aztec.public_processor.tree_insertion',
  description: 'Duration of tree insertion in public processor',
  unit: 'ms',
  valueType: ValueType.INT,
};
export const PUBLIC_PROCESSOR_SILENTLY_SKIPPED_COUNT: MetricDefinition = {
  name: 'aztec.public_processor.silently_skipped_count',
  description: 'Public txs fully processed then skipped (e.g. blob-field limit); not counted as processed or failed',
  valueType: ValueType.INT,
};
export const PUBLIC_PROCESSOR_SILENTLY_SKIPPED_DURATION: MetricDefinition = {
  name: 'aztec.public_processor.silently_skipped_duration',
  description: 'Wall-clock time spent processing txs that were then silently skipped',
  unit: 'ms',
  valueType: ValueType.INT,
};

export const PUBLIC_EXECUTOR_PREFIX = 'aztec.public_executor.';
export const PUBLIC_EXECUTOR_SIMULATION_COUNT: MetricDefinition = {
  name: 'aztec.public_executor.simulation_count',
  description: 'Number of functions executed',
  valueType: ValueType.INT,
};
export const PUBLIC_EXECUTOR_SIMULATION_DURATION: MetricDefinition = {
  name: 'aztec.public_executor.simulation_duration',
  description: 'How long it takes to execute a function',
  unit: 'ms',
  valueType: ValueType.INT,
};
export const PUBLIC_EXECUTOR_SIMULATION_MANA_PER_SECOND: MetricDefinition = {
  name: 'aztec.public_executor.simulation_mana_per_second',
  description: 'Mana used per second',
  unit: 'mana/s',
  valueType: ValueType.INT,
};
export const PUBLIC_EXECUTOR_SIMULATION_MANA_USED: MetricDefinition = {
  name: 'aztec.public_executor.simulation_mana_used',
  description: 'Total mana used',
  unit: 'mana',
  valueType: ValueType.INT,
};
export const PUBLIC_EXECUTOR_SIMULATION_TOTAL_INSTRUCTIONS: MetricDefinition = {
  name: 'aztec.public_executor.simulation_total_instructions',
  description: 'Total number of instructions executed',
  valueType: ValueType.INT,
};
export const PUBLIC_EXECUTOR_TX_HASHING: MetricDefinition = {
  name: 'aztec.public_executor.tx_hashing',
  description: 'Tx hashing time',
  unit: 'ms',
  valueType: ValueType.INT,
};
export const PUBLIC_EXECUTOR_PRIVATE_EFFECTS_INSERTION: MetricDefinition = {
  name: 'aztec.public_executor.private_effects_insertion',
  description: 'Private effects insertion time',
  unit: 'us',
  valueType: ValueType.INT,
};
export const PUBLIC_EXECUTOR_SIMULATION_BYTECODE_SIZE: MetricDefinition = {
  name: 'aztec.public_executor.simulation_bytecode_size',
  description: 'Size of bytecode being executed',
  unit: 'By',
  valueType: ValueType.INT,
};

export const PROVING_ORCHESTRATOR_BASE_ROLLUP_INPUTS_DURATION: MetricDefinition = {
  name: 'aztec.proving_orchestrator.base_rollup.inputs_duration',
  description: 'Duration to build base rollup inputs',
  unit: 'ms',
  valueType: ValueType.INT,
};

export const PROVING_QUEUE_JOB_SIZE: MetricDefinition = {
  name: 'aztec.proving_queue.job_size',
  description: 'Size of proving jobs',
  unit: 'By',
  valueType: ValueType.INT,
};
export const PROVING_QUEUE_SIZE: MetricDefinition = {
  name: 'aztec.proving_queue.size',
  description: 'Number of jobs in the proving queue',
  valueType: ValueType.INT,
};
export const PROVING_QUEUE_TOTAL_JOBS: MetricDefinition = {
  name: 'aztec.proving_queue.enqueued_jobs_count',
  description: 'Total number of jobs enqueued',
  valueType: ValueType.INT,
};
export const PROVING_QUEUE_CACHED_JOBS: MetricDefinition = {
  name: 'aztec.proving_queue.cached_jobs_count',
  description: 'Number of cached proving jobs',
  valueType: ValueType.INT,
};
export const PROVING_QUEUE_ACTIVE_JOBS: MetricDefinition = {
  name: 'aztec.proving_queue.active_jobs_count',
  description: 'Number of active proving jobs',
  valueType: ValueType.INT,
};
export const PROVING_QUEUE_RESOLVED_JOBS: MetricDefinition = {
  name: 'aztec.proving_queue.resolved_jobs_count',
  description: 'Number of resolved proving jobs',
  valueType: ValueType.INT,
};
export const PROVING_QUEUE_REJECTED_JOBS: MetricDefinition = {
  name: 'aztec.proving_queue.rejected_jobs_count',
  description: 'Number of rejected proving jobs',
  valueType: ValueType.INT,
};
export const PROVING_QUEUE_ABORTED_JOBS: MetricDefinition = {
  name: 'aztec.proving_queue.aborted_jobs_count',
  description: 'Number of aborted proving jobs',
  valueType: ValueType.INT,
};
export const PROVING_QUEUE_RETRIED_JOBS: MetricDefinition = {
  name: 'aztec.proving_queue.retried_jobs_count',
  description: 'Number of retried proving jobs',
  valueType: ValueType.INT,
};
export const PROVING_QUEUE_TIMED_OUT_JOBS: MetricDefinition = {
  name: 'aztec.proving_queue.timed_out_jobs_count',
  description: 'Number of timed out proving jobs',
  valueType: ValueType.INT,
};
export const PROVING_QUEUE_JOB_WAIT: MetricDefinition = {
  name: 'aztec.proving_queue.job_wait',
  description: 'Records how long a job sits in the queue',
  unit: 'ms',
  valueType: ValueType.INT,
};
export const PROVING_QUEUE_JOB_DURATION: MetricDefinition = {
  name: 'aztec.proving_queue.job_duration',
  description: 'Records how long a job takes to complete',
  unit: 'ms',
  valueType: ValueType.INT,
};
export const PROVING_QUEUE_DB_NUM_ITEMS: MetricDefinition = {
  name: 'aztec.proving_queue.db.num_items',
  description: 'Number of items in the proving queue database',
  valueType: ValueType.INT,
};
export const PROVING_QUEUE_DB_MAP_SIZE: MetricDefinition = {
  name: 'aztec.proving_queue.db.map_size',
  description: 'Map size of the proving queue database',
  unit: 'By',
  valueType: ValueType.INT,
};
export const PROVING_QUEUE_DB_USED_SIZE: MetricDefinition = {
  name: 'aztec.proving_queue.db.used_size',
  description: 'Used size of the proving queue database',
  unit: 'By',
  valueType: ValueType.INT,
};

export const PROVING_AGENT_IDLE: MetricDefinition = {
  name: 'aztec.proving_queue.agent.idle',
  description: 'Records how long an agent was idle',
  unit: 's',
  valueType: ValueType.DOUBLE,
};

export const PROVER_NODE_JOB_DURATION: MetricDefinition = {
  name: 'aztec.prover_node.job_duration',
  description: 'Duration of proving job',
  unit: 's',
  valueType: ValueType.DOUBLE,
};
export const PROVER_NODE_JOB_CHECKPOINTS: MetricDefinition = {
  name: 'aztec.prover_node.job_checkpoints',
  description: 'Number of checkpoints in a proven epoch',
  valueType: ValueType.INT,
};
export const PROVER_NODE_JOB_BLOCKS: MetricDefinition = {
  name: 'aztec.prover_node.job_blocks',
  description: 'Number of blocks in a proven epoch',
  valueType: ValueType.INT,
};
export const PROVER_NODE_JOB_TRANSACTIONS: MetricDefinition = {
  name: 'aztec.prover_node.job_transactions',
  description: 'Number of transactions in a proven epoch',
  valueType: ValueType.INT,
};
export const PROVER_NODE_BLOB_PROCESSING_LAST_DURATION: MetricDefinition = {
  name: 'aztec.prover_node.blob_processing.last_duration',
  description: 'Duration of blob processing step in epoch proving job',
  unit: 'ms',
  valueType: ValueType.INT,
};
export const PROVER_NODE_BLOCK_PROCESSING_DURATION: MetricDefinition = {
  name: 'aztec.prover_node.block_processing.duration',
  description: 'Duration of processing a single block in epoch proving job',
  unit: 'ms',
  valueType: ValueType.INT,
};
export const PROVER_NODE_CHECKPOINT_PROCESSING_DURATION: MetricDefinition = {
  name: 'aztec.prover_node.checkpoint_processing.duration',
  description: 'Duration of processing a single checkpoint in epoch proving job',
  unit: 'ms',
  valueType: ValueType.INT,
};
export const PROVER_NODE_CHECKPOINT_BLOCKS: MetricDefinition = {
  name: 'aztec.prover_node.checkpoint_blocks',
  description: 'Number of blocks in a proven checkpoint',
  valueType: ValueType.INT,
};
export const PROVER_NODE_CHECKPOINT_TRANSACTIONS: MetricDefinition = {
  name: 'aztec.prover_node.checkpoint_transactions',
  description: 'Number of transactions in a proven checkpoint',
  valueType: ValueType.INT,
};
export const PROVER_NODE_CHECKPOINT_PROVING_DURATION: MetricDefinition = {
  name: 'aztec.prover_node.checkpoint_proving.duration',
  description:
    'Duration from the start of checkpoint processing to its block proofs being ready (excludes tx gathering)',
  unit: 'ms',
  valueType: ValueType.INT,
};
export const PROVER_NODE_PRIVATE_PROOF_ATTEMPT_COUNT: MetricDefinition = {
  name: 'aztec.prover_node.private_proof_attempt.count',
  description:
    'Private offers of proofs, each for one L1 block, by result: published, already-submitted, not-sent, or why it ' +
    'missed',
  valueType: ValueType.INT,
};
export const L1_BUILDER_OFFER_COUNT: MetricDefinition = {
  name: 'aztec.l1_builder.offer_count',
  description:
    'Private bundles sent to each L1 builder, and proofs sent alone to a private RPC, by the answer: accepted, ' +
    'refused, or unknown if there was none or it was not clear. An error also has a reason: replacement-fee, nonce ' +
    'or other. An accepted one can still miss its block',
  valueType: ValueType.INT,
};
export const PROVER_NODE_ACTIVE_CHECKPOINTS: MetricDefinition = {
  name: 'aztec.prover_node.active_checkpoints',
  description: 'Current number of canonical CheckpointProvers in the store (i.e. checkpoints currently being proven)',
  valueType: ValueType.INT,
};
export const PROVER_NODE_ACTIVE_EPOCH_SESSIONS: MetricDefinition = {
  name: 'aztec.prover_node.active_epoch_sessions',
  description: 'Current number of live EpochSessions, broken down by kind (full|partial)',
  valueType: ValueType.INT,
};
export const PROVER_NODE_REWARDS_TOTAL: MetricDefinition = {
  name: 'aztec.prover_node.rewards_total',
  description: 'The rewards earned (total)',
  valueType: ValueType.DOUBLE,
};
export const PROVER_NODE_REWARDS_PER_EPOCH: MetricDefinition = {
  name: 'aztec.prover_node.rewards_per_epoch',
  description: 'The rewards earned',
  valueType: ValueType.DOUBLE,
};

export const WORLD_STATE_FORK_DURATION: MetricDefinition = {
  name: 'aztec.world_state.fork.duration',
  description: 'Duration to fork world state',
  unit: 'ms',
  valueType: ValueType.INT,
};
export const WORLD_STATE_SYNC_DURATION: MetricDefinition = {
  name: 'aztec.world_state.sync.duration',
  description: 'Duration to sync world state',
  unit: 'ms',
  valueType: ValueType.INT,
};
export const WORLD_STATE_MERKLE_TREE_SIZE: MetricDefinition = {
  name: 'aztec.world_state.merkle_tree_size',
  description: 'Size of the merkle tree',
  valueType: ValueType.INT,
};
export const WORLD_STATE_DB_SIZE: MetricDefinition = {
  name: 'aztec.world_state.db_size',
  description: 'Size of the world state database',
  unit: 'By',
  valueType: ValueType.INT,
};
export const WORLD_STATE_DB_MAP_SIZE: MetricDefinition = {
  name: 'aztec.world_state.db_map_size',
  description: 'The current configured map size for each merkle tree',
  unit: 'By',
  valueType: ValueType.INT,
};
export const WORLD_STATE_DB_PHYSICAL_SIZE: MetricDefinition = {
  name: 'aztec.world_state.db_physical_size',
  description: 'The current physical disk space used for each database',
  unit: 'By',
  valueType: ValueType.INT,
};
export const WORLD_STATE_TREE_SIZE: MetricDefinition = {
  name: 'aztec.world_state.tree_size',
  description: 'The current number of leaves in each merkle tree',
  valueType: ValueType.INT,
};
export const WORLD_STATE_UNFINALIZED_HEIGHT: MetricDefinition = {
  name: 'aztec.world_state.unfinalized_height',
  description: 'The unfinalized block height of each merkle tree',
  valueType: ValueType.INT,
};
export const WORLD_STATE_FINALIZED_HEIGHT: MetricDefinition = {
  name: 'aztec.world_state.finalized_height',
  description: 'The finalized block height of each merkle tree',
  valueType: ValueType.INT,
};
export const WORLD_STATE_OLDEST_BLOCK: MetricDefinition = {
  name: 'aztec.world_state.oldest_block',
  description: 'The oldest historical block of each merkle tree',
  valueType: ValueType.INT,
};
export const WORLD_STATE_DB_USED_SIZE: MetricDefinition = {
  name: 'aztec.world_state.db_used_size',
  description: 'The current used database size for each db of each merkle tree',
  unit: 'By',
  valueType: ValueType.INT,
};
export const WORLD_STATE_DB_NUM_ITEMS: MetricDefinition = {
  name: 'aztec.world_state.db_num_items',
  description: 'The current number of items in each database of each merkle tree',
  valueType: ValueType.INT,
};
export const WORLD_STATE_REQUEST_TIME: MetricDefinition = {
  name: 'aztec.world_state.request_time',
  description: 'The round trip time of world state requests',
  unit: 'us',
  valueType: ValueType.INT,
};
export const WORLD_STATE_CRITICAL_ERROR_COUNT: MetricDefinition = {
  name: 'aztec.world_state.critical_error_count',
  description: 'The number of critical errors in the world state',
  valueType: ValueType.INT,
};

export const PROOF_VERIFIER_COUNT: MetricDefinition = {
  name: 'aztec.proof_verifier.count',
  description: 'Number of proofs verified',
  valueType: ValueType.INT,
};

export const VALIDATOR_RE_EXECUTION_TIME: MetricDefinition = {
  name: 'aztec.validator.re_execution_time',
  description: 'The time taken to re-execute a transaction',
  unit: 'ms',
  valueType: ValueType.INT,
};
export const VALIDATOR_RE_EXECUTION_MANA: MetricDefinition = {
  name: 'aztec.validator.re_execution_mana',
  description: 'The mana consumed by blocks',
  unit: 'Mmana',
  valueType: ValueType.DOUBLE,
};
export const VALIDATOR_RE_EXECUTION_TX_COUNT: MetricDefinition = {
  name: 'aztec.validator.re_execution_tx_count',
  description: 'The number of txs in a block proposal',
  unit: 'tx',
  valueType: ValueType.INT,
};
export const VALIDATOR_CHECKPOINT_PROPOSAL_TO_PIPELINED_STATE_DURATION: MetricDefinition = {
  name: 'aztec.validator.checkpoint_proposal_to_pipelined_state_duration',
  description: 'Time from receiving a checkpoint proposal to setting proposed checkpoint state for pipelining',
  unit: 'ms',
  valueType: ValueType.INT,
};
export const VALIDATOR_CHECKPOINT_PROPOSAL_RECEIVE_OFFSET_FROM_NEXT_SLOT_BOUNDARY: MetricDefinition = {
  name: 'aztec.validator.checkpoint.proposal_receive_offset_from_next_slot_boundary',
  description:
    'Absolute offset from the next slot boundary when a foreign checkpoint proposal is received. Use aztec.slot_boundary_side to distinguish before vs after the boundary.',
  unit: 'ms',
  valueType: ValueType.INT,
};

export const VALIDATOR_FAILED_REEXECUTION_COUNT: MetricDefinition = {
  name: 'aztec.validator.failed_reexecution_count',
  description: 'The number of failed re-executions',
  valueType: ValueType.INT,
};
export const VALIDATOR_ATTESTATION_SUCCESS_COUNT: MetricDefinition = {
  name: 'aztec.validator.attestation_success_count',
  description: 'The number of successful attestations',
  valueType: ValueType.INT,
};
export const VALIDATOR_ATTESTATION_FAILED_BAD_PROPOSAL_COUNT: MetricDefinition = {
  name: 'aztec.validator.attestation_failed_bad_proposal_count',
  description: 'The number of failed attestations due to invalid block proposals',
  valueType: ValueType.INT,
};
export const VALIDATOR_ATTESTATION_FAILED_NODE_ISSUE_COUNT: MetricDefinition = {
  name: 'aztec.validator.attestation_failed_node_issue_count',
  description: 'The number of failed attestations due to node issues (timeout, missing data, etc.)',
  valueType: ValueType.INT,
};
export const VALIDATOR_CURRENT_EPOCH: MetricDefinition = {
  name: 'aztec.validator.current_epoch',
  description: 'The current epoch number, reflecting total epochs elapsed since genesis',
  valueType: ValueType.INT,
};
export const VALIDATOR_LOADED_ATTESTERS_COUNT: MetricDefinition = {
  name: 'aztec.validator.loaded_attesters_count',
  description: 'Number of attesters loaded by this validator',
  valueType: ValueType.INT,
};
export const VALIDATOR_ATTESTED_EPOCH_COUNT: MetricDefinition = {
  name: 'aztec.validator.attested_epoch_count',
  description: 'The number of epochs in which this node successfully submitted at least one attestation',
  valueType: ValueType.INT,
};

export const NODEJS_EVENT_LOOP_DELAY_MIN: MetricDefinition = {
  name: 'nodejs.eventloop.delay.min',
  description: 'Minimum delay of the event loop',
  unit: 'ns',
  valueType: ValueType.INT,
};
export const NODEJS_EVENT_LOOP_DELAY_MEAN: MetricDefinition = {
  name: 'nodejs.eventloop.delay.mean',
  description: 'Mean delay of the event loop',
  unit: 'ns',
  valueType: ValueType.INT,
};
export const NODEJS_EVENT_LOOP_DELAY_MAX: MetricDefinition = {
  name: 'nodejs.eventloop.delay.max',
  description: 'Max delay of the event loop',
  unit: 'ns',
  valueType: ValueType.INT,
};
export const NODEJS_EVENT_LOOP_DELAY_STDDEV: MetricDefinition = {
  name: 'nodejs.eventloop.delay.stddev',
  description: 'Stddev delay of the event loop',
  unit: 'ns',
  valueType: ValueType.INT,
};
export const NODEJS_EVENT_LOOP_DELAY_P50: MetricDefinition = {
  name: 'nodejs.eventloop.delay.p50',
  description: 'P50 delay of the event loop',
  unit: 'ns',
  valueType: ValueType.INT,
};
export const NODEJS_EVENT_LOOP_DELAY_P90: MetricDefinition = {
  name: 'nodejs.eventloop.delay.p90',
  description: 'P90 delay of the event loop',
  unit: 'ns',
  valueType: ValueType.INT,
};
export const NODEJS_EVENT_LOOP_DELAY_P99: MetricDefinition = {
  name: 'nodejs.eventloop.delay.p99',
  description: 'P99 delay of the event loop',
  unit: 'ns',
  valueType: ValueType.INT,
};

export const NODEJS_EVENT_LOOP_UTILIZATION: MetricDefinition = {
  name: 'nodejs.eventloop.utilization',
  description: 'How busy is the event loop',
  valueType: ValueType.DOUBLE,
};
export const NODEJS_EVENT_LOOP_TIME: MetricDefinition = {
  name: 'nodejs.eventloop.time',
  description: 'How much time the event loop has spent in a given state',
  unit: 'ms',
  valueType: ValueType.INT,
};

export const NODEJS_MEMORY_HEAP_USAGE: MetricDefinition = {
  name: 'nodejs.memory.v8_heap.usage',
  description: 'Memory used by the V8 heap',
  unit: 'By',
};
export const NODEJS_MEMORY_HEAP_TOTAL: MetricDefinition = {
  name: 'nodejs.memory.v8_heap.total',
  description: 'The max size the V8 heap can grow to',
  unit: 'By',
};
export const NODEJS_MEMORY_NATIVE_USAGE: MetricDefinition = {
  name: 'nodejs.memory.native.usage',
  description: 'Memory allocated for native C++ objects',
  unit: 'By',
};
export const NODEJS_MEMORY_BUFFER_USAGE: MetricDefinition = {
  name: 'nodejs.memory.array_buffer.usage',
  description: 'Memory allocated for buffers (includes native memory used)',
  unit: 'By',
};

export const TX_PROVIDER_TXS_FROM_PROPOSALS_COUNT: MetricDefinition = {
  name: 'aztec.tx_collector.txs_from_proposal_count',
  description: 'The number of txs taken from block proposals',
  valueType: ValueType.INT,
};
export const TX_PROVIDER_TXS_FROM_MEMPOOL_COUNT: MetricDefinition = {
  name: 'aztec.tx_collector.txs_from_mempool_count',
  description: 'The number of txs taken from the local mempool',
  valueType: ValueType.INT,
};
export const TX_PROVIDER_TXS_FROM_P2P_COUNT: MetricDefinition = {
  name: 'aztec.tx_collector.txs_from_p2p_count',
  description: 'The number of txs taken from the p2p network',
  valueType: ValueType.INT,
};
export const TX_PROVIDER_MISSING_TXS_COUNT: MetricDefinition = {
  name: 'aztec.tx_collector.missing_txs_count',
  description: 'The number of txs not found anywhere',
  valueType: ValueType.INT,
};
export const TX_PROVIDER_P2P_TXS_REQUESTED_FRACTION: MetricDefinition = {
  name: 'aztec.tx_collector.txs_requested_fraction',
  description: 'The fraction of transaction requested from peers',
  valueType: ValueType.DOUBLE,
};
export const TX_PROVIDER_P2P_TXS_REQUEST_DELAY: MetricDefinition = {
  name: 'aztec.tx_collector.txs_requested_delay',
  description: 'The time it took to request missing transactions from p2p',
  unit: 'ms',
  valueType: ValueType.INT,
};

export const TX_COLLECTOR_COUNT: MetricDefinition = {
  name: 'aztec.tx_collector.tx_count',
  description: 'The number of txs collected',
  valueType: ValueType.INT,
};
export const TX_COLLECTOR_DURATION_PER_REQUEST: MetricDefinition = {
  name: 'aztec.tx_collector.duration_per_request',
  description: 'Total duration of an individual tx collection request',
  unit: 'ms',
  valueType: ValueType.INT,
};
export const TX_COLLECTOR_DURATION_PER_TX: MetricDefinition = {
  name: 'aztec.tx_collector.duration_per_tx',
  description: 'Average duration per tx of an individual tx collection request',
  unit: 'ms',
  valueType: ValueType.INT,
};

export const TX_FILE_STORE_UPLOADS_SUCCESS: MetricDefinition = {
  name: 'aztec.p2p.tx_file_store.uploads_success',
  description: 'Number of successful tx uploads to file storage',
  valueType: ValueType.INT,
};
export const TX_FILE_STORE_UPLOADS_FAILED: MetricDefinition = {
  name: 'aztec.p2p.tx_file_store.uploads_failed',
  description: 'Number of failed tx uploads to file storage',
  valueType: ValueType.INT,
};
export const TX_FILE_STORE_UPLOADS_SKIPPED: MetricDefinition = {
  name: 'aztec.p2p.tx_file_store.uploads_skipped',
  description: 'Number of tx uploads skipped (duplicates)',
  valueType: ValueType.INT,
};
export const TX_FILE_STORE_UPLOAD_DURATION: MetricDefinition = {
  name: 'aztec.p2p.tx_file_store.upload_duration',
  description: 'Duration to upload a tx to file storage',
  unit: 'ms',
  valueType: ValueType.INT,
};
export const TX_FILE_STORE_QUEUE_SIZE: MetricDefinition = {
  name: 'aztec.p2p.tx_file_store.queue_size',
  description: 'Number of txs pending upload',
  valueType: ValueType.INT,
};
export const TX_FILE_STORE_DOWNLOADS_SUCCESS: MetricDefinition = {
  name: 'aztec.p2p.tx_file_store.downloads_success',
  description: 'Number of successful tx downloads from file storage',
  valueType: ValueType.INT,
};
export const TX_FILE_STORE_DOWNLOADS_FAILED: MetricDefinition = {
  name: 'aztec.p2p.tx_file_store.downloads_failed',
  description: 'Number of failed tx downloads from file storage',
  valueType: ValueType.INT,
};
export const TX_FILE_STORE_DOWNLOAD_DURATION: MetricDefinition = {
  name: 'aztec.p2p.tx_file_store.download_duration',
  description: 'Duration to download a tx from file storage',
  unit: 'ms',
  valueType: ValueType.INT,
};
export const TX_FILE_STORE_DOWNLOAD_SIZE: MetricDefinition = {
  name: 'aztec.p2p.tx_file_store.download_size',
  description: 'Size of a downloaded tx from file storage',
  unit: 'By',
  valueType: ValueType.INT,
};

export const IVC_VERIFIER_TIME: MetricDefinition = {
  name: 'aztec.ivc_verifier.time',
  description: 'Duration to verify chonk proofs',
  unit: 'ms',
  valueType: ValueType.INT,
};
export const IVC_VERIFIER_TOTAL_TIME: MetricDefinition = {
  name: 'aztec.ivc_verifier.total_time',
  description: 'Total duration to verify chonk proofs, including serde',
  unit: 'ms',
  valueType: ValueType.INT,
};
export const IVC_VERIFIER_FAILURE_COUNT: MetricDefinition = {
  name: 'aztec.ivc_verifier.failure_count',
  description: 'Count of failed IVC proof verifications',
  valueType: ValueType.INT,
};

export const IVC_VERIFIER_AGG_DURATION_MIN: MetricDefinition = {
  name: 'aztec.ivc_verifier.agg_duration_min',
  description: 'MIN ivc verification',
  unit: 'ms',
  valueType: ValueType.DOUBLE,
};
export const IVC_VERIFIER_AGG_DURATION_MAX: MetricDefinition = {
  name: 'aztec.ivc_verifier.agg_duration_max',
  description: 'MAX ivc verification',
  unit: 'ms',
  valueType: ValueType.DOUBLE,
};
export const IVC_VERIFIER_AGG_DURATION_P50: MetricDefinition = {
  name: 'aztec.ivc_verifier.agg_duration_p50',
  description: 'P50 ivc verification',
  unit: 'ms',
  valueType: ValueType.DOUBLE,
};
export const IVC_VERIFIER_AGG_DURATION_P90: MetricDefinition = {
  name: 'aztec.ivc_verifier.agg_duration_p90',
  description: 'P90 ivc verification',
  unit: 'ms',
  valueType: ValueType.DOUBLE,
};
export const IVC_VERIFIER_AGG_DURATION_AVG: MetricDefinition = {
  name: 'aztec.ivc_verifier.agg_duration_avg',
  description: 'AVG ivc verification',
  unit: 'ms',
  valueType: ValueType.DOUBLE,
};

// HA Signer metrics
export const HA_SIGNER_SIGNING_DURATION: MetricDefinition = {
  name: 'aztec.ha_signer.signing_duration',
  description: 'End-to-end duration for signing with HA protection (lock + sign + record)',
  unit: 'ms',
  valueType: ValueType.INT,
};
export const HA_SIGNER_SIGNING_SUCCESS_COUNT: MetricDefinition = {
  name: 'aztec.ha_signer.signing_success_count',
  description: 'Count of successful signing operations',
  valueType: ValueType.INT,
};
export const HA_SIGNER_DUTY_ALREADY_SIGNED_COUNT: MetricDefinition = {
  name: 'aztec.ha_signer.duty_already_signed_count',
  description: 'Count of DutyAlreadySignedError (expected in HA; another node signed first)',
  valueType: ValueType.INT,
};
export const HA_SIGNER_SLASHING_PROTECTION_COUNT: MetricDefinition = {
  name: 'aztec.ha_signer.slashing_protection_count',
  description: 'Count of SlashingProtectionError (attempted to sign different data)',
  valueType: ValueType.INT,
};
export const HA_SIGNER_SIGNING_ERROR_COUNT: MetricDefinition = {
  name: 'aztec.ha_signer.signing_error_count',
  description: 'Count of signing function failures (lock deleted for retry)',
  valueType: ValueType.INT,
};
export const HA_SIGNER_LOCK_ACQUIRED_COUNT: MetricDefinition = {
  name: 'aztec.ha_signer.lock_acquired_count',
  description: 'Count of lock acquisitions (new lock acquired vs existing record found)',
  valueType: ValueType.INT,
};
export const HA_SIGNER_CLEANUP_STUCK_DUTIES_COUNT: MetricDefinition = {
  name: 'aztec.ha_signer.cleanup_stuck_duties_count',
  description: 'Number of stuck duties cleaned up per cleanup run',
  valueType: ValueType.INT,
};
export const HA_SIGNER_CLEANUP_OLD_DUTIES_COUNT: MetricDefinition = {
  name: 'aztec.ha_signer.cleanup_old_duties_count',
  description: 'Number of old duties cleaned up',
  valueType: ValueType.INT,
};
export const HA_SIGNER_CLEANUP_OUTDATED_ROLLUP_DUTIES_COUNT: MetricDefinition = {
  name: 'aztec.ha_signer.cleanup_outdated_rollup_duties_count',
  description: 'Number of duties cleaned due to rollup upgrade',
  valueType: ValueType.INT,
};

// Fast Inbox bot metrics
export const BOT_INBOX_MESSAGE_COUNT: MetricDefinition = {
  name: 'aztec.bot.inbox.message_count',
  description: 'Count of L1→L2 messages reaching each milestone of the inbox bot pipeline',
  unit: 'messages',
  valueType: ValueType.INT,
};
export const BOT_INBOX_STAGE_DURATION: MetricDefinition = {
  name: 'aztec.bot.inbox.stage_duration',
  description: 'Bot-observed duration of each stage of the L1→L2 message lifecycle',
  unit: 's',
  valueType: ValueType.DOUBLE,
};
export const BOT_INBOX_SIMULATION_COUNT: MetricDefinition = {
  name: 'aztec.bot.inbox.simulation_count',
  description: 'Count of L2 consumption simulation attempts by outcome',
  unit: 'attempts',
  valueType: ValueType.INT,
};
export const BOT_INBOX_L2_SEND_DURATION: MetricDefinition = {
  name: 'aztec.bot.inbox.l2_send_duration',
  description: 'Duration of the wallet simulate, prove, and submit operation for an Inbox consumption lane',
  unit: 's',
  valueType: ValueType.DOUBLE,
};
export const BOT_INBOX_L2_ACTIVE_ATTEMPTS: MetricDefinition = {
  name: 'aztec.bot.inbox.l2_active_attempts',
  description: 'Number of Inbox consumption wallet operations currently active in each lane',
  unit: 'attempts',
  valueType: ValueType.INT,
};
export const BOT_INBOX_PUBLIC_EXECUTION_COUNT: MetricDefinition = {
  name: 'aztec.bot.inbox.public_execution_count',
  description: 'Count of public consumption executions by outcome',
  unit: 'attempts',
  valueType: ValueType.INT,
};
export const BOT_INBOX_PREDICTION_MISMATCH_COUNT: MetricDefinition = {
  name: 'aztec.bot.inbox.prediction_mismatch_count',
  description: 'Count of accepted simulations whose public execution later reverted',
  unit: 'attempts',
  valueType: ValueType.INT,
};
export const BOT_INBOX_CHECK_COUNT: MetricDefinition = {
  name: 'aztec.bot.inbox.check_count',
  description: 'Count of node API semantic checks by check and outcome',
  unit: 'checks',
  valueType: ValueType.INT,
};
export const BOT_INBOX_FAILURE_COUNT: MetricDefinition = {
  name: 'aztec.bot.inbox.failure_count',
  description: 'Count of inbox bot failures by bounded reason',
  unit: 'failures',
  valueType: ValueType.INT,
};
export const BOT_INBOX_PENDING_COUNT: MetricDefinition = {
  name: 'aztec.bot.inbox.pending_count',
  description: 'Number of produced messages not yet completed',
  unit: 'messages',
  valueType: ValueType.INT,
};
export const BOT_INBOX_OLDEST_PENDING_AGE: MetricDefinition = {
  name: 'aztec.bot.inbox.oldest_pending_age',
  description: 'Age of the oldest message not yet completed',
  unit: 's',
  valueType: ValueType.DOUBLE,
};
export const BOT_INBOX_L1_BATCH_COUNT: MetricDefinition = {
  name: 'aztec.bot.inbox.l1_batch_count',
  description: 'Count of L1 Inbox batches submitted by outcome',
  unit: 'batches',
  valueType: ValueType.INT,
};
export const BOT_INBOX_L1_BATCH_SIZE: MetricDefinition = {
  name: 'aztec.bot.inbox.l1_batch_size',
  description: 'Number of messages per L1 Inbox batch',
  unit: 'messages',
  valueType: ValueType.INT,
};
export const BOT_INBOX_L1_GAS_USED: MetricDefinition = {
  name: 'aztec.bot.inbox.l1_gas_used',
  description: 'L1 gas used by an Inbox batch transaction',
  unit: 'gas',
  valueType: ValueType.INT,
};
export const BOT_INBOX_SATURATION_RUN_COUNT: MetricDefinition = {
  name: 'aztec.bot.inbox.saturation_run_count',
  description: 'Count of full-bucket saturation runs by outcome',
  unit: 'runs',
  valueType: ValueType.INT,
};
export const BOT_INBOX_SATURATION_LAST_SUCCESS_TIMESTAMP: MetricDefinition = {
  name: 'aztec.bot.inbox.saturation_last_success_timestamp',
  description: 'Unix timestamp of the last fully successful saturation run, or 0 if none',
  unit: 's',
  valueType: ValueType.DOUBLE,
};
export const BOT_INBOX_SATURATION_ENABLED: MetricDefinition = {
  name: 'aztec.bot.inbox.saturation_enabled',
  description: 'Whether the saturation schedule is enabled (1) or disabled (0)',
  unit: '1',
  valueType: ValueType.INT,
};
export const BOT_INBOX_SATURATION_NEXT_DUE_TIMESTAMP: MetricDefinition = {
  name: 'aztec.bot.inbox.saturation_next_due_timestamp',
  description: 'Unix timestamp of the next scheduled saturation run, or 0 when disabled',
  unit: 's',
  valueType: ValueType.DOUBLE,
};
export const RELAYER_STATE: MetricDefinition = {
  name: 'aztec.relayer.state',
  description: 'State of the relayer: 1 for its current state and 0 for the others',
  valueType: ValueType.INT,
};
export const RELAYER_INFO: MetricDefinition = {
  name: 'aztec.relayer.info',
  description: 'Always 1. Its attributes say what the relayer does and for which rollup version',
  valueType: ValueType.INT,
};
export const RELAYER_EXPORTED_AT: MetricDefinition = {
  name: 'aztec.relayer.exported_at',
  description: 'Unix time at which the node read these metrics, to know if they are old',
  unit: 's',
  valueType: ValueType.DOUBLE,
};
export const RELAYER_ACCOUNTING_AS_OF: MetricDefinition = {
  name: 'aztec.relayer.accounting.as_of',
  description: 'Unix time of the last final L1 block in the accounting of the relayer, at which its windows end',
  unit: 's',
  valueType: ValueType.INT,
};
export const RELAYER_WINDOW_COMPLETE: MetricDefinition = {
  name: 'aztec.relayer.window.complete',
  description: '1 if the relayer knows all that it earned and paid in a window, 0 if something can be missing',
  valueType: ValueType.INT,
};
export const RELAYER_WINDOW_EARNED_AZTEC: MetricDefinition = {
  name: 'aztec.relayer.window.earned_aztec',
  description: 'AZTEC that the relay vault said in a window that it owes to the operator, by what it is for',
  valueType: ValueType.DOUBLE,
};
export const RELAYER_WINDOW_EARNED_ETH: MetricDefinition = {
  name: 'aztec.relayer.window.earned',
  description:
    'The same in ETH, each amount at the price that the rollup had in its L1 block. Without the refunds of Flashbots, ' +
    'which go to the payee in ETH',
  unit: 'eth',
  valueType: ValueType.DOUBLE,
};
export const RELAYER_WINDOW_COLLECTED_AZTEC: MetricDefinition = {
  name: 'aztec.relayer.window.collected_aztec',
  description:
    'AZTEC that the relay vault paid in a window to collections of the operator, who earned it then or before. The ' +
    'settlements pay the executions at once, so those are not here',
  valueType: ValueType.DOUBLE,
};
export const RELAYER_WINDOW_COLLECTED_ETH: MetricDefinition = {
  name: 'aztec.relayer.window.collected',
  description: 'The same in ETH, each amount at the price that the rollup had in its L1 block',
  unit: 'eth',
  valueType: ValueType.DOUBLE,
};
export const RELAYER_WINDOW_FEES: MetricDefinition = {
  name: 'aztec.relayer.window.fees',
  description:
    'ETH that the transactions of the relayer and the proofs of the node paid in L1 fees in a window, before any refund ' +
    'of Flashbots',
  unit: 'eth',
  valueType: ValueType.DOUBLE,
};
export const RELAYER_WINDOW_UNPAID: MetricDefinition = {
  name: 'aztec.relayer.window.unpaid',
  description: 'ETH of the fees that went to executions that turned out in a window to be impossible to get paid for',
  unit: 'eth',
  valueType: ValueType.DOUBLE,
};
export const RELAYER_WINDOW_UNPAID_COUNT: MetricDefinition = {
  name: 'aztec.relayer.window.unpaid_count',
  description: 'Executions that turned out in a window to be impossible to get paid for',
  valueType: ValueType.INT,
};
export const RELAYER_ETH_PER_AZTEC: MetricDefinition = {
  name: 'aztec.relayer.eth_per_aztec',
  description: 'ETH for one AZTEC on the last L1 block, at the price that the rollup has',
  valueType: ValueType.DOUBLE,
};
export const RELAYER_NEXT_BASE_FEE: MetricDefinition = {
  name: 'aztec.relayer.next_base_fee',
  description: 'Base fee of the next L1 block, per gas',
  unit: 'wei',
  valueType: ValueType.DOUBLE,
};
export const RELAYER_LOW_BASE_FEE: MetricDefinition = {
  name: 'aztec.relayer.low_base_fee',
  description:
    'Base fee that only the cheapest 10% of the L1 blocks of the last day were below, per gas. The relayer waits for ' +
    'one as low to settle and collect',
  unit: 'wei',
  valueType: ValueType.DOUBLE,
};
export const RELAYER_REQUEST_FOUND_COUNT: MetricDefinition = {
  name: 'aztec.relayer.request.found_count',
  description: 'Relay requests found in L2 blocks. Counts a request again if another block includes it after a reorg',
  valueType: ValueType.INT,
};
export const RELAYER_REQUEST_WITHOUT_PAYLOAD_COUNT: MetricDefinition = {
  name: 'aztec.relayer.request.without_payload_count',
  description: 'Relay requests that this node cannot execute because it does not have a valid payload, by reason',
  valueType: ValueType.INT,
};
export const RELAYER_REQUEST_REJECTED_COUNT: MetricDefinition = {
  name: 'aztec.relayer.request.rejected_count',
  description: 'Request events of the relay ledger that do not match a payment message, by reason',
  valueType: ValueType.INT,
};
export const RELAYER_REQUEST_STORE_COUNT: MetricDefinition = {
  name: 'aztec.relayer.request.store_count',
  description: 'Relay requests in the store of the relayer',
  valueType: ValueType.INT,
};
export const RELAYER_REQUEST_STORE_PAYLOAD_SIZE: MetricDefinition = {
  name: 'aztec.relayer.request.store_payload_size',
  description: 'Size of the payloads in the store of the relayer',
  unit: 'By',
  valueType: ValueType.INT,
};
export const RELAYER_REQUEST_STORE_RETAINED_RATIO: MetricDefinition = {
  name: 'aztec.relayer.request.store_retained_ratio',
  description:
    'Share of the store of the relayer that has requests to settle, from 0 to 1. It takes no new executions from 1 on',
  valueType: ValueType.DOUBLE,
};
export const RELAYER_OUTBOUND_REQUEST_COUNT: MetricDefinition = {
  name: 'aztec.relayer.outbound.request_count',
  description: 'Requests of the relayer to the servers of apps, by result',
  valueType: ValueType.INT,
};
export const RELAYER_LOOKUP_AT_PROOF_COUNT: MetricDefinition = {
  name: 'aztec.relayer.lookup.at_proof_count',
  description:
    'Relay requests that waited for a proof and need arguments that can be looked up before it, by how that lookup was ' +
    'when the relayer first looked at them after the proof: ready, running or missing',
  valueType: ValueType.INT,
};
export const RELAYER_EXIT_PLAN_COUNT: MetricDefinition = {
  name: 'aztec.relayer.exit_plan.count',
  description:
    'Proofs that the relayer was asked for an exit for, to go in the same private bundle, by result: signed, none or failed',
  valueType: ValueType.INT,
};
export const RELAYER_EXIT_PLAN_SIMULATED_COUNT: MetricDefinition = {
  name: 'aztec.relayer.exit_plan.simulated_count',
  description:
    'Exits in the last simulation of a bundle, after its proof, by whether they passed it: passed or dropped',
  valueType: ValueType.INT,
};
export const RELAYER_EXIT_PLAN_FREE_PLACE_COUNT: MetricDefinition = {
  name: 'aztec.relayer.exit_plan.free_place_count',
  description:
    'Times that an exit failed in the simulation after a proof while another one that could go had no room or no account',
  valueType: ValueType.INT,
};
export const RELAYER_EXIT_PLAN_FORGONE_PROFIT: MetricDefinition = {
  name: 'aztec.relayer.exit_plan.forgone_profit',
  description:
    'Most that the exits without room or account would have earned in the places of those that failed in the simulation, ' +
    'by the estimate from before it',
  unit: 'eth',
  valueType: ValueType.DOUBLE,
};
export const RELAYER_EXIT_PLAN_TIME_LEFT: MetricDefinition = {
  name: 'aztec.relayer.exit_plan.time_left',
  description:
    'Time that is left until the slot of the L1 block of a proof when the relayer starts to prepare its exits. The rest ' +
    'of an L1 slot is how old the last block is by then',
  unit: 'ms',
  valueType: ValueType.INT,
};
export const RELAYER_PROOF_WAIT: MetricDefinition = {
  name: 'aztec.relayer.proof.wait',
  description:
    'L1 blocks between the checkpoint with what an execution of the relayer needed and the first proof that covers it',
  unit: 'blocks',
  valueType: ValueType.INT,
};
export const RELAYER_EXECUTION_PROOF_DELAY: MetricDefinition = {
  name: 'aztec.relayer.execution.proof_delay',
  description: 'L1 blocks between a proof and the execution of the relayer that needed it, or 0 if they share a block',
  unit: 'blocks',
  valueType: ValueType.INT,
};
export const RELAYER_EXECUTION_QUEUE_COUNT: MetricDefinition = {
  name: 'aztec.relayer.execution.queue_count',
  description: 'Relay requests that the relayer may still execute, including those that wait for something',
  valueType: ValueType.INT,
};
export const RELAYER_EXECUTION_REJECTED_COUNT: MetricDefinition = {
  name: 'aztec.relayer.execution.rejected_count',
  description: 'Times that the relayer looked at a relay request and could not execute it then, by reason',
  valueType: ValueType.INT,
};
export const RELAYER_EXECUTION_SENT_COUNT: MetricDefinition = {
  name: 'aztec.relayer.execution.sent_count',
  description:
    'Executions that the relayer signed and sent, by what the endpoint answered: accepted, refused or unknown',
  valueType: ValueType.INT,
};
export const RELAYER_EXECUTION_OUTCOME_COUNT: MetricDefinition = {
  name: 'aztec.relayer.execution.outcome_count',
  description:
    'Executions whose outcome is final: included, reverted, lost to someone else who executed the request first, or ' +
    'missed because another transaction used the nonce',
  valueType: ValueType.INT,
};
export const RELAYER_EXECUTION_COST: MetricDefinition = {
  name: 'aztec.relayer.execution.cost',
  description: 'ETH paid in fees by executions whose outcome is final, by outcome',
  unit: 'eth',
  valueType: ValueType.DOUBLE,
};
export const RELAYER_EXECUTION_INCOME: MetricDefinition = {
  name: 'aztec.relayer.execution.income',
  description:
    'Value in ETH of what the vault owes for executions in final blocks, at the price when the relayer saw them as ' +
    'final. A projection: not paid until the requests are proven and settled',
  unit: 'eth',
  valueType: ValueType.DOUBLE,
};
export const RELAYER_IN_FLIGHT_ENABLED: MetricDefinition = {
  name: 'aztec.relayer.in_flight.enabled',
  description: 'Whether the relayer limits what is committed to executions and partial proofs at once (1), or not (0)',
  valueType: ValueType.INT,
};
export const RELAYER_IN_FLIGHT_COMMITTED: MetricDefinition = {
  name: 'aztec.relayer.in_flight.committed',
  description:
    'ETH that is committed to executions and partial proofs: the most that each can cost until it is mined, and then, for ' +
    'an execution, what it did cost until its request is proven on L1. Can be over the limit after an L1 reorg, or if the ' +
    'limit was lowered',
  unit: 'eth',
  valueType: ValueType.DOUBLE,
};
export const RELAYER_IN_FLIGHT_LIMIT: MetricDefinition = {
  name: 'aztec.relayer.in_flight.limit',
  description: 'Most ETH that can be committed to executions and partial proofs at once. Absent if there is no limit',
  unit: 'eth',
  valueType: ValueType.DOUBLE,
};
export const RELAYER_IN_FLIGHT_AVAILABLE: MetricDefinition = {
  name: 'aztec.relayer.in_flight.available',
  description: 'ETH that can still be committed to executions and partial proofs. Absent if there is no limit',
  unit: 'eth',
  valueType: ValueType.DOUBLE,
};
export const RELAYER_IN_FLIGHT_OLDEST_AGE: MetricDefinition = {
  name: 'aztec.relayer.in_flight.oldest_age',
  description: 'Time since the relayer first reserved the oldest amount that is still committed, or 0 if there is none',
  unit: 's',
  valueType: ValueType.DOUBLE,
};
export const RELAYER_IN_FLIGHT_BLOCKED_COUNT: MetricDefinition = {
  name: 'aztec.relayer.in_flight.blocked_count',
  description: 'Times that an execution did not fit in what the relayer can have in flight, also those for bundles',
  valueType: ValueType.INT,
};
export const RELAYER_IN_FLIGHT_RELEASED_COUNT: MetricDefinition = {
  name: 'aztec.relayer.in_flight.released_count',
  description:
    'Reservations for executions that stopped counting, by reason: proven, unsigned, displaced by another transaction ' +
    'with the nonce, or impossible to include in L2. Counts again those that an L1 reorg brings back',
  valueType: ValueType.INT,
};
export const RELAYER_SNAPSHOT_VALID: MetricDefinition = {
  name: 'aztec.relayer.snapshot_valid',
  description:
    'Whether the metrics of the relayer from a source are up to date (1), or old or not known (0). The sources are the ' +
    'L1 head, the history of the L1 base fee, what the relayer is owed, and what it has in flight',
  valueType: ValueType.INT,
};
export const RELAYER_SETTLEMENT_IS_DONE: MetricDefinition = {
  name: 'aztec.relayer.settlement.is_done',
  description:
    'Whether nothing is owed to the relayer for the relay requests that it knows, as of the last L1 block (1), or ' +
    'something may be, or it could not find out (0)',
  valueType: ValueType.INT,
};
export const RELAYER_SETTLEMENT_OPEN_COUNT: MetricDefinition = {
  name: 'aztec.relayer.settlement.open_count',
  description:
    'Relay requests that may still owe something to the relayer, whether or not it can settle them now. They count ' +
    'until their settlement is final on L1',
  valueType: ValueType.INT,
};
export const RELAYER_SETTLEMENT_PENDING_COUNT: MetricDefinition = {
  name: 'aztec.relayer.settlement.pending_count',
  description: 'Relay requests that the relayer could settle now to get paid',
  valueType: ValueType.INT,
};
export const RELAYER_SETTLEMENT_OWED: MetricDefinition = {
  name: 'aztec.relayer.settlement.owed',
  description:
    'Value in ETH at current prices of what the vault owes to the relayer: for requests that can be settled, or as a ' +
    'balance to collect',
  unit: 'eth',
  valueType: ValueType.DOUBLE,
};
export const RELAYER_SETTLEMENT_OLDEST_AGE: MetricDefinition = {
  name: 'aztec.relayer.settlement.oldest_age',
  description:
    'Time since the L2 block of the oldest relay request that may still owe something to the relayer, or 0 if none',
  unit: 's',
  valueType: ValueType.INT,
};
export const RELAYER_SETTLEMENT_OUTCOME_COUNT: MetricDefinition = {
  name: 'aztec.relayer.settlement.outcome_count',
  description:
    'Transactions of the relayer to the vault whose outcome is final, by what they do and by outcome: included, ' +
    'reverted, or missed because another transaction used the nonce',
  valueType: ValueType.INT,
};
export const RELAYER_SETTLEMENT_COST: MetricDefinition = {
  name: 'aztec.relayer.settlement.cost',
  description: 'ETH paid in fees by transactions of the relayer to the vault whose outcome is final, by what they do',
  unit: 'eth',
  valueType: ValueType.DOUBLE,
};
export const RELAYER_SETTLEMENT_READY: MetricDefinition = {
  name: 'aztec.relayer.settlement.ready_aztec',
  description:
    'AZTEC that the vault would pay to the operator for the relay requests that it can settle now, at any cost. Without ' +
    'the tips of settlement.tip_count',
  valueType: ValueType.DOUBLE,
};
export const RELAYER_SETTLEMENT_CLAIMABLE: MetricDefinition = {
  name: 'aztec.relayer.settlement.claimable_aztec',
  description: 'AZTEC that the vault has as balances of the payees and provers of the operator, to collect',
  valueType: ValueType.DOUBLE,
};
export const RELAYER_SETTLEMENT_COLLECTIBLE_AGE: MetricDefinition = {
  name: 'aztec.relayer.settlement.collectible_age',
  description: 'Time for which the vault has had the oldest of those balances, or 0 if there is none',
  unit: 's',
  valueType: ValueType.INT,
};
export const RELAYER_SETTLEMENT_TIP_COUNT: MetricDefinition = {
  name: 'aztec.relayer.settlement.tip_count',
  description:
    'Latency tips whose amount is not in the other metrics, by status: those that a prover of the operator may win, until ' +
    'a final L1 block says who did (awaiting_finality)',
  valueType: ValueType.INT,
};
export const RELAYER_SETTLEMENT_MAX_GAS_PRICE: MetricDefinition = {
  name: 'aztec.relayer.settlement.max_gas_price',
  description: 'Most that the relayer pays per gas to settle and collect, with the priority fee',
  unit: 'wei',
  valueType: ValueType.DOUBLE,
};
export const RELAYER_SETTLEMENT_DEFERRED_COUNT: MetricDefinition = {
  name: 'aztec.relayer.settlement.deferred_count',
  description:
    'Times that the relayer could not start a transaction to the vault, by what it does and by reason: the base fee is not ' +
    'low, gas is too expensive, or it waits for an account or for its last transaction',
  valueType: ValueType.INT,
};
export const RELAYER_PROOF_RECORDING_COUNT: MetricDefinition = {
  name: 'aztec.relayer.proof_recording_count',
  description:
    'Proofs of the node that L1 accepted, by whether the vault got them for the latency tips: forwarded, failed if it did ' +
    'not record them, or bypassed if they went to another contract',
  valueType: ValueType.INT,
};
export const RELAYER_PARTIAL_PROOF_STARTED_COUNT: MetricDefinition = {
  name: 'aztec.relayer.partial_proof.started_count',
  description:
    'Proofs of part of an epoch that the relayer asked the prover for, by reason: latency tips paid for them, or they ' +
    'needed exits too',
  valueType: ValueType.INT,
};
export const RELAYER_PARTIAL_PROOF_ENDED_COUNT: MetricDefinition = {
  name: 'aztec.relayer.partial_proof.ended_count',
  description:
    'Proofs of part of an epoch that the relayer asked for and that are over, by outcome: published, ' +
    'unprofitable if it was given up because it did not pay, superseded, replaced or failed. The reason says if they ' +
    'needed exits to pay',
  valueType: ValueType.INT,
};
export const RELAYER_PARTIAL_PROOF_EXPECTED_INCOME: MetricDefinition = {
  name: 'aztec.relayer.partial_proof.expected_income',
  description:
    'Value in ETH of the latency tips that the published proofs of part of an epoch were sent for. A projection: the ' +
    'prover may not win them. For those that needed exits, it does not have what the exits earned',
  unit: 'eth',
  valueType: ValueType.DOUBLE,
};
export const RELAYER_PROOF_EXIT_FOUND_COUNT: MetricDefinition = {
  name: 'aztec.relayer.proof_exit.found_count',
  description:
    'Relay requests that another proof of part of an epoch would make possible, by whether they would expire before the ' +
    'proof of their epoch. Only if the relayer measures them',
  valueType: ValueType.INT,
};
export const RELAYER_PROOF_EXIT_ENDED_COUNT: MetricDefinition = {
  name: 'aztec.relayer.proof_exit.ended_count',
  description: 'The same ones, once L1 shows what became of them without that proof',
  valueType: ValueType.INT,
};
export const RELAYER_PROOF_EXIT_ENDED_VALUE: MetricDefinition = {
  name: 'aztec.relayer.proof_exit.ended_value',
  description: 'What those were worth to the relayer when it found them, in ETH',
  unit: 'eth',
  valueType: ValueType.DOUBLE,
};
export const RELAYER_PROOF_EXIT_PROOF_COUNT: MetricDefinition = {
  name: 'aztec.relayer.proof_exit.proof_count',
  description:
    'Proofs of part of an epoch that would start if exits could pay for them, with all the exits and with only those ' +
    'that would expire',
  valueType: ValueType.INT,
};
export const RELAYER_ACCOUNT_FREE_COUNT: MetricDefinition = {
  name: 'aztec.relayer.account.free_count',
  description: 'L1 accounts of the relayer that can sign a transaction now, whether or not they can afford it',
  valueType: ValueType.INT,
};
export const RELAYER_ACCOUNT_UNRESOLVED_AGE: MetricDefinition = {
  name: 'aztec.relayer.account.unresolved_age',
  description:
    'L1 blocks since the target of the oldest transaction of the relayer that was not mined and whose nonce is unused, ' +
    'or 0 if there is none',
  unit: 'blocks',
  valueType: ValueType.INT,
};
