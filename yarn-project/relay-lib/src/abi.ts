import { parseAbi } from 'viem';

/** Interface of the L1 contract that executes relay requests. */
export const RELAY_EXECUTOR_ABI = parseAbi([
  'struct RelayRequest { bytes32 app; bytes32 salt; bytes32 payloadHash; uint256 a; uint256 b; }',
  'struct RelayCall { RelayRequest request; bytes32 descriptor; bytes32 messageDigest; bytes32 handlerDataHash; bytes fixedArgs; bytes packedWitnesses; bytes relayerResolvedArgs; bytes requestWitness; }',
  'event CallExecuted(bytes32 indexed requestId, bytes32 indexed app, address submitter, address indexed payee, uint32 reimbursableGas, uint96 gasPayment)',
  'error TargetCallFailed(bytes revertData)',
  'function execute(RelayCall relayCall, address payee) external',
  'function getReceipt(bytes32 requestId) external view returns (address payee, uint96 gasPayment)',
]);

/** What the L1 executor is deployed for, and how much gas it needs. */
export const RELAY_EXECUTOR_METADATA_ABI = parseAbi([
  'function AUTHORITY_ID() external view returns (uint16)',
  'function DOMAIN() external view returns (bytes32)',
  'function ROLLUP() external view returns (address)',
  'function VAULT() external view returns (address)',
  'function getMaxOverheadGas(uint32 maxArgsLen, uint32 fixedArgsLength, uint8 flags, uint8 messageCount) external pure returns (uint32)',
]);

/** Interface of the L1 contract that holds the funds of relay requests, settles them, and pays withdrawals. */
export const RELAY_VAULT_ABI = parseAbi([
  'struct RelayRequest { bytes32 app; bytes32 salt; bytes32 payloadHash; uint256 a; uint256 b; }',
  'struct OutboxWitness { uint256 epoch; uint256 numCheckpointsInEpoch; uint256 leafIndex; bytes32[] path; }',
  'struct Settlement { RelayRequest request; OutboxWitness paymentWitness; }',
  'event CreditSent(bytes32 indexed app, address indexed depositor, bytes32 indexed messageHash, uint128 amount, uint256 messageIndex)',
  'event RequestSettled(bytes32 indexed requestId, bytes32 indexed app, address indexed payee, uint96 gasPayment, uint80 netRelayTip, uint128 sponsorCredit)',
  'event LatencyTipAccrued(bytes32 indexed requestId, address indexed prover, uint80 netTip)',
  'event ProtocolFeeAccrued(bytes32 indexed requestId, uint8 indexed kind, address indexed recipient, uint80 amount)',
  'event Collected(address indexed beneficiary, uint256 amount)',
  'event WithdrawalFinalized(bytes32 indexed withdrawalId, bytes32 indexed app, address indexed recipient, uint128 amount)',
  'event ExecutionAuthorityRegistered(uint16 indexed id, address indexed executor)',
  'event FeePolicyScheduled(uint40 indexed effectiveAt, uint16 bps, address indexed recipient)',
  'event ProofObserved(uint256 indexed epoch, uint256 firstNewCheckpoint, uint256 lastNewCheckpoint, uint40 observedAt)',
  'function deposit(bytes32 app, uint256 amount) external',
  'function pushCredits(bytes32 app) external',
  'function settle(Settlement[] items) external',
  'function collect(address beneficiary) external',
  'function finalizeWithdrawal(bytes32 app, bytes32 salt, uint128 amount, address recipient, OutboxWitness[] witnesses) external',
  'function recordProvenCheckpoint() external',
  'function recordProvenCheckpoint(uint8 checkpointCount) external',
  'function registerExecutionAuthority(uint16 id, address executor) external',
  'function scheduleFeePolicy(uint40 effectiveAt, uint16 bps, address recipient) external',
  'function pendingCredits(bytes32 app) external view returns (uint256)',
  'function claimable(address beneficiary) external view returns (uint256)',
  'function getExecutionAuthority(uint16 id) external view returns (address)',
  'function getFeePolicy(uint40 deadline) external view returns (uint40 effectiveAt, uint16 bps, address recipient)',
  'function getProofObservation(uint256 epoch, uint256 index) external view returns (uint256 checkpointNumber, uint40 observedAt)',
  'function ROLLUP() external view returns (address)',
  'function VERSION() external view returns (uint256)',
  'function LEDGER() external view returns (bytes32)',
  'function INBOX() external view returns (address)',
  'function OUTBOX() external view returns (address)',
  'function AZTEC() external view returns (address)',
  'function GOVERNANCE() external view returns (address)',
]);

/**
 * Interface of the L1 contract that submits a proof and records it in the vault. It also has `submitEpochRootProof`, which
 * is the same as the one of the rollup, and `submitEpochRootProofGuarded`, which is in `GUARDED_PROOF_ABI`.
 */
export const RELAY_PROOF_FORWARDER_ABI = parseAbi([
  'error RelayProofForwarder__NotEnoughGas(uint256 available, uint256 reserved)',
  'error RelayProofForwarder__InvalidRange(uint256 start, uint256 end)',
  'error RelayProofForwarder__InvalidMinimum(uint256 minimumNew, uint256 start, uint256 end)',
  'error RelayProofForwarder__NotNextToProven(uint256 start, uint256 proven)',
  'error RelayProofForwarder__TooFewNewCheckpoints(uint256 added, uint256 minimumNew)',
  'event ProofNotRecorded(uint256 indexed start, uint256 indexed end)',
  'function ROLLUP() external view returns (address)',
  'function VAULT() external view returns (address)',
]);

/** Interface of the L1 contract through which requests withdraw from Oxide. */
export const OXIDE_ADAPTER_ABI = parseAbi([
  'struct WithdrawalInitiation { address portal; address executor; uint128 amount; uint128 proverTip; bytes32 randomness; bytes32 signatureR; bytes32 signatureS; bytes userPayload; bytes relayerPayload; }',
  'struct OutboxWitness { uint256 epoch; uint256 numCheckpointsInEpoch; uint256 leafIndex; bytes32[] path; }',
  'struct RelayInputs { OutboxWitness[] witnesses; bytes relayerResolvedArgs; }',
  'function withdraw(WithdrawalInitiation initiation, RelayInputs inputs) external',
]);

/** The two kinds of tip in the vault's `ProtocolFeeAccrued` event. */
export enum RelayTipKind {
  RELAY = 0,
  LATENCY = 1,
}

/** Interface of the L1 contracts that resolve the arguments of requests of type `L1_RESOLVER`. */
export const RELAY_RESOLVER_ABI = parseAbi([
  'struct ExecutionPayload { uint32 payloadType; address target; uint32 selector; uint8 flags; bytes fixedArgs; bytes32[] messageHashes; bytes handlerData; }',
  'struct OutboxWitness { uint256 epoch; uint256 numCheckpointsInEpoch; uint256 leafIndex; bytes32[] path; }',
  'struct L2TxRef { bytes32 txHash; uint32 txIndexInBlock; bytes32 blockHash; uint32 blockNumber; uint32 checkpointNumber; uint64 slot; uint64 epoch; }',
  'struct RelayContext { bytes32 relayRequestId; bytes32 app; bytes32 salt; uint40 deadline; uint32 maxArgsLen; uint256 l1ChainId; address rollup; uint32 rollupVersion; address executor; L2TxRef requestTx; }',
  'struct ResolvedMessage { L2TxRef sourceTx; uint8 messageIndexInTx; OutboxWitness witness; }',
  'function resolveRelayRequestExtraArgs(ExecutionPayload payload, RelayContext context, ResolvedMessage[] messages) external view returns (bytes relayerResolvedArgs)',
]);
