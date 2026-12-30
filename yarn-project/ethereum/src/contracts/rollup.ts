import { ErrorsAbi } from '@aztec-foundation/l1-artifacts/ErrorsAbi';
import { EscapeHatchAbi } from '@aztec-foundation/l1-artifacts/EscapeHatchAbi';
import { RollupAbi } from '@aztec-foundation/l1-artifacts/RollupAbi';
import { RollupStorage } from '@aztec-foundation/l1-artifacts/RollupStorage';

import { maxBigint, minBigint } from '@aztec-labs/foundation/bigint';
import { CheckpointNumber, EpochNumber, SlotNumber } from '@aztec-labs/foundation/branded-types';
import { Buffer32 } from '@aztec-labs/foundation/buffer';
import { times } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { memoize } from '@aztec-labs/foundation/decorators';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { Signature, type ViemSignature } from '@aztec-labs/foundation/eth-signature';
import { createLogger } from '@aztec-labs/foundation/log';
import { bufferToHex } from '@aztec-labs/foundation/string';
import { getErrorCause } from '@aztec-labs/foundation/types';
import { Buffer } from 'buffer';
import chunk from 'lodash.chunk';
import {
  type Abi,
  type AbiParameter,
  type Account,
  BaseError,
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
  type GetContractReturnType,
  type Hex,
  type Log,
  RpcRequestError,
  type StateOverride,
  type TransactionReceipt,
  type TypedDataDefinition,
  type WatchContractEventReturnType,
  decodeErrorResult,
  decodeFunctionResult,
  encodeAbiParameters,
  encodeFunctionData,
  getContract,
  hexToBigInt,
  keccak256,
  maxUint256,
  parseEventLogs,
  recoverTypedDataAddress,
} from 'viem';

import { getPublicClient } from '../client.js';
import type { DeployAztecL1ContractsReturnType } from '../deploy_aztec_l1_contracts.js';
import type { L1ContractAddresses } from '../l1_contract_addresses.js';
import type { L1ReaderConfig } from '../l1_reader.js';
import type { L1TxRequest, L1TxUtils, ReadOnlyL1TxUtils } from '../l1_tx_utils/index.js';
import type { ViemClient } from '../types.js';
import { formatViemError, mergeAbis } from '../utils.js';
import type { ViemCommitteeAttestations } from './committee_attestations.js';
import { GSEContract } from './gse.js';
import type { L1EventLog } from './log.js';
import { pinnedMulticallParams, readInChunks } from './multicall.js';
import {
  type RollupRead,
  type RollupReadOutcome,
  type RollupReadOutcomes,
  getReadValue,
  rollupReads,
  toAttesterView,
  toCheckpointLog,
} from './rollup_reads.js';
import { SlasherContract } from './slasher_contract.js';
import { SlashingProposerContract } from './slashing_proposer.js';
import { checkBlockTag } from './utils.js';
import { type WatchContractEventOptions, watchContractEvent } from './watch_event.js';

export { type ViemCommitteeAttestations, ViemCommitteeAttestationsSchema } from './committee_attestations.js';

export type ViemCommitteeAttestation = {
  addr: `0x${string}`;
  signature: ViemSignature;
};

/**
 * ABI definition of the `CommitteeAttestations` struct, read off the `propose` function's `_attestations`
 * parameter so it tracks the deployed ABI rather than a hand-written copy.
 */
export function getCommitteeAttestationsStructDef(): AbiParameter {
  const proposeFunction = RollupAbi.find(item => item.type === 'function' && item.name === 'propose');
  if (!proposeFunction || proposeFunction.type !== 'function') {
    throw new Error('propose function not found in RollupAbi');
  }

  const attestationsParam = proposeFunction.inputs.find(param => param.name === '_attestations');
  if (!attestationsParam) {
    throw new Error('_attestations parameter not found in propose function');
  }
  if (attestationsParam.type !== 'tuple') {
    throw new Error(`Expected _attestations parameter to be a tuple, got ${attestationsParam.type}`);
  }

  return attestationsParam;
}

/**
 * Computes the `attestationsHash` the rollup stores at propose time and re-checks when an epoch proof or an
 * invalidation is submitted. The hash covers the packed tuple byte for byte, including bitmap bits past the
 * committee size that no L1 or node-side decoder reads, so it can only be computed from the exact bytes that
 * were posted — never from a tuple re-derived out of decoded attestations.
 */
export function computeAttestationsHash(attestations: ViemCommitteeAttestations): Hex {
  return keccak256(encodeAbiParameters([getCommitteeAttestationsStructDef()], [attestations]));
}

export type L1RollupContractAddresses = Pick<
  L1ContractAddresses,
  | 'rollupAddress'
  | 'inboxAddress'
  | 'outboxAddress'
  | 'feeJuicePortalAddress'
  | 'feeJuiceAddress'
  | 'stakingAssetAddress'
  | 'rewardDistributorAddress'
  | 'gseAddress'
>;

export type EpochProofPublicInputArgs = {
  previousArchive: `0x${string}`;
  endArchive: `0x${string}`;
  outHash: `0x${string}`;
  /** Inbox rolling hash before the epoch's first checkpoint's messages. */
  previousInboxRollingHash: `0x${string}`;
  /** Inbox rolling hash after the epoch's last checkpoint's messages. */
  endInboxRollingHash: `0x${string}`;
  proverId: `0x${string}`;
};

export type ViemHeader = {
  lastArchiveRoot: `0x${string}`;
  blockHeadersHash: `0x${string}`;
  blobsHash: `0x${string}`;
  inboxRollingHash: `0x${string}`;
  outHash: `0x${string}`;
  slotNumber: bigint;
  timestamp: bigint;
  coinbase: `0x${string}`;
  feeRecipient: `0x${string}`;
  gasFees: ViemGasFees;
  totalManaUsed: bigint;
  accumulatedFees: bigint;
};

export type ViemGasFees = {
  feePerDaGas: bigint;
  feePerL2Gas: bigint;
};

/** Inputs of the Rollup's integrated header and Inbox preflight, mirroring the contract's `CheckpointPreflightArgs`. */
export type CheckpointPreflightArgs = {
  header: ViemHeader;
  attestations: ViemCommitteeAttestations;
  signers: `0x${string}`[];
  attestationsAndSignersSignature: ViemSignature;
  digest: `0x${string}`;
  blobsHash: `0x${string}`;
  flags: { ignoreDA: boolean };
  /** Cumulative Inbox message count the checkpoint consumed up to; must be a live bucket boundary. */
  expectedTotal: bigint;
  /** Checkpoint number the header was built on; the call derives the real parent and rejects any other. */
  expectedParentCheckpointNumber: bigint;
};

/**
 * Status of a validator/attester in the staking system.
 * Matches the Status enum in StakingLib.sol
 */
export enum AttesterStatus {
  NONE = 0,
  VALIDATING = 1,
  ZOMBIE = 2,
  EXITING = 3,
}

/**
 * Fee header data for a checkpoint
 */
export type FeeHeader = {
  excessMana: bigint;
  manaUsed: bigint;
  ethPerFeeAsset: bigint;
  protocolFee: bigint;
  proverCost: bigint;
};

/**
 * Checkpoint log data returned from the rollup contract
 */
export type CheckpointLog = {
  archive: Fr;
  headerHash: Buffer32;
  blobCommitmentsHash: Buffer32;
  attestationsHash: Buffer32;
  payloadDigest: Buffer32;
  slotNumber: SlotNumber;
  feeHeader: FeeHeader;
};

/**
 * L1 fee data (base fee and blob fee)
 */
export type L1FeeData = {
  baseFee: bigint;
  blobFee: bigint;
};

/**
 * The L1 block a read is pinned to. A block hash takes precedence over a number, and a read pinned to a hash fails
 * when that block is no longer canonical, so values read at one hash all describe the same chain.
 */
export type L1ReadPin = { blockNumber?: bigint; blockHash?: Hex };

/** Turns a {@link L1ReadPin} into viem's block parameters, checking a number pin against the node's history. */
async function toBlockParams(pin: L1ReadPin | undefined, client: ViemClient) {
  if (pin?.blockHash !== undefined) {
    return { blockHash: pin.blockHash, requireCanonical: true };
  }
  await checkBlockTag(pin?.blockNumber, client);
  return { blockNumber: pin?.blockNumber };
}

/**
 * Field offsets within the CompressedTempCheckpointLog struct in Solidity storage. The `SlotNumber`
 * word also packs the inbox consumption counts, which Solidity places in the same slot.
 */
export enum TempCheckpointLogField {
  HeaderHash = 0,
  BlobCommitmentsHash = 1,
  OutHash = 2,
  AttestationsHash = 3,
  PayloadDigest = 4,
  SlotNumber = 5,
  FeeHeader = 6,
  InboxRollingHash = 7,
}

/**
 * Field-level override input for `tempCheckpointLogs[checkpointNumber]`. Covers the fields the
 * `propose()` path actually reads back. `payloadDigest` is `Buffer32` because it carries an
 * arbitrary `bytes32` value rather than a BN254 scalar. `slotNumber` carries the uint32 portion
 * of the on-chain `CompressedSlot`.
 *
 * `slotNumber`, `inboxMsgTotal` and `inboxConsumedBucket` share a single storage word, so supplying
 * any one of them rewrites all three; the ones left out land as zero.
 */
export type TempCheckpointLogOverrideFields = {
  headerHash?: Fr;
  outHash?: Fr;
  payloadDigest?: Buffer32;
  slotNumber?: SlotNumber;
  /** Cumulative Inbox message count consumed as of this checkpoint. */
  inboxMsgTotal?: bigint;
  /** Inbox bucket sequence number this checkpoint's rolling hash corresponds to. */
  inboxConsumedBucket?: bigint;
  feeHeader?: FeeHeader;
};

/** Components of the minimum fee per mana, as returned by the L1 rollup contract. */
export type ManaMinFeeComponents = {
  sequencerCost: bigint;
  proverCost: bigint;
  protocolFee: bigint;
  congestionMultiplier: bigint;
};

/**
 * Reward configuration for the rollup
 */
export type RewardConfig = {
  rewardDistributor: EthAddress;
  sequencerBps: bigint;
  booster: EthAddress;
  checkpointReward: bigint;
};

/** Current attester-exit capacity. All durations are in seconds and counts are positions, not token amounts. */
export type AttesterExitLimitState = {
  window: bigint;
  validatorCount: bigint;
  committeeSize: bigint;
  used: bigint;
  /** Limit after one proposed removal; allowance minus used is not a guaranteed batch size. */
  allowance: bigint;
  /** Rollup-wide capacity only; the transaction still checks the caller and position. */
  canExit: boolean;
};

/** An attester-signed authorization that anyone may relay to initiate the position's withdrawal. */
export type AttesterExitAuthorization = {
  attester: EthAddress;
  deadline: bigint;
  signature: ViemSignature;
};

/** Receipt and the unprocessed half-open range of a submitted authorization array. */
export type AttesterExitBatchResult = {
  receipt: TransactionReceipt;
  processedCount: number;
  remainingCount: number;
  remainingStartIndex: number | undefined;
  remainingEndIndexExclusive: number | undefined;
};

function toViemAttesterExitAuthorization(authorization: AttesterExitAuthorization) {
  return {
    attester: authorization.attester.toString(),
    deadline: authorization.deadline,
    signature: authorization.signature,
  };
}

/**
 * Exit information for a validator
 */
export type Exit = {
  withdrawalId: bigint;
  amount: bigint;
  exitableAt: bigint;
  recipientOrWithdrawer: EthAddress;
  isRecipient: boolean;
  exists: boolean;
};

/**
 * Attester configuration including public key and withdrawer
 */
export type AttesterConfig = {
  publicKey: {
    x: bigint;
    y: bigint;
  };
  withdrawer: EthAddress;
};

/**
 * Complete view of an attester's state
 */
export type AttesterView = {
  status: AttesterStatus;
  effectiveBalance: bigint;
  exit: Exit;
  config: AttesterConfig;
};

/** Attester views read per L1 request, at around 45k gas each. */
const ATTESTER_VIEWS_PER_CALL = 100;

/**
 * Return for a status call
 */
export type RollupStatusResponse = {
  provenCheckpointNumber: CheckpointNumber;
  provenArchive: Fr;
  pendingCheckpointNumber: CheckpointNumber;
  pendingArchive: Fr;
  archiveOfMyCheckpoint: Fr;
};

/** Arguments for the CheckpointProposed event. */
export type CheckpointProposedArgs = {
  checkpointNumber: CheckpointNumber;
  archive: Fr;
  versionedBlobHashes: Buffer[];
  /** Hash of attestations emitted in the CheckpointProposed event. */
  attestationsHash: Buffer32;
  /** Digest of the payload emitted in the CheckpointProposed event. */
  payloadDigest: Buffer32;
};

/** Log type for CheckpointProposed events. */
export type CheckpointProposedLog = L1EventLog<CheckpointProposedArgs>;

const INSUFFICIENT_VALIDATOR_SET_SIZE_ERROR = 'ValidatorSelection__InsufficientValidatorSetSize';
const EPOCH_NOT_STABLE_ERROR = 'ValidatorSelection__EpochNotStable';

/** SlasherUpdated events are rare governance operations, so their watcher polls well below the client's interval. */
const SLASHER_UPDATED_POLLING_INTERVAL_MS = 60_000;
const SECP256K1_HALF_ORDER = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;

function isValidatorSelectionError(err: unknown, errorName: string): boolean {
  return (
    getErrorCause(err, ContractFunctionRevertedError)?.data?.errorName === errorName ||
    decodeRpcRequestErrorName(err) === errorName
  );
}

/** Whether a rollup read reverted because the requested epoch's committee or seed can still change. */
export function isEpochNotStableError(err: unknown): boolean {
  return isValidatorSelectionError(err, EPOCH_NOT_STABLE_ERROR);
}

function decodeRpcRequestErrorName(err: unknown): string | undefined {
  const data = getErrorCause(err, RpcRequestError)?.data;
  if (!isHexString(data)) {
    return undefined;
  }

  try {
    return decodeErrorResult({ abi: RollupAbi, data }).errorName;
  } catch {
    return undefined;
  }
}

function isHexString(value: unknown): value is Hex {
  return typeof value === 'string' && value.startsWith('0x');
}

function requireUintFits(value: bigint, bits: number, name: string): bigint {
  if (value < 0n || value >= 1n << BigInt(bits)) {
    throw new Error(`${name} ${value} does not fit in uint${bits}`);
  }
  return value;
}

export class RollupContract {
  private readonly rollup: GetContractReturnType<typeof RollupAbi, ViemClient>;
  private readonly logger = createLogger('ethereum:rollup');

  private static cachedStfStorageSlot: Hex | undefined;
  private static cachedValidatorSelectionStorageSlot: Hex | undefined;
  private cachedEscapeHatch?: {
    address: EthAddress;
    contract: GetContractReturnType<typeof EscapeHatchAbi, ViemClient>;
  };

  static get checkBlobStorageSlot(): bigint {
    const asString = RollupStorage.find(storage => storage.label === 'checkBlob')?.slot;
    if (asString === undefined) {
      throw new Error('checkBlobStorageSlot not found');
    }
    return BigInt(asString);
  }

  static get stfStorageSlot(): Hex {
    return (RollupContract.cachedStfStorageSlot ??= keccak256(Buffer.from('aztec.stf.storage', 'utf-8')));
  }

  /** Base slot of the rollup's validator selection storage struct, whose first field maps epochs to committee commitments. */
  static get validatorSelectionStorageSlot(): Hex {
    return (RollupContract.cachedValidatorSelectionStorageSlot ??= keccak256(
      Buffer.from('aztec.validator_selection.storage', 'utf-8'),
    ));
  }

  static getFromL1ContractsValues(deployL1ContractsValues: DeployAztecL1ContractsReturnType) {
    const {
      l1Client,
      l1ContractAddresses: { rollupAddress },
    } = deployL1ContractsValues;
    return new RollupContract(l1Client, rollupAddress.toString());
  }

  static getFromConfig(config: L1ReaderConfig) {
    const client = getPublicClient(config);
    const address = config.rollupAddress.toString();
    return new RollupContract(client, address);
  }

  constructor(
    public readonly client: ViemClient,
    address: Hex | EthAddress,
  ) {
    if (address instanceof EthAddress) {
      address = address.toString();
    }
    this.rollup = getContract({ address, abi: RollupAbi, client });
  }

  async getGSE(): Promise<EthAddress> {
    return EthAddress.fromString(await this.rollup.read.getGSE());
  }

  public get address() {
    return this.rollup.address;
  }

  getContract(): GetContractReturnType<typeof RollupAbi, ViemClient> {
    return this.rollup;
  }

  public async getSlashingProposer(): Promise<SlashingProposerContract | undefined> {
    const slasher = await this.getSlasherContract();
    if (!slasher) {
      return undefined;
    }

    const proposerAddress = await slasher.getProposer();
    if (proposerAddress.isZero()) {
      return undefined;
    }

    return new SlashingProposerContract(this.client, proposerAddress);
  }

  @memoize
  getL1StartBlock(): Promise<bigint> {
    return this.rollup.read.L1_BLOCK_AT_GENESIS();
  }

  @memoize
  getL1GenesisTime(): Promise<bigint> {
    return this.rollup.read.getGenesisTime();
  }

  @memoize
  async getProofSubmissionEpochs(): Promise<number> {
    return Number(await this.rollup.read.getProofSubmissionEpochs());
  }

  @memoize
  async getEpochDuration(): Promise<number> {
    return Number(await this.rollup.read.getEpochDuration());
  }

  @memoize
  async getSlotDuration(): Promise<number> {
    return Number(await this.rollup.read.getSlotDuration());
  }

  @memoize
  async getTargetCommitteeSize(): Promise<number> {
    return Number(await this.rollup.read.getTargetCommitteeSize());
  }

  @memoize
  getEjectionThreshold(): Promise<bigint> {
    return this.rollup.read.getEjectionThreshold();
  }

  @memoize
  getLocalEjectionThreshold(): Promise<bigint> {
    return this.rollup.read.getLocalEjectionThreshold();
  }

  @memoize
  async getLagInEpochsForValidatorSet(): Promise<number> {
    return Number(await this.rollup.read.getLagInEpochsForValidatorSet());
  }

  @memoize
  async getLagInEpochsForRandao(): Promise<number> {
    return Number(await this.rollup.read.getLagInEpochsForRandao());
  }

  @memoize
  getActivationThreshold(): Promise<bigint> {
    return this.rollup.read.getActivationThreshold();
  }

  @memoize
  async getExitDelay(): Promise<number> {
    return Number(await this.rollup.read.getExitDelay());
  }

  /** Returns the mana target. Not memoized: governance can raise it. */
  async getManaTarget(options?: L1ReadPin): Promise<bigint> {
    return await this.rollup.read.getManaTarget(await toBlockParams(options, this.client));
  }

  /** Returns the proving cost per mana in ETH. Not memoized: governance can change it. */
  async getProvingCostPerMana(options?: { blockNumber?: bigint }): Promise<bigint> {
    await checkBlockTag(options?.blockNumber, this.client);
    return await this.rollup.read.getProvingCostPerManaInEth(options);
  }

  /** Returns the protocol fee margin in basis points. Not memoized: governance can change it. */
  async getProtocolFeeMargin(options?: { blockNumber?: bigint }): Promise<number> {
    await checkBlockTag(options?.blockNumber, this.client);
    return await this.rollup.read.getProtocolFeeMargin(options);
  }

  /** Returns the current recipient of the protocol fee tranche. Not memoized: governance can change it. */
  async getProtocolFeeRecipient(): Promise<EthAddress> {
    return EthAddress.fromString(await this.rollup.read.getProtocolFeeRecipient());
  }

  /** Returns the mana limit per checkpoint (twice the mana target). Not memoized: governance can raise it. */
  async getManaLimit(options?: { blockNumber?: bigint }): Promise<bigint> {
    await checkBlockTag(options?.blockNumber, this.client);
    return await this.rollup.read.getManaLimit(options);
  }

  @memoize
  getVersion(): Promise<bigint> {
    return this.rollup.read.getVersion();
  }

  @memoize
  async getGenesisArchiveTreeRoot(): Promise<Fr> {
    return Fr.fromString(await this.rollup.read.archiveAt([0n]));
  }

  @memoize
  async getVkTreeRoot(): Promise<Fr> {
    return Fr.fromString(await this.rollup.read.getVkTreeRoot());
  }

  @memoize
  async getProtocolContractsHash(): Promise<Fr> {
    return Fr.fromString(await this.rollup.read.getProtocolContractsHash());
  }

  /**
   * Returns rollup constants used for epoch queries.
   * Return type is `L1RollupConstants` which is defined in stdlib,
   * so we cant reference it until we move this contract to that package.
   */
  @memoize
  public async getRollupConstants(): Promise<{
    l1StartBlock: bigint;
    l1GenesisTime: bigint;
    slotDuration: number;
    epochDuration: number;
    proofSubmissionEpochs: number;
    targetCommitteeSize: number;
  }> {
    const [l1StartBlock, l1GenesisTime, slotDuration, epochDuration, proofSubmissionEpochs, targetCommitteeSize] =
      await Promise.all([
        this.getL1StartBlock(),
        this.getL1GenesisTime(),
        this.getSlotDuration(),
        this.getEpochDuration(),
        this.getProofSubmissionEpochs(),
        this.getTargetCommitteeSize(),
      ]);
    return {
      l1StartBlock,
      l1GenesisTime,
      slotDuration,
      epochDuration: Number(epochDuration),
      proofSubmissionEpochs: Number(proofSubmissionEpochs),
      targetCommitteeSize,
    };
  }

  async getSlasherAddress(): Promise<EthAddress> {
    return EthAddress.fromString(await this.rollup.read.getSlasher());
  }

  /**
   * Returns the configured escape hatch contract address, or zero if disabled.
   */
  async getEscapeHatchAddress(): Promise<EthAddress> {
    return EthAddress.fromString(await this.rollup.read.getEscapeHatch());
  }

  private async getEscapeHatchContract(): Promise<
    GetContractReturnType<typeof EscapeHatchAbi, ViemClient> | undefined
  > {
    const escapeHatchAddress = await this.getEscapeHatchAddress();
    if (escapeHatchAddress.isZero()) {
      return undefined;
    }

    // Cache the viem contract wrapper since it will be used frequently.
    if (!this.cachedEscapeHatch || !this.cachedEscapeHatch.address.equals(escapeHatchAddress)) {
      this.cachedEscapeHatch = {
        address: escapeHatchAddress,
        contract: getContract({
          address: escapeHatchAddress.toString(),
          abi: EscapeHatchAbi,
          client: this.client,
        }),
      };
    }

    return this.cachedEscapeHatch.contract;
  }

  /**
   * Returns whether the escape hatch is open for the given epoch.
   * If escape hatch is not configured, returns false.
   *
   * This function is intentionally defensive: any failure to query the escape hatch
   * (RPC issues, transient errors, etc.) is treated as "closed" to avoid callers
   * needing to sprinkle try/catch everywhere.
   *
   * `options.blockNumber` pins only the hatch's `isHatchOpen` read: the escape hatch address is always resolved at the
   * latest L1 block.
   */
  async isEscapeHatchOpen(epoch: EpochNumber, options?: { blockNumber?: bigint }): Promise<boolean> {
    try {
      const escapeHatch = await this.getEscapeHatchContract();
      if (!escapeHatch) {
        return false;
      }

      const [isOpen] = await escapeHatch.read.isHatchOpen([BigInt(epoch)], options);
      return isOpen;
    } catch (err) {
      this.logger.warn('isEscapeHatchOpen failed (treating as closed); RPC or contract error may cause liveness risk', {
        epoch: Number(epoch),
        error: err,
      });
      return false;
    }
  }

  /**
   * Returns a SlasherContract instance for interacting with the slasher contract.
   */
  async getSlasherContract(): Promise<SlasherContract | undefined> {
    const slasherAddress = await this.getSlasherAddress();
    if (slasherAddress.isZero()) {
      return undefined;
    }
    return new SlasherContract(this.client, slasherAddress);
  }

  async getOwner(): Promise<EthAddress> {
    return EthAddress.fromString(await this.rollup.read.owner());
  }

  async getActiveAttesterCount(options?: { blockNumber?: bigint }): Promise<number> {
    await checkBlockTag(options?.blockNumber, this.client);
    return Number(await this.rollup.read.getActiveAttesterCount(options));
  }

  /**
   * Number of attesters that were staked at the given (historical) L1 timestamp. This is the count that
   * validator-set sampling uses to decide whether an epoch gets a committee, and the historical counterpart
   * of {@link getActiveAttesterCount} (which reads at the latest L1 block).
   */
  async getAttesterCountAtTime(timestamp: bigint, options?: { blockNumber?: bigint }): Promise<number> {
    const gse = new GSEContract(this.client, await this.getGSE());
    return gse.getAttesterCountAtTime(this.address, timestamp, options);
  }

  public async getSlashingProposerAddress() {
    const slasher = await this.getSlasherContract();
    if (!slasher) {
      return EthAddress.ZERO;
    }
    return await slasher.getProposer();
  }

  getCheckpointReward(): Promise<bigint> {
    return this.rollup.read.getCheckpointReward();
  }

  async getCheckpointNumber(options?: { blockNumber?: bigint }): Promise<CheckpointNumber> {
    await checkBlockTag(options?.blockNumber, this.client);
    return CheckpointNumber.fromBigInt(await this.rollup.read.getPendingCheckpointNumber(options));
  }

  async getProvenCheckpointNumber(options?: L1ReadPin): Promise<CheckpointNumber> {
    const block = await toBlockParams(options, this.client);
    return CheckpointNumber.fromBigInt(await this.rollup.read.getProvenCheckpointNumber(block));
  }

  async getSlotNumber(options?: { blockNumber?: bigint }): Promise<SlotNumber> {
    await checkBlockTag(options?.blockNumber, this.client);
    return SlotNumber.fromBigInt(await this.rollup.read.getCurrentSlot(options));
  }

  async getL1FeesAt(timestamp: bigint, options?: { blockNumber?: bigint }): Promise<L1FeeData> {
    await checkBlockTag(options?.blockNumber, this.client);
    const result = await this.rollup.read.getL1FeesAt([timestamp], options);
    return {
      baseFee: result.baseFee,
      blobFee: result.blobFee,
    };
  }

  async getFeeHeader(checkpointNumber: bigint): Promise<FeeHeader> {
    const result = await this.rollup.read.getFeeHeader([checkpointNumber]);
    return {
      excessMana: result.excessMana,
      manaUsed: result.manaUsed,
      ethPerFeeAsset: result.ethPerFeeAsset,
      protocolFee: result.protocolFee,
      proverCost: result.proverCost,
    };
  }

  /** @param options - Pass the hash of an L1 block to read the price that it left. */
  getEthPerFeeAsset(options?: { blockHash?: Hex }): Promise<bigint> {
    return this.rollup.read.getEthPerFeeAsset(options);
  }

  async getCommitteeAt(timestamp: bigint, options?: { blockNumber?: bigint }): Promise<EthAddress[] | undefined> {
    const { result } = await this.client
      .simulateContract({
        address: this.address,
        abi: RollupAbi,
        functionName: 'getCommitteeAt',
        args: [timestamp],
        blockNumber: options?.blockNumber,
      })
      .catch(e => {
        if (isValidatorSelectionError(e, INSUFFICIENT_VALIDATOR_SET_SIZE_ERROR)) {
          return { result: undefined };
        }
        throw e;
      });

    return result ? result.map(addr => EthAddress.fromString(addr)) : undefined;
  }

  async getSampleSeedAt(timestamp: bigint, options?: { blockNumber?: bigint }): Promise<Buffer32> {
    return Buffer32.fromBigInt(await this.rollup.read.getSampleSeedAt([timestamp], options));
  }

  async getCurrentSampleSeed(): Promise<Buffer32> {
    return Buffer32.fromBigInt(await this.rollup.read.getCurrentSampleSeed());
  }

  async getCurrentEpoch(): Promise<EpochNumber> {
    return EpochNumber.fromBigInt(await this.rollup.read.getCurrentEpoch());
  }

  /**
   * Whether `setupEpoch` has already run for the epoch, i.e. its committee commitment is stored, as of
   * `options.blockNumber` (the latest L1 block by default).
   * Read straight from storage because `getEpochCommitteeCommitment` computes the commitment when it is not stored.
   */
  async isEpochSetUp(epoch: EpochNumber, options?: { blockNumber?: bigint }): Promise<boolean> {
    const slot = keccak256(
      encodeAbiParameters(
        [{ type: 'uint256' }, { type: 'uint256' }],
        [BigInt(epoch), BigInt(RollupContract.validatorSelectionStorageSlot)],
      ),
    );
    const value = await this.client.getStorageAt(
      options?.blockNumber === undefined
        ? { address: this.address, slot, blockTag: 'latest' }
        : { address: this.address, slot, blockNumber: options.blockNumber },
    );
    return value !== undefined && hexToBigInt(value) !== 0n;
  }

  async getCurrentEpochCommittee(): Promise<EthAddress[] | undefined> {
    const { result } = await this.client
      .simulateContract({
        address: this.address,
        abi: RollupAbi,
        functionName: 'getCurrentEpochCommittee',
        args: [],
      })
      .catch(e => {
        if (isValidatorSelectionError(e, INSUFFICIENT_VALIDATOR_SET_SIZE_ERROR)) {
          return { result: undefined };
        }
        throw e;
      });

    return result ? result.map(addr => EthAddress.fromString(addr)) : undefined;
  }

  async getCurrentProposer(): Promise<EthAddress> {
    const { result } = await this.client.simulateContract({
      address: this.address,
      abi: RollupAbi,
      functionName: 'getCurrentProposer',
      args: [],
    });

    return EthAddress.fromString(result);
  }

  async getProposerAt(timestamp: bigint): Promise<EthAddress> {
    const { result } = await this.client.simulateContract({
      address: this.address,
      abi: RollupAbi,
      functionName: 'getProposerAt',
      args: [timestamp],
    });

    return EthAddress.fromString(result);
  }

  async getCheckpoint(checkpointNumber: CheckpointNumber, options?: L1ReadPin): Promise<CheckpointLog> {
    const result = await this.rollup.read.getCheckpoint(
      [BigInt(checkpointNumber)],
      await toBlockParams(options, this.client),
    );
    return toCheckpointLog(result);
  }

  /** Reads a checkpoint and the mana target in a single L1 request pinned to `blockHash`. */
  async getCheckpointAndManaTarget(
    checkpointNumber: CheckpointNumber,
    blockHash: Hex,
  ): Promise<{ checkpoint: CheckpointLog; manaTarget: bigint }> {
    const checkpointRead = rollupReads.checkpoint(checkpointNumber);
    const manaTargetRead = rollupReads.manaTarget();
    const outcomes = await this.readBatch([checkpointRead, manaTargetRead], blockHash);
    return {
      checkpoint: getReadValue(outcomes, checkpointRead)!,
      manaTarget: getReadValue(outcomes, manaTargetRead)!,
    };
  }

  /**
   * Sends `reads` to L1 as a single Multicall3 `aggregate3` call pinned to `blockHash`. The call fails as a whole when
   * that block is no longer canonical; a read that reverts only fails its own outcome. Look values up with
   * {@link getReadValue}.
   */
  async readBatch(reads: readonly RollupRead<unknown>[], blockHash: Hex): Promise<RollupReadOutcomes> {
    // Typed as a plain `Abi`: the reads are only known at runtime, and the full rollup ABI is too deep to infer here.
    const abi: Abi = RollupAbi;
    const results = await this.client.multicall({
      contracts: reads.map(read => ({
        address: this.address,
        abi,
        functionName: read.functionName,
        args: read.args,
      })),
      ...pinnedMulticallParams(blockHash),
      allowFailure: true,
    });
    return new Map(
      reads.map((read, i): [string, RollupReadOutcome] => {
        const result = results[i];
        return [
          read.key,
          result.status === 'success' ? { ok: true, result: result.result } : { ok: false, error: result.error },
        ];
      }),
    );
  }

  async getTips(): Promise<{ pending: CheckpointNumber; proven: CheckpointNumber }> {
    const { pending, proven } = await this.rollup.read.getTips();
    return {
      pending: CheckpointNumber.fromBigInt(pending),
      proven: CheckpointNumber.fromBigInt(proven),
    };
  }

  /**
   * Returns the timestamp at which the given slot starts.
   * @param options - Optional L1 block number to pin the query to.
   */
  async getTimestampForSlot(slot: SlotNumber, options?: { blockNumber?: bigint }): Promise<bigint> {
    await checkBlockTag(options?.blockNumber, this.client);
    return await this.rollup.read.getTimestampForSlot([BigInt(slot)], options);
  }

  async getEntryQueueLength(): Promise<number> {
    return Number(await this.rollup.read.getEntryQueueLength());
  }

  async getAvailableValidatorFlushes(): Promise<number> {
    return Number(await this.rollup.read.getAvailableValidatorFlushes());
  }

  async getNextFlushableEpoch(): Promise<EpochNumber> {
    return EpochNumber.fromBigInt(await this.rollup.read.getNextFlushableEpoch());
  }

  async getCurrentEpochNumber(): Promise<EpochNumber> {
    return EpochNumber.fromBigInt(await this.rollup.read.getCurrentEpoch());
  }

  /**
   * Returns the ID of the prover that first proved a checkpoint, or undefined if it is not proven.
   * @param blockHash - Hash of the L1 block to read from.
   */
  async getFirstProvenBy(checkpointNumber: CheckpointNumber, blockHash: Hex): Promise<EthAddress | undefined> {
    // The contract reverts for a checkpoint that is not proven, which would look the same as a failed read.
    const proven = await this.rollup.read.getProvenCheckpointNumber({ blockHash });
    if (checkpointNumber > proven) {
      return undefined;
    }
    return EthAddress.fromString(await this.rollup.read.getFirstProvenBy([BigInt(checkpointNumber)], { blockHash }));
  }

  async getEpochNumberForCheckpoint(checkpointNumber: CheckpointNumber): Promise<EpochNumber> {
    return EpochNumber.fromBigInt(await this.rollup.read.getEpochForCheckpoint([BigInt(checkpointNumber)]));
  }

  async getRollupAddresses(): Promise<L1RollupContractAddresses> {
    const [
      inboxAddress,
      outboxAddress,
      feeJuicePortalAddress,
      rewardDistributorAddress,
      feeJuiceAddress,
      stakingAssetAddress,
      gseAddress,
    ] = (
      await Promise.all([
        this.rollup.read.getInbox(),
        this.rollup.read.getOutbox(),
        this.rollup.read.getFeeAssetPortal(),
        this.rollup.read.getRewardDistributor(),
        this.rollup.read.getFeeAsset(),
        this.rollup.read.getStakingAsset(),
        this.rollup.read.getGSE(),
      ] as const)
    ).map(EthAddress.fromString);

    return {
      rollupAddress: EthAddress.fromString(this.address),
      inboxAddress,
      outboxAddress,
      feeJuicePortalAddress,
      feeJuiceAddress,
      stakingAssetAddress,
      rewardDistributorAddress,
      gseAddress,
    };
  }

  public async getFeeJuicePortal() {
    return EthAddress.fromString(await this.rollup.read.getFeeAssetPortal());
  }

  public async getEpochNumberForSlotNumber(slotNumber: SlotNumber): Promise<EpochNumber> {
    return EpochNumber.fromBigInt(await this.rollup.read.getEpochAtSlot([BigInt(slotNumber)]));
  }

  async getEpochProofPublicInputs(
    args: readonly [bigint, bigint, EpochProofPublicInputArgs, readonly ViemHeader[], `0x${string}`],
  ): Promise<Fr[]> {
    const result = await this.rollup.read.getEpochProofPublicInputs(args);
    return result.map(Fr.fromString);
  }

  public async validateHeader(
    args: readonly [
      ViemHeader,
      ViemCommitteeAttestations,
      `0x${string}`[],
      ViemSignature,
      `0x${string}`,
      `0x${string}`,
      { ignoreDA: boolean },
    ],
    account: `0x${string}` | Account,
  ): Promise<void> {
    try {
      await this.client.simulateContract({
        address: this.address,
        abi: RollupAbi,
        functionName: 'validateHeaderWithAttestations',
        args,
        account,
      });
    } catch (error: unknown) {
      throw formatViemError(error);
    }
  }

  /**
   * Simulates `validateCheckpointHeaderAndInbox` at the intended execution time and state, and returns the Inbox
   * bucket sequence to submit to `propose` as `bucketHint`.
   *
   * The call derives the parent checkpoint from the simulated Rollup storage the way `propose` does (the proven tip if
   * the pending chain is prunable at `time`), so `stateOverrides` must describe the state the real transaction will
   * see: a pipelined parent, or the tips after a bundled invalidation. It runs over `eth_simulateV1` with a block time
   * override, the same transport as the header-only preflight, and throws a formatted error naming the contract
   * revert (`Rollup__UnexpectedParentCheckpoint`, `Rollup__InboxTotalNotAtBucketBoundary`,
   * `Inbox__NoBucketAtOrBeforeTotal`, or any header/Inbox consumption error `propose` raises) when the checkpoint is
   * not publishable in that context.
   * @param l1TxUtils - The simulation transport
   * @param args - The header validation inputs plus the consumed Inbox total and the expected parent
   * @param opts - The block timestamp to simulate at, the state overrides to apply, and the simulated sender
   */
  public async validateCheckpointHeaderAndInbox(
    l1TxUtils: Pick<ReadOnlyL1TxUtils, 'simulate'>,
    args: CheckpointPreflightArgs,
    opts: { time: bigint; stateOverrides?: StateOverride; from?: `0x${string}` },
  ): Promise<bigint> {
    const { result } = await l1TxUtils.simulate(
      {
        to: this.address,
        data: encodeFunctionData({ abi: RollupAbi, functionName: 'validateCheckpointHeaderAndInbox', args: [args] }),
        from: opts.from,
      },
      { time: opts.time },
      opts.stateOverrides ?? [],
      mergeAbis([RollupAbi, ErrorsAbi]),
    );
    return decodeFunctionResult({ abi: RollupAbi, functionName: 'validateCheckpointHeaderAndInbox', data: result });
  }

  /**
   * @notice  Calls `canProposeAtTime` with the time of the next Ethereum block and the sender address
   *
   * @dev     Throws if unable to propose
   *
   * @param archive - The archive that we expect to be current state
   * @return [slot, checkpointNumber, timeOfNextL1Slot] - If you can propose, the L2 slot number, checkpoint number and
   * timestamp of the next L1 block
   * @throws otherwise
   */
  public async canProposeAt(
    archive: Buffer,
    account: `0x${string}` | Account,
    timestamp: bigint,
    stateOverride: StateOverride = [],
  ): Promise<{ slot: SlotNumber; checkpointNumber: CheckpointNumber; timeOfNextL1Slot: bigint }> {
    const timeOfNextL1Slot = timestamp;
    const who = typeof account === 'string' ? account : account.address;

    try {
      const {
        result: [slot, checkpointNumber],
      } = await this.client.simulateContract({
        address: this.address,
        abi: RollupAbi,
        functionName: 'canProposeAtTime',
        args: [timeOfNextL1Slot, bufferToHex(archive), who],
        account,
        stateOverride,
      });

      return {
        slot: SlotNumber.fromBigInt(slot),
        checkpointNumber: CheckpointNumber.fromBigInt(checkpointNumber),
        timeOfNextL1Slot,
      };
    } catch (err: unknown) {
      throw formatViemError(err);
    }
  }

  /**
   * Returns a state override that sets the pending and/or proven checkpoint numbers. Useful for simulations.
   * Both values share a single storage slot (pending in the upper 128 bits, proven in the lower 128 bits), so
   * a single combined override is emitted to avoid the second state-diff clobbering the first. When only one is set,
   * the live value is read once to preserve the other half; with both set, no L1 read is made. Returns an empty
   * override if neither is set.
   *
   * Throws if the resulting `proven > pending`, which would crash the simulation: `STFLib.canPruneAtTime` calls
   * `getEpochForCheckpoint(proven + 1)` whenever `pending != proven`, and that asserts `_n <= tips.pending`.
   */
  public async makeChainTipsOverride(override: {
    pending?: CheckpointNumber;
    proven?: CheckpointNumber;
  }): Promise<StateOverride> {
    if (override.pending === undefined && override.proven === undefined) {
      return [];
    }
    const slot = RollupContract.stfStorageSlot;
    const { pending: newPending, proven: newProven } =
      override.pending !== undefined && override.proven !== undefined
        ? { pending: BigInt(override.pending), proven: BigInt(override.proven) }
        : await this.fillChainTipsOverride(slot, override);
    if (newProven > newPending) {
      throw new Error(`Invalid chain tips override: proven (${newProven}) > pending (${newPending})`);
    }
    const newValue = (newPending << 128n) | newProven;
    return [
      {
        address: this.address,
        stateDiff: [{ slot, value: `0x${newValue.toString(16).padStart(64, '0')}` }],
      },
    ];
  }

  /** Completes a chain tips override that sets only one tip with the live value of the other. */
  private async fillChainTipsOverride(
    slot: Hex,
    override: { pending?: CheckpointNumber; proven?: CheckpointNumber },
  ): Promise<{ pending: bigint; proven: bigint }> {
    const currentValue = await this.client.getStorageAt({ address: this.address, slot });
    const currentRaw = currentValue ? hexToBigInt(currentValue) : 0n;
    return {
      pending: override.pending !== undefined ? BigInt(override.pending) : currentRaw >> 128n,
      proven: override.proven !== undefined ? BigInt(override.proven) : currentRaw & ((1n << 128n) - 1n),
    };
  }

  /**
   * Returns a state override that patches `tempCheckpointLogs[checkpointNumber]` with every field that
   * the L1 contract reads during `propose()` for the checkpoint that builds on top of it (proposer
   * pipelining simulation). Mirrors the writes done by `ProposeLib.addTempCheckpointLog`.
   *
   * `blobCommitmentsHash` and `attestationsHash` are intentionally not exposed here — the propose path
   * never asserts against them, so leaving them at storage zero is harmless.
   *
   * One diff entry is emitted per storage word touched, so words left out keep their on-chain values.
   * `slotNumber` and the two inbox consumption counts share a word: any of them rewrites all three.
   */
  public async makeTempCheckpointLogOverride(
    checkpointNumber: CheckpointNumber,
    fields: TempCheckpointLogOverrideFields,
  ): Promise<StateOverride> {
    const constants = await this.getRollupConstants();
    const slotAt = (field: TempCheckpointLogField) =>
      `0x${this.computeTempCheckpointLogStorageSlot(checkpointNumber, field, constants).toString(16).padStart(64, '0')}` as const;
    const word = (v: bigint) => `0x${v.toString(16).padStart(64, '0')}` as const;

    const stateDiff: { slot: `0x${string}`; value: `0x${string}` }[] = [];

    if (fields.headerHash) {
      stateDiff.push({ slot: slotAt(TempCheckpointLogField.HeaderHash), value: fields.headerHash.toString() });
    }
    if (fields.outHash) {
      stateDiff.push({ slot: slotAt(TempCheckpointLogField.OutHash), value: fields.outHash.toString() });
    }
    if (fields.payloadDigest) {
      stateDiff.push({
        slot: slotAt(TempCheckpointLogField.PayloadDigest),
        value: fields.payloadDigest.toString() as `0x${string}`,
      });
    }
    if (
      fields.slotNumber !== undefined ||
      fields.inboxMsgTotal !== undefined ||
      fields.inboxConsumedBucket !== undefined
    ) {
      // The L1 struct packs the slot number and the two inbox consumption counts into one word, so this
      // diff always writes all three. Widths are enforced here because the L1 writers cast through
      // SafeCast and revert on overflow; a malformed override must surface rather than silently truncate
      // into a neighbouring field.
      const slotNumber = requireUintFits(BigInt(fields.slotNumber ?? 0), 32, 'slotNumber');
      const inboxMsgTotal = requireUintFits(fields.inboxMsgTotal ?? 0n, 64, 'inboxMsgTotal');
      const inboxConsumedBucket = requireUintFits(fields.inboxConsumedBucket ?? 0n, 64, 'inboxConsumedBucket');
      stateDiff.push({
        slot: slotAt(TempCheckpointLogField.SlotNumber),
        value: word(slotNumber | (inboxMsgTotal << 32n) | (inboxConsumedBucket << 96n)),
      });
    }
    if (fields.feeHeader) {
      stateDiff.push({
        slot: slotAt(TempCheckpointLogField.FeeHeader),
        value: word(RollupContract.compressFeeHeader(fields.feeHeader)),
      });
    }

    if (stateDiff.length === 0) {
      return [];
    }
    return [{ address: this.address, stateDiff }];
  }

  /**
   * Returns a state override that sets archives[checkpointNumber] to the given archive value.
   * Used when simulating a canProposeAtTime call where the local archive differs from L1
   * (e.g. pipelining where the parent checkpoint hasn't landed on L1 yet).
   */
  public makeArchiveOverride(checkpointNumber: CheckpointNumber, archive: Fr): StateOverride {
    const archivesMappingBase = hexToBigInt(RollupContract.stfStorageSlot) + 1n;
    const archiveSlot = hexToBigInt(
      keccak256(
        encodeAbiParameters(
          [{ type: 'uint256' }, { type: 'uint256' }],
          [BigInt(checkpointNumber), archivesMappingBase],
        ),
      ),
    );
    return [
      {
        address: this.address,
        stateDiff: [
          {
            slot: `0x${archiveSlot.toString(16).padStart(64, '0')}`,
            value: archive.toString(),
          },
        ],
      },
    ];
  }

  /** Merges multiple StateOverride arrays, combining stateDiff entries for the same address. */
  public static mergeStateOverrides(...overrides: StateOverride[]): StateOverride {
    type StateDiffEntry = { slot: `0x${string}`; value: `0x${string}` };
    const byAddress = new Map<string, { address: `0x${string}`; balance?: bigint; stateDiff: StateDiffEntry[] }>();
    for (const override of overrides) {
      for (const entry of override) {
        const key = entry.address.toLowerCase();
        const existing = byAddress.get(key);
        if (existing) {
          existing.stateDiff.push(...(entry.stateDiff ?? []));
          if (entry.balance !== undefined) {
            existing.balance = entry.balance;
          }
        } else {
          byAddress.set(key, {
            address: entry.address,
            balance: entry.balance,
            stateDiff: [...(entry.stateDiff ?? [])],
          });
        }
      }
    }
    return [...byAddress.values()];
  }

  /** Compresses a FeeHeader into a uint256 matching FeeHeaderLib.compress() in FeeStructs.sol. */
  public static compressFeeHeader(feeHeader: FeeHeader): bigint {
    const MASK_48_BITS = (1n << 48n) - 1n;
    const MASK_64_BITS = (1n << 64n) - 1n;
    const MASK_63_BITS = (1n << 63n) - 1n;

    let value = BigInt(feeHeader.manaUsed) & ((1n << 32n) - 1n); // bits [0:31]
    value |= (feeHeader.excessMana < MASK_48_BITS ? feeHeader.excessMana : MASK_48_BITS) << 32n; // bits [32:79]
    value |= (BigInt(feeHeader.ethPerFeeAsset) & MASK_48_BITS) << 80n; // bits [80:127]
    value |= (feeHeader.protocolFee < MASK_64_BITS ? feeHeader.protocolFee : MASK_64_BITS) << 128n; // bits [128:191]
    value |= (feeHeader.proverCost < MASK_63_BITS ? feeHeader.proverCost : MASK_63_BITS) << 192n; // bits [192:254]
    value |= 1n << 255n; // preheat flag
    return value;
  }

  /**
   * Computes the price of the fee asset that a checkpoint leaves, with 12 decimals.
   * Must stay in sync with Solidity FeeLib.sol (computeNewEthPerFeeAsset).
   * @param parentPrice - The price that its parent left.
   * @param modifier - What its proposal changes it by, in hundredths of a percent.
   */
  public static computeChildEthPerFeeAsset(parentPrice: bigint, modifier: bigint): bigint {
    const MIN_ETH_PER_FEE_ASSET = 100n;
    const MAX_ETH_PER_FEE_ASSET = 100_000_000_000_000n; // 1e14, matches FeeLib.sol
    const price = (maxBigint(parentPrice, MIN_ETH_PER_FEE_ASSET) * (10_000n + modifier)) / 10_000n;
    return minBigint(maxBigint(price, MIN_ETH_PER_FEE_ASSET), MAX_ETH_PER_FEE_ASSET);
  }

  /** Computes the fee header for a child checkpoint given parent fee header and child data.
   *  Must stay in sync with Solidity FeeLib.sol (clampedAdd). */
  public static computeChildFeeHeader(
    parentFeeHeader: FeeHeader,
    childManaUsed: bigint,
    feeAssetPriceModifier: bigint,
    manaTarget: bigint,
  ): FeeHeader {
    // excessMana = clampedAdd(parent.excessMana + parent.manaUsed, -manaTarget)
    const sum = parentFeeHeader.excessMana + parentFeeHeader.manaUsed;
    const excessMana = sum > manaTarget ? sum - manaTarget : 0n;

    return {
      excessMana,
      manaUsed: childManaUsed,
      ethPerFeeAsset: RollupContract.computeChildEthPerFeeAsset(parentFeeHeader.ethPerFeeAsset, feeAssetPriceModifier),
      protocolFee: 0n,
      proverCost: 0n,
    };
  }

  /** Creates a request to Rollup#invalidateBadAttestation to be simulated or sent */
  public buildInvalidateBadAttestationRequest(
    checkpointNumber: CheckpointNumber,
    attestationsAndSigners: ViemCommitteeAttestations,
    committee: EthAddress[],
    invalidIndex: number,
  ): L1TxRequest {
    return {
      to: this.address,
      abi: RollupAbi,
      data: encodeFunctionData({
        abi: RollupAbi,
        functionName: 'invalidateBadAttestation',
        args: [
          BigInt(checkpointNumber),
          attestationsAndSigners,
          committee.map(addr => addr.toString()),
          BigInt(invalidIndex),
        ],
      }),
    };
  }

  /** Creates a request to Rollup#invalidateInsufficientAttestations to be simulated or sent */
  public buildInvalidateInsufficientAttestationsRequest(
    checkpointNumber: CheckpointNumber,
    attestationsAndSigners: ViemCommitteeAttestations,
    committee: EthAddress[],
  ): L1TxRequest {
    return {
      to: this.address,
      abi: RollupAbi,
      data: encodeFunctionData({
        abi: RollupAbi,
        functionName: 'invalidateInsufficientAttestations',
        args: [BigInt(checkpointNumber), attestationsAndSigners, committee.map(addr => addr.toString())],
      }),
    };
  }

  /** Calls getHasSubmitted directly. Returns whether the given prover has submitted a proof with the given length for the given epoch. */
  public getHasSubmittedProof(epochNumber: EpochNumber, numberOfCheckpointsInEpoch: number, prover: Hex | EthAddress) {
    if (prover instanceof EthAddress) {
      prover = prover.toString();
    }
    return this.rollup.read.getHasSubmitted([BigInt(epochNumber), BigInt(numberOfCheckpointsInEpoch), prover]);
  }

  /**
   * Calls getHasSubmittedFullEpoch directly. Returns whether the given prover's proof with the given length for the
   * given epoch was registered as a full-epoch proof, which is the only kind that raises the prover's activity score.
   */
  public getHasSubmittedFullEpochProof(
    epochNumber: EpochNumber,
    numberOfCheckpointsInEpoch: number,
    prover: Hex | EthAddress,
  ): Promise<boolean> {
    if (prover instanceof EthAddress) {
      prover = prover.toString();
    }
    return this.rollup.read.getHasSubmittedFullEpoch([BigInt(epochNumber), BigInt(numberOfCheckpointsInEpoch), prover]);
  }

  /**
   * Returns the minimum mana fee at the given timestamp.
   * @param options - Optional state override to simulate against, and optional L1 block number to pin the call
   * to, so the fee describes a known L1 state rather than whatever the node considers latest.
   */
  async getManaMinFeeAt(
    timestamp: bigint,
    inFeeAsset: boolean,
    options?: { stateOverride?: StateOverride } & L1ReadPin,
  ): Promise<bigint> {
    return await this.rollup.read.getManaMinFeeAt([timestamp, inFeeAsset], {
      stateOverride: options?.stateOverride,
      ...(await toBlockParams(options, this.client)),
    });
  }

  async getManaMinFeeComponentsAt(timestamp: bigint, inFeeAsset: boolean): Promise<ManaMinFeeComponents> {
    const result = await this.rollup.read.getManaMinFeeComponentsAt([timestamp, inFeeAsset]);
    return {
      sequencerCost: result.sequencerCost,
      proverCost: result.proverCost,
      protocolFee: result.protocolFee,
      congestionMultiplier: result.congestionMultiplier,
    };
  }

  async getSlotAt(timestamp: bigint): Promise<SlotNumber> {
    return SlotNumber.fromBigInt(await this.rollup.read.getSlotAt([timestamp]));
  }

  async status(checkpointNumber: CheckpointNumber, options?: { blockNumber?: bigint }): Promise<RollupStatusResponse> {
    await checkBlockTag(options?.blockNumber, this.client);
    const result = await this.rollup.read.status([BigInt(checkpointNumber)], options);
    return {
      provenCheckpointNumber: CheckpointNumber.fromBigInt(result[0]),
      provenArchive: Fr.fromString(result[1]),
      pendingCheckpointNumber: CheckpointNumber.fromBigInt(result[2]),
      pendingArchive: Fr.fromString(result[3]),
      archiveOfMyCheckpoint: Fr.fromString(result[4]),
    };
  }

  async canPruneAtTime(timestamp: bigint, options?: { blockNumber?: bigint }): Promise<boolean> {
    await checkBlockTag(options?.blockNumber, this.client);
    return this.rollup.read.canPruneAtTime([timestamp], options);
  }

  async archive(): Promise<Fr> {
    return Fr.fromString(await this.rollup.read.archive());
  }

  async archiveAt(checkpointNumber: CheckpointNumber, options?: L1ReadPin): Promise<Fr> {
    const block = await toBlockParams(options, this.client);
    return Fr.fromString(await this.rollup.read.archiveAt([BigInt(checkpointNumber)], block));
  }

  getSequencerRewards(address: Hex | EthAddress): Promise<bigint> {
    if (address instanceof EthAddress) {
      address = address.toString();
    }
    return this.rollup.read.getSequencerRewards([address]);
  }

  getSpecificProverRewardsForEpoch(epoch: bigint, prover: Hex | EthAddress): Promise<bigint> {
    if (prover instanceof EthAddress) {
      prover = prover.toString();
    }
    return this.rollup.read.getSpecificProverRewardsForEpoch([epoch, prover]);
  }

  async getAttesters(timestamp?: bigint): Promise<EthAddress[]> {
    // Pin every read to a single L1 block so the attester count and the chunked index reads
    // observe a consistent set. Without this, the count and each chunk default to `latest` and
    // can straddle a block boundary (or reorg), yielding an inconsistent or truncated set.
    const block = await this.client.getBlock();
    const blockNumber = block.number ?? undefined;
    const ts = timestamp ?? block.timestamp;
    // Count at ts, matching the addresses below; the current count would truncate a shrunk set.
    const attesterSize = await this.getAttesterCountAtTime(ts, { blockNumber });
    const gse = new GSEContract(this.client, await this.getGSE());
    const indices = times(attesterSize, i => BigInt(i));
    const chunks = chunk(indices, 1000);

    const results = await Promise.all(
      chunks.map(chunk => gse.getAttestersFromIndicesAtTime(this.address, ts, chunk, { blockNumber })),
    );
    return results.flat().map(addr => EthAddress.fromString(addr));
  }

  async getAttesterView(address: Hex | EthAddress): Promise<AttesterView> {
    if (address instanceof EthAddress) {
      address = address.toString();
    }
    return toAttesterView(await this.rollup.read.getAttesterView([address]));
  }

  /** Reads the views of several attesters at the L1 block `blockHash`, batching them into few L1 requests. */
  getAttesterViews(addresses: EthAddress[], blockHash: Hex): Promise<AttesterView[]> {
    return readInChunks(addresses, ATTESTER_VIEWS_PER_CALL, async chunk => {
      const reads = chunk.map(address => rollupReads.attesterView(address));
      const outcomes = await this.readBatch(reads, blockHash);
      return reads.map(read => getReadValue(outcomes, read)!);
    });
  }

  async getStatus(address: Hex | EthAddress): Promise<AttesterStatus> {
    if (address instanceof EthAddress) {
      address = address.toString();
    }
    return (await this.rollup.read.getStatus([address])) as AttesterStatus;
  }

  async getBlobCommitmentsHash(checkpointNumber: CheckpointNumber): Promise<Buffer32> {
    return Buffer32.fromString(await this.rollup.read.getBlobCommitmentsHash([BigInt(checkpointNumber)]));
  }

  async getCurrentBlobCommitmentsHash(): Promise<Buffer32> {
    return Buffer32.fromString(await this.rollup.read.getCurrentBlobCommitmentsHash());
  }

  public getAttesterExitWindow(): Promise<bigint> {
    return this.rollup.read.getAttesterExitWindow();
  }

  public getAttesterExitLimitState(): Promise<AttesterExitLimitState> {
    return this.rollup.read.getAttesterExitLimitState();
  }

  /** Builds the EIP-712 data an attester signs to authorize a relayed exit. */
  public buildAttesterExitTypedData(attester: EthAddress, deadline: bigint): TypedDataDefinition {
    if (!Number.isSafeInteger(this.client.chain.id) || this.client.chain.id <= 0) {
      throw new Error('Chain ID must be a positive safe integer');
    }
    return {
      domain: {
        name: 'Aztec Rollup',
        version: '1',
        chainId: this.client.chain.id,
        verifyingContract: this.address,
      },
      types: {
        AttesterExit: [
          { name: 'attester', type: 'address' },
          { name: 'deadline', type: 'uint256' },
        ],
      },
      primaryType: 'AttesterExit',
      message: { attester: attester.toString(), deadline },
    };
  }

  /** Creates an attester exit authorization that can be submitted by another account. */
  public async createAttesterExitAuthorization(
    attester: EthAddress,
    deadline: bigint,
    signer: (typedData: TypedDataDefinition) => Promise<Hex>,
  ): Promise<AttesterExitAuthorization> {
    if (deadline <= BigInt(Math.floor(Date.now() / 1000)) || deadline > maxUint256) {
      throw new Error('Deadline must be a future Unix timestamp within uint256 range');
    }
    const signature = Signature.fromString(await signer(this.buildAttesterExitTypedData(attester, deadline)));
    const authorization = { attester, deadline, signature: signature.toViemSignature() };
    await this.validateAttesterExitAuthorizations([authorization]);
    return authorization;
  }

  /** Validates uniqueness, deadlines and EIP-712 signatures locally, without checking on-chain eligibility. */
  public async validateAttesterExitAuthorizations(authorizations: AttesterExitAuthorization[]): Promise<void> {
    const seen = new Set<string>();
    const now = BigInt(Math.floor(Date.now() / 1000));
    for (const [index, authorization] of authorizations.entries()) {
      const attester = authorization.attester.toString().toLowerCase();
      if (seen.has(attester)) {
        throw new Error(`Duplicate attester: ${attester}`);
      }
      seen.add(attester);
      if (authorization.deadline <= now || authorization.deadline > maxUint256) {
        throw new Error(`Invalid or expired deadline for attester ${attester}`);
      }
      await this.validateAttesterExitSignature(authorization, index);
    }
  }

  /**
   * Checks one authorization's signature against this rollup and chain with the rollup's ECDSA rules (v of 27 or 28,
   * low s), without checking its deadline or other entries. `index` names the entry in errors.
   */
  public async validateAttesterExitSignature(authorization: AttesterExitAuthorization, index: number): Promise<void> {
    const attester = authorization.attester.toString().toLowerCase();
    if (authorization.signature.v !== 27 && authorization.signature.v !== 28) {
      throw new Error(`Invalid v in authorization ${index} for attester ${attester}: expected 27 or 28`);
    }
    if (BigInt(authorization.signature.s) > SECP256K1_HALF_ORDER) {
      throw new Error(`High-s signature in authorization ${index} for attester ${attester}`);
    }
    const signer = await recoverTypedDataAddress({
      ...this.buildAttesterExitTypedData(authorization.attester, authorization.deadline),
      signature: { ...authorization.signature, v: BigInt(authorization.signature.v) },
    });
    if (signer.toLowerCase() !== attester) {
      throw new Error(
        `Invalid signature in authorization ${index} for attester ${attester} on the selected rollup and chain`,
      );
    }
  }

  /**
   * The direct and batch exit endpoints return nothing, so calling them on an address without code succeeds silently.
   * Reading a rollup view first makes a wrong address fail before a simulation or transaction. RPC failures propagate
   * as is.
   */
  private async assertAttesterExitRollup(): Promise<void> {
    try {
      await this.getAttesterExitWindow();
    } catch (err) {
      if (
        err instanceof BaseError &&
        err.walk(e => e instanceof ContractFunctionZeroDataError || e instanceof ContractFunctionRevertedError)
      ) {
        throw new Error(`No rollup with attester exits at ${this.address}`, { cause: err });
      }
      throw err;
    }
  }

  /** Initiates an attester exit. The transaction signer must be the position's attester. */
  public async initiateWithdrawByAttester(
    l1TxUtils: L1TxUtils,
    attester: EthAddress,
  ): ReturnType<L1TxUtils['sendAndMonitorTransaction']> {
    await this.assertAttesterExitRollup();
    return l1TxUtils.sendAndMonitorTransaction({
      to: this.address,
      abi: RollupAbi,
      data: encodeFunctionData({
        abi: RollupAbi,
        functionName: 'initiateWithdrawByAttester',
        args: [attester.toString()],
      }),
    });
  }

  /** Relays one signed attester exit authorization. */
  public initiateWithdrawByAttesterWithSignature(
    l1TxUtils: L1TxUtils,
    authorization: AttesterExitAuthorization,
  ): ReturnType<L1TxUtils['sendAndMonitorTransaction']> {
    return l1TxUtils.sendAndMonitorTransaction({
      to: this.address,
      abi: RollupAbi,
      data: encodeFunctionData({
        abi: RollupAbi,
        functionName: 'initiateWithdrawByAttesterWithSignature',
        args: [toViemAttesterExitAuthorization(authorization)],
      }),
    });
  }

  /** Simulates the selected batch endpoint without sending a transaction and returns the prefix that fits now. */
  public async simulateAttesterExitBatch(
    authorizations: AttesterExitAuthorization[],
    upToLimit = false,
  ): Promise<number> {
    await this.assertAttesterExitRollup();
    const args = [authorizations.map(toViemAttesterExitAuthorization)] as const;
    if (upToLimit) {
      const { result } = await this.client.simulateContract({
        address: this.address,
        abi: RollupAbi,
        functionName: 'initiateWithdrawByAttesterBatchUpToLimit',
        args,
      });
      return Number(result);
    }
    await this.client.simulateContract({
      address: this.address,
      abi: RollupAbi,
      functionName: 'initiateWithdrawByAttesterBatch',
      args,
    });
    return authorizations.length;
  }

  /** Relays a signed attester exit batch that reverts unless every authorization can be processed. */
  public initiateWithdrawByAttesterBatch(
    l1TxUtils: L1TxUtils,
    authorizations: AttesterExitAuthorization[],
  ): ReturnType<L1TxUtils['sendAndMonitorTransaction']> {
    return l1TxUtils.sendAndMonitorTransaction({
      to: this.address,
      abi: RollupAbi,
      data: encodeFunctionData({
        abi: RollupAbi,
        functionName: 'initiateWithdrawByAttesterBatch',
        args: [authorizations.map(toViemAttesterExitAuthorization)],
      }),
    });
  }

  /** Relays the largest permitted prefix of a signed attester exit batch. */
  public initiateWithdrawByAttesterBatchUpToLimit(
    l1TxUtils: L1TxUtils,
    authorizations: AttesterExitAuthorization[],
  ): ReturnType<L1TxUtils['sendAndMonitorTransaction']> {
    return l1TxUtils.sendAndMonitorTransaction({
      to: this.address,
      abi: RollupAbi,
      data: encodeFunctionData({
        abi: RollupAbi,
        functionName: 'initiateWithdrawByAttesterBatchUpToLimit',
        args: [authorizations.map(toViemAttesterExitAuthorization)],
      }),
    });
  }

  /** Submits signed exits and reports the processed prefix and remaining half-open index range from receipt events. */
  public async submitAttesterExitBatch(
    l1TxUtils: L1TxUtils,
    authorizations: AttesterExitAuthorization[],
    upToLimit = false,
  ): Promise<AttesterExitBatchResult> {
    await this.assertAttesterExitRollup();
    const { receipt } = upToLimit
      ? await this.initiateWithdrawByAttesterBatchUpToLimit(l1TxUtils, authorizations)
      : await this.initiateWithdrawByAttesterBatch(l1TxUtils, authorizations);

    if (receipt.status !== 'success') {
      throw new Error(`Attester exit batch reverted: ${receipt.transactionHash}`);
    }

    const exits = parseEventLogs({
      abi: RollupAbi,
      eventName: 'WithdrawInitiatedByAttester',
      logs: receipt.logs.filter(event => event.address.toLowerCase() === this.address.toLowerCase()),
    });
    const processedCount = exits.length;
    if (
      processedCount > authorizations.length ||
      (!upToLimit && processedCount !== authorizations.length) ||
      exits.some(
        (event, index) => event.args.attester.toLowerCase() !== authorizations[index].attester.toString().toLowerCase(),
      )
    ) {
      throw new Error(
        `Transaction ${receipt.transactionHash} succeeded, but its exit events do not match the submitted prefix`,
      );
    }
    const remainingCount = authorizations.length - processedCount;
    return {
      receipt,
      processedCount,
      remainingCount,
      remainingStartIndex: remainingCount > 0 ? processedCount : undefined,
      remainingEndIndexExclusive: remainingCount > 0 ? authorizations.length : undefined,
    };
  }

  async getStakingAsset(): Promise<EthAddress> {
    return EthAddress.fromString(await this.rollup.read.getStakingAsset());
  }

  async getRewardConfig(): Promise<RewardConfig> {
    const result = await this.rollup.read.getRewardConfig();
    return {
      rewardDistributor: EthAddress.fromString(result.rewardDistributor),
      sequencerBps: BigInt(result.sequencerBps),
      booster: EthAddress.fromString(result.booster),
      checkpointReward: result.checkpointReward,
    };
  }

  setupEpoch(l1TxUtils: L1TxUtils) {
    return l1TxUtils.sendAndMonitorTransaction({
      to: this.address,
      abi: RollupAbi,
      data: encodeFunctionData({
        abi: RollupAbi,
        functionName: 'setupEpoch',
        args: [],
      }),
    });
  }

  vote(l1TxUtils: L1TxUtils, proposalId: bigint) {
    return l1TxUtils.sendAndMonitorTransaction({
      to: this.address,
      abi: RollupAbi,
      data: encodeFunctionData({
        abi: RollupAbi,
        functionName: 'vote',
        args: [proposalId],
      }),
    });
  }

  /**
   * Watches for SlasherUpdated events. Events are delivered by polling `eth_getLogs`: a reorg may re-emit them and
   * removals are never reported, and events mined within roughly one polling interval of subscribing may be missed.
   * Slasher rotations are rare governance operations, so by default this polls much slower than the other watchers.
   */
  public listenToSlasherChanged(
    callback: (args: { oldSlasher: `0x${string}`; newSlasher: `0x${string}` }) => unknown,
    options?: WatchContractEventOptions,
  ): WatchContractEventReturnType {
    return watchContractEvent(
      this.client,
      this.logger,
      {
        address: this.address,
        abi: RollupAbi,
        eventName: 'SlasherUpdated',
        onLog: log => {
          const { oldSlasher, newSlasher } = log.args;
          if (oldSlasher && newSlasher) {
            return callback({ oldSlasher, newSlasher });
          }
        },
      },
      { pollingIntervalMs: SLASHER_UPDATED_POLLING_INTERVAL_MS, ...options },
    );
  }

  /**
   * Watches for CheckpointInvalidated events. Events are delivered by polling `eth_getLogs`: a reorg may re-emit
   * them and removals are never reported, and events mined within roughly one polling interval of subscribing may
   * be missed.
   */
  public listenToCheckpointInvalidated(
    callback: (args: { checkpointNumber: CheckpointNumber; event: Log }) => unknown,
    options?: WatchContractEventOptions,
  ): WatchContractEventReturnType {
    return watchContractEvent(
      this.client,
      this.logger,
      {
        address: this.address,
        abi: RollupAbi,
        eventName: 'CheckpointInvalidated',
        onLog: log => {
          const { checkpointNumber } = log.args;
          if (checkpointNumber !== undefined) {
            return callback({ checkpointNumber: CheckpointNumber.fromBigInt(checkpointNumber), event: log });
          }
        },
      },
      options,
    );
  }

  public async getSlashEvents(l1BlockHash: Hex): Promise<{ amount: bigint; attester: EthAddress }[]> {
    const events = await this.rollup.getEvents.Slashed({}, { blockHash: l1BlockHash, strict: true });
    return events.map(event => ({
      amount: event.args.amount!,
      attester: EthAddress.fromString(event.args.attester!),
    }));
  }

  /**
   * Watches for Slashed events. Events are delivered by polling `eth_getLogs`: a reorg may re-emit them and
   * removals are never reported, and events mined within roughly one polling interval of subscribing may be missed.
   */
  public listenToSlash(
    callback: (args: { amount: bigint; attester: EthAddress }) => unknown,
    options?: WatchContractEventOptions,
  ): WatchContractEventReturnType {
    return watchContractEvent(
      this.client,
      this.logger,
      {
        address: this.address,
        abi: RollupAbi,
        eventName: 'Slashed',
        strict: true,
        onLog: log => callback({ amount: log.args.amount, attester: EthAddress.fromString(log.args.attester) }),
      },
      options,
    );
  }

  /**
   * Fetches OwnershipTransferred events emitted on the L1 block this rollup was deployed on.
   * The Rollup inherits from Ownable and emits this event in its constructor, so the event
   * is guaranteed to exist on `l1StartBlock` for any correctly deployed rollup. Used as a
   * probe to detect RPC nodes that prune historical logs.
   */
  async getOwnershipTransferredEventsAtDeploy() {
    const l1StartBlock = await this.getL1StartBlock();
    return await this.rollup.getEvents.OwnershipTransferred({}, { fromBlock: l1StartBlock, toBlock: l1StartBlock });
  }

  /** Fetches CheckpointProposed events within the given block range. */
  async getCheckpointProposedEvents(fromBlock: bigint, toBlock: bigint): Promise<CheckpointProposedLog[]> {
    const logs = await this.rollup.getEvents.CheckpointProposed({}, { fromBlock, toBlock });
    return logs
      .filter(log => log.blockNumber! >= fromBlock && log.blockNumber! <= toBlock)
      .map(log => ({
        l1BlockNumber: log.blockNumber!,
        l1BlockHash: Buffer32.fromString(log.blockHash!),
        l1TransactionHash: log.transactionHash!,
        l1TransactionIndex: log.transactionIndex!,
        l1LogIndex: log.logIndex!,
        args: {
          checkpointNumber: CheckpointNumber.fromBigInt(log.args.checkpointNumber!),
          archive: Fr.fromString(log.args.archive!),
          versionedBlobHashes: log.args.versionedBlobHashes!.map(h => Buffer.from(h.slice(2), 'hex')),
          attestationsHash: (() => {
            if (!log.args.attestationsHash) {
              throw new Error(
                `CheckpointProposed event missing attestationsHash for checkpoint ${log.args.checkpointNumber}`,
              );
            }
            return Buffer32.fromString(log.args.attestationsHash);
          })(),
          payloadDigest: (() => {
            if (!log.args.payloadDigest) {
              throw new Error(
                `CheckpointProposed event missing payloadDigest for checkpoint ${log.args.checkpointNumber}`,
              );
            }
            return Buffer32.fromString(log.args.payloadDigest);
          })(),
        },
      }));
  }

  /** Packs pending and proven checkpoint numbers into the chain tips storage format. */
  static packChainTips(pendingCheckpointNumber: bigint, provenCheckpointNumber: bigint): bigint {
    return (pendingCheckpointNumber << 128n) | (provenCheckpointNumber & ((1n << 128n) - 1n));
  }

  /** Storage slot for the chain tips (offset 0 within the STF storage struct). */
  static get chainTipsStorageSlot(): bigint {
    return BigInt(RollupContract.stfStorageSlot);
  }

  /**
   * Computes the storage slot for a field within a tempCheckpointLog entry.
   * @param checkpointNumber - The checkpoint number
   * @param field - The field within the CompressedTempCheckpointLog struct
   */
  async getTempCheckpointLogStorageSlot(
    checkpointNumber: CheckpointNumber,
    field: TempCheckpointLogField,
  ): Promise<bigint> {
    const [epochDuration, proofSubmissionEpochs] = await Promise.all([
      this.getEpochDuration(),
      this.getProofSubmissionEpochs(),
    ]);
    return this.computeTempCheckpointLogStorageSlot(checkpointNumber, field, { epochDuration, proofSubmissionEpochs });
  }

  private computeTempCheckpointLogStorageSlot(
    checkpointNumber: CheckpointNumber,
    field: TempCheckpointLogField,
    constants: { epochDuration: number; proofSubmissionEpochs: number },
  ): bigint {
    const fieldOffset = BigInt(field);
    const { epochDuration, proofSubmissionEpochs } = constants;
    const roundaboutSize = BigInt(epochDuration) * (BigInt(proofSubmissionEpochs) + 1n) + 1n;
    const tempCheckpointLogsBase = BigInt(RollupContract.stfStorageSlot) + 2n;
    const circularIndex = BigInt(checkpointNumber) % roundaboutSize;
    const entryBase = BigInt(
      keccak256(
        encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }], [circularIndex, tempCheckpointLogsBase]),
      ),
    );
    return entryBase + fieldOffset;
  }
}
