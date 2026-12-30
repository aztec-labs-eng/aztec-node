import { ErrorsAbi, RollupAbi } from '@aztec-foundation/l1-artifacts';

import { BatchedBlob, getEthBlobEvaluationInputs } from '@aztec-labs/blob-lib';
import { MAX_CHECKPOINTS_PER_EPOCH } from '@aztec-labs/constants';
import {
  GUARDED_PROOF_ABI,
  RollupContract,
  type ViemCommitteeAttestations,
  computeAttestationsHash,
} from '@aztec-labs/ethereum/contracts';
import {
  type FeesPerGas,
  L1TxNotApprovedError,
  type L1TxSpendingControl,
  L1TxTimeoutError,
  type L1TxUtils,
  MAX_L1_TX_LIMIT,
  computeSendCost,
} from '@aztec-labs/ethereum/l1-tx-utils';
import type { BundleTarget } from '@aztec-labs/ethereum/private-bundles';
import { describeErrorWithoutUrls, getNestedErrorData, tryDecodeRevertReason } from '@aztec-labs/ethereum/utils';
import { minBigint } from '@aztec-labs/foundation/bigint';
import { CheckpointNumber, EpochNumber } from '@aztec-labs/foundation/branded-types';
import { areArraysEqual, pick } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { inspect } from '@aztec-labs/foundation/inspect';
import { type Logger, type LoggerBindings, createLogger } from '@aztec-labs/foundation/log';
import { bufferToHex } from '@aztec-labs/foundation/string';
import { Timer } from '@aztec-labs/foundation/timer';
import { FORWARDER_RESERVED_GAS } from '@aztec-labs/relay-deployment';
import { RELAY_PROOF_FORWARDER_ABI } from '@aztec-labs/relay-lib';
import type { PublisherConfig, TxSenderConfig } from '@aztec-labs/sequencer-client';
import type {
  DiscretionaryProofRequest,
  NonceSpend,
  ProofCostApprovalContext,
  ProofRecordingStatus,
  ProofSpendLimit,
  ProofSubmissionCost,
  ProofTransactionPurpose,
  PublishedProofCounter,
} from '@aztec-labs/stdlib/interfaces/server';
import type { Proof } from '@aztec-labs/stdlib/proofs';
import type { CheckpointHeader, RootRollupPublicInputs } from '@aztec-labs/stdlib/rollup';
import { type TelemetryClient, getTelemetryClient } from '@aztec-labs/telemetry-client';
import {
  type Hex,
  type TransactionReceipt,
  decodeFunctionData,
  encodeFunctionData,
  formatEther,
  formatGwei,
  isAddressEqual,
  parseEventLogs,
} from 'viem';

import {
  type CalldataStats,
  type EstimatedSubmitProofStats,
  ProverNodePublisherMetrics,
  type PublishedProofStats,
} from './metrics.js';
import {
  type PendingProposal,
  type PendingProposalSource,
  createClientAfterProposal,
} from './pending-proposals/index.js';
import type { RelayProofForwarderChecker } from './relay-proof-forwarder.js';

/** Arguments to the submitEpochProof method of the rollup contract */
export type L1SubmitEpochProofArgs = {
  epochSize: number;
  previousArchive: Fr;
  endArchive: Fr;
  endTimestamp: Fr;
  outHash: Fr;
  proverId: Fr;
  headers: CheckpointHeader[];
  proof: Proof;
};

/**
 * Result of a proof submission attempt. `'already-submitted'` means this prover had already registered a proof of
 * the same length for the epoch on L1, so nothing was sent; it is not a failure. For a full proof, only a full-epoch
 * registration counts: a proof registered while the epoch was still open is non-full, so a full proof is resent to
 * replace it. `'failed'` means that nothing that was sent can be mined any more, and `'unknown'` that it still can.
 */
export type SubmitEpochProofResult = 'published' | 'already-submitted' | 'failed' | 'unknown';

/** What became of the transaction of a proof. `'without-proof'` means that it succeeded, but the rollup has no proof. */
export type MinedProofOutcome = 'published' | 'failed' | 'without-proof';

/** Decides on the L1 costs of a proof that the prover does not have to send. */
export type DiscretionarySubmission = Pick<DiscretionaryProofRequest, 'approveCost' | 'onNotSent'> & {
  /** Whether to cancel what was sent, since nobody wants the proof any more. */
  isAbandoned(): boolean;
};

/** One proof to send to the rollup. */
export type EpochProofSubmission = {
  epochNumber: EpochNumber;
  fromCheckpoint: CheckpointNumber;
  toCheckpoint: CheckpointNumber;
  publicInputs: RootRollupPublicInputs;
  proof: Proof;
  batchedBlobInputs: BatchedBlob;
  attestations: ViemCommitteeAttestations;
  headers: CheckpointHeader[];
  /** Whether the range covers the whole epoch. Governs whether an already-overtaken proof is still worth sending. */
  kind: 'full' | 'partial';
  /** Wall-clock deadline (proof-submission window end) past which the L1 tx should stop retrying. */
  deadline?: Date;
  /** Set only for a proof that is not mandatory. If it does not approve a cost, this throws L1TxNotApprovedError. */
  discretionary?: DiscretionarySubmission;
  /**
   * Set only for a discretionary proof whose last checkpoint is not on L1. It can only go right after this proposal, in
   * the same private bundle.
   */
  pendingProposal?: PendingProposalSource;
  /** Limits what its transactions can cost, if the operator does. */
  spendLimit?: Pick<ProofSpendLimit, 'holdProofs'>;
  /** Whether it has all of an epoch that is over, so that the limit is not for it. */
  isWholeEpoch?: boolean;
};

/** Limits how many ordinary transactions of a proof L1 can charge for without having the proof. */
export type RevertLimit = {
  /** Whether no other one can be sent. */
  isReached(): boolean;
  /** Counts one that is mined, unless L1 has the proof thanks to it. Never throws. */
  add(transaction: { sender: EthAddress; nonce: number; hasProof: boolean }): Promise<void>;
};

/** What a transaction with a proof is made of. */
type SubmissionInputs = Omit<EpochProofSubmission, 'epochNumber' | 'kind'>;

/** Returns what the L1 transaction of a proof is for. */
export function getProofPurpose({
  discretionary,
}: Pick<EpochProofSubmission, 'discretionary'>): ProofTransactionPurpose {
  return discretionary ? 'discretionary_proof' : 'mandatory_proof';
}

/** A transaction with a proof, ready to be signed. */
export type PreparedEpochProof = {
  to: Hex;
  data: Hex;
  gasLimit: bigint;
  /** Whether it also records the proof in the relay vault. */
  recordsProof: boolean;
  /** Fails if the proof adds fewer checkpoints than this. Set for discretionary proofs, and only for them. */
  minimumNew?: number;
  /**
   * Whether it does not pay without exits. It must not be signed as it is, but only as part of a plan that has them. Only
   * for discretionary proofs in private bundles.
   */
  needsExits?: boolean;
};

/** Where one proof goes, and how. */
type SubmissionRoute = Omit<PreparedEpochProof, 'gasLimit'> & {
  /** Set if it was already estimated. */
  gasLimit?: bigint;
};

/** Why a proof cannot go through the relay proof forwarder. */
type ForwarderProblem = {
  problem: string;
  /** Whether a forwarder that works did not take the proof. */
  isUnexpected?: boolean;
};

/** L1 as a proof would find it. */
type L1State = {
  rollupContract: RollupContract;
  estimateGas(request: { to: Hex; data: Hex }): Promise<bigint>;
  /**
   * Returns the fees that the proof would be sent with now. Those of an ordinary transaction are higher after a private
   * offer, which it has to replace. Another private offer does not, since the earlier one is over.
   */
  getFeesPerGas(): Promise<FeesPerGas>;
};

type SubmitProofArgs = ReturnType<ProverNodePublisher['getSubmitEpochProofArgs']>;

/** The functions that submit a proof, and all the errors that they can fail with. */
const SUBMIT_PROOF_ABI = [...RollupAbi, ...GUARDED_PROOF_ABI, ...RELAY_PROOF_FORWARDER_ABI];

/** Maximum number of times one epoch proof is sent to L1, counting resends after it ran out of gas. */
const MAX_SUBMIT_EPOCH_PROOF_ATTEMPTS = 3;

/** Balance needed to use the relay proof forwarder, over its cost, since fees can rise before the transaction is sent. */
export const FORWARDER_FEE_MARGIN_PERCENTAGE = 125n;

/**
 * Returns whether a transaction with a discretionary proof can be signed at a cost, on the terms that it was prepared for.
 * It has to be asked for each signature, since the minimum that makes the proof pay can be higher by then than the one in
 * the transaction, and it can stop paying without exits.
 */
export async function isApprovedOnTerms(
  { approveCost }: DiscretionarySubmission,
  cost: ProofSubmissionCost,
  context: ProofCostApprovalContext & { minimumNew: number },
  needsExits = false,
): Promise<boolean> {
  const approval = await approveCost(cost, context);
  if (!approval || 'needsExits' in approval) {
    return approval !== undefined && needsExits;
  }
  return !needsExits && approval.minimumNew <= context.minimumNew;
}

/**
 * Returns the limit for the transactions of a proof, or undefined if there is none for it. One that needs exits is not an
 * ordinary proof, even if it has all of an epoch, and comes with a check that costs too.
 */
export function getSpendLimit(
  { spendLimit, isWholeEpoch }: Pick<EpochProofSubmission, 'spendLimit' | 'isWholeEpoch'>,
  { needsExits }: Pick<PreparedEpochProof, 'needsExits'>,
): EpochProofSubmission['spendLimit'] {
  return isWholeEpoch && !needsExits ? undefined : spendLimit;
}

export class ProverNodePublisher {
  private metrics: ProverNodePublisherMetrics;

  protected log: Logger;

  protected rollupContract: RollupContract;

  protected proofSubmissionTarget: Hex;

  /** Used instead of the target if the proof can go through it. */
  private readonly relayProofForwarder: Pick<RelayProofForwarderChecker, 'check'> | undefined;

  public readonly l1TxUtils: L1TxUtils;

  private readonly latestState: L1State;

  private readonly publishedProofCounter?: PublishedProofCounter;

  private readonly onGasLimit: ((gasLimit: bigint, recordsProof: boolean) => void) | undefined;

  constructor(
    config: TxSenderConfig & PublisherConfig,
    deps: {
      rollupContract: RollupContract;
      l1TxUtils: L1TxUtils;
      proofSubmissionTarget?: EthAddress;
      /** Says which contract also records the proof in the relay vault, if one can be used. */
      relayProofForwarder?: Pick<RelayProofForwarderChecker, 'check'>;
      /** Counts the proofs that L1 accepts, if the node has a relayer. */
      publishedProofCounter?: PublishedProofCounter;
      telemetry?: TelemetryClient;
      /** Called with the gas limit of each proof sent, and whether it went through the relay proof forwarder. */
      onGasLimit?: (gasLimit: bigint, recordsProof: boolean) => void;
    },
    bindings?: LoggerBindings,
  ) {
    const telemetry = deps.telemetry ?? getTelemetryClient();

    this.metrics = new ProverNodePublisherMetrics(telemetry);
    this.log = createLogger('prover-node:l1-tx-publisher', bindings);

    this.rollupContract = deps.rollupContract;
    this.proofSubmissionTarget = deps.proofSubmissionTarget?.toString() ?? deps.rollupContract.address;
    this.relayProofForwarder = deps.relayProofForwarder;
    this.l1TxUtils = deps.l1TxUtils;
    this.latestState = {
      rollupContract: this.rollupContract,
      estimateGas: request => this.l1TxUtils.estimateGas(this.getSenderAddress().toString(), request),
      getFeesPerGas: () => this.l1TxUtils.getInitialFeesPerGas(),
    };
    this.publishedProofCounter = deps.publishedProofCounter;
    this.onGasLimit = deps.onGasLimit;
  }

  public getRollupContract() {
    return this.rollupContract;
  }

  public getSenderAddress() {
    return this.l1TxUtils.getSenderAddress();
  }

  /** @param revertLimit - Ends the resends, whatever the reason to send the proof again. */
  public async submitEpochProof(
    args: EpochProofSubmission,
    revertLimit?: RevertLimit,
  ): Promise<SubmitEpochProofResult> {
    const { epochNumber, fromCheckpoint, toCheckpoint } = args;
    const ctx = { epochNumber, fromCheckpoint, toCheckpoint };
    if (args.pendingProposal) {
      throw new Error('A proof that needs a pending proposal can only go in a private bundle with it');
    }

    const timer = new Timer();

    if (await this.isAlreadySubmitted(args)) {
      return 'already-submitted';
    }

    // Validate epoch proof range and hashes are correct before submitting
    const provenPrefixLength = await this.validateEpochProofSubmission(args);

    const route = await this.selectRoute(args, provenPrefixLength, ctx);
    const outcome = await this.sendAndFinishEpochProof(args, provenPrefixLength, route, timer, revertLimit);
    if (outcome !== 'without-proof') {
      return outcome;
    }
    if (args.discretionary || revertLimit?.isReached()) {
      return 'failed';
    }
    // The transaction without the proof is mined, so another one cannot land together with it.
    if (await this.isAlreadySubmitted(args)) {
      return 'already-submitted';
    }
    const newPrefixLength = await this.validateEpochProofSubmission(args);
    const data = encodeSubmission(this.getSubmitEpochProofArgs(args, newPrefixLength));
    const direct = { to: this.rollupContract.address, data, recordsProof: false };
    const directOutcome = await this.sendAndFinishEpochProof(args, newPrefixLength, direct, timer, revertLimit);
    return directOutcome === 'without-proof' ? 'failed' : directOutcome;
  }

  /** Sends a proof, again if it runs out of gas, until a transaction is mined or cannot be. */
  private async sendAndFinishEpochProof(
    args: EpochProofSubmission,
    provenPrefixLength: number,
    initialRoute: SubmissionRoute,
    timer: Timer,
    revertLimit: RevertLimit | undefined,
  ): Promise<MinedProofOutcome | 'unknown'> {
    const { epochNumber, fromCheckpoint, toCheckpoint } = args;
    const ctx = { epochNumber, fromCheckpoint, toCheckpoint };
    let route = initialRoute;
    let sent = await this.sendSubmitEpochProofTx(args, route);
    for (
      let attempt = 1;
      typeof sent === 'object' && sent.receipt.status === 'reverted' && attempt < MAX_SUBMIT_EPOCH_PROOF_ATTEMPTS;
      attempt++
    ) {
      await revertLimit?.add({ sender: this.getSenderAddress(), nonce: sent.nonce, hasProof: false });
      if (revertLimit?.isReached()) {
        break;
      }
      const retryRoute = await this.selectOutOfGasRetryRoute(args, provenPrefixLength, route, sent.gasLimit, ctx);
      if (!retryRoute) {
        break;
      }
      route = retryRoute;
      this.metrics.recordFailedTx();
      this.log.warn(`Resending epoch proof with a fresh gas limit after it ran out of gas`, {
        ...ctx,
        revertedTxHash: sent.receipt.transactionHash,
        revertedGasLimit: sent.gasLimit,
        ...pick(route, 'to', 'recordsProof', 'gasLimit', 'minimumNew'),
        attempt: attempt + 1,
      });
      sent = await this.sendSubmitEpochProofTx(args, route);
    }

    if (typeof sent !== 'object') {
      this.log.error(`Failed to mine submitEpochProof tx`, undefined, { ...ctx, outcome: sent });
      return sent;
    }
    const { receipt } = sent;
    const outcome =
      receipt.status === 'success' ? await this.finishSuccessfulTx(args, receipt, route, timer.ms(), ctx) : 'failed';
    const hasProof = outcome === 'published';
    await revertLimit?.add({ sender: this.getSenderAddress(), nonce: sent.nonce, hasProof });
    if (outcome !== 'failed') {
      return outcome;
    }
    this.metrics.recordFailedTx();
    this.log.error(`Rollup submitEpochProof tx reverted ${receipt.transactionHash}`, undefined, ctx);
    return 'failed';
  }

  /**
   * Prepares the transaction that {@link submitEpochProof} would send now, for a private channel. The gas limit is
   * estimated in the same way. Throws if the proof cannot be sent.
   * @param target - The block that it is for. Only used, and needed, if the proof goes after a pending proposal.
   * @returns The transaction, which cannot be signed as it is if it needs exits.
   * @throws L1TxNotApprovedError if it is a discretionary one that does not pay now, or that cannot have its minimum.
   */
  public async prepareEpochProof(
    args: EpochProofSubmission,
    target?: BundleTarget,
  ): Promise<PreparedEpochProof | 'already-submitted'> {
    const { epochNumber, fromCheckpoint, toCheckpoint, discretionary, pendingProposal } = args;
    if (pendingProposal && (!discretionary || !target)) {
      throw new Error('Only a discretionary proof can go after a pending proposal, and only in a known block');
    }
    const state = {
      ...(pendingProposal && target ? this.getStateAfter(pendingProposal.proposal, target) : this.latestState),
      getFeesPerGas: () => this.l1TxUtils.getFeesPerGas(),
    };
    if (await this.isAlreadySubmitted(args)) {
      return 'already-submitted';
    }
    const provenPrefixLength = await this.validateEpochProofSubmission(args, state);
    const ctx = { epochNumber, fromCheckpoint, toCheckpoint };
    const route = await this.selectRoute(args, provenPrefixLength, ctx, state);
    if (route.needsExits && pendingProposal) {
      this.log.info(`Not sending a discretionary epoch proof that needs exits after a pending proposal`, ctx);
      throw new L1TxNotApprovedError(false);
    }
    return { ...route, gasLimit: route.gasLimit ?? (await state.estimateGas(route)) };
  }

  private getStateAfter(proposal: PendingProposal, target: BundleTarget): Omit<L1State, 'getFeesPerGas'> {
    const client = createClientAfterProposal(this.l1TxUtils.client, proposal, target);
    const account = this.getSenderAddress().toString();
    return {
      rollupContract: new RollupContract(client, this.rollupContract.address),
      // A search for the limit would take too long for the next block. Only the forwarder wants more than it uses, and a
      // discretionary proof always goes through it.
      estimateGas: async ({ to, data }) => {
        const used = await client.estimateGas({ account, to, data, gas: MAX_L1_TX_LIMIT });
        const gas = minBigint(this.l1TxUtils.bumpGasLimit(used + FORWARDER_RESERVED_GAS), MAX_L1_TX_LIMIT);
        await client.call({ account, to, data, gas });
        return gas;
      },
    };
  }

  /**
   * Does what {@link submitEpochProof} does after its transaction is mined, for one that went through a private channel.
   * Never sends another one.
   */
  public async finishPreparedEpochProof(
    args: EpochProofSubmission,
    prepared: Pick<PreparedEpochProof, 'to' | 'gasLimit' | 'recordsProof'>,
    receipt: TransactionReceipt,
    durationMs: number,
    ctx: object,
  ): Promise<MinedProofOutcome> {
    this.onGasLimit?.(prepared.gasLimit, prepared.recordsProof);
    if (receipt.status === 'success') {
      return await this.finishSuccessfulTx(args, receipt, prepared, durationMs, ctx);
    }
    this.metrics.recordFailedTx();
    this.log.warn(`Rollup submitEpochProof tx from a private channel reverted ${receipt.transactionHash}`, ctx);
    return 'failed';
  }

  private async finishSuccessfulTx(
    args: EpochProofSubmission,
    receipt: TransactionReceipt,
    route: Pick<SubmissionRoute, 'to' | 'recordsProof'>,
    durationMs: number,
    ctx: object,
  ): Promise<'published' | 'without-proof'> {
    const { transactionHash } = receipt;
    if (!hasProofEvent(EthAddress.fromString(this.rollupContract.address), receipt, args)) {
      this.metrics.recordFailedTx();
      this.log.error(
        `No proof in the rollup after transaction ${transactionHash} to ${route.to} succeeded`,
        undefined,
        {
          ...ctx,
          to: route.to,
          txHash: transactionHash,
        },
      );
      return 'without-proof';
    }
    const recording = this.getRecordingStatus(receipt, route);
    this.publishedProofCounter?.countPublished(recording);
    // The proof counts even if the vault does not know about it, so there is nothing to send again.
    if (recording === 'failed') {
      this.log.warn(`The rollup accepted the epoch proof, but the relay vault did not record it`, {
        ...ctx,
        txHash: transactionHash,
      });
    }
    const calldata = await this.readCalldataStats(transactionHash);
    const stats: PublishedProofStats = {
      gasPrice: receipt.effectiveGasPrice,
      gasUsed: receipt.gasUsed,
      transactionHash,
      ...calldata,
      sender: receipt.from,
      blobDataGas: 0n,
      blobGasUsed: 0n,
      eventName: 'proof-published-to-l1',
    };
    this.log.info(`Published epoch proof to L1 rollup contract`, { ...stats, ...ctx, to: route.to });
    this.metrics.recordSubmitProof(durationMs, stats);
    return 'published';
  }

  /** The L1 node can lack the transaction for a while after it has the receipt. */
  private async readCalldataStats(txHash: Hex): Promise<CalldataStats> {
    try {
      const stats = await this.l1TxUtils.getTransactionStats(txHash);
      return stats ? pick(stats, 'calldataGas', 'calldataSize') : {};
    } catch (err) {
      this.log.verbose(`Cannot read the calldata of proof transaction ${txHash}`, {
        reason: describeErrorWithoutUrls(err),
      });
      return {};
    }
  }

  /** Returns whether L1 already has a proof of this prover that makes this one useless. */
  private async isAlreadySubmitted(args: EpochProofSubmission): Promise<boolean> {
    const { epochNumber, fromCheckpoint, toCheckpoint } = args;
    const ctx = { epochNumber, fromCheckpoint, toCheckpoint };

    // The rollup reverts on a second submission from the same prover for the same epoch and length, so don't
    // spend gas on one. Reachable when re-running an epoch we have already submitted a proof for, which is
    // not a failure: our reward shares for it are already registered. The one exception is a full-epoch proof
    // replacing a non-full registration, which is the only way to get the activity-score increase for the epoch.
    const { registered, isUseless, proverId, length } = await readRegistration(this.rollupContract, args);
    if (isUseless) {
      this.log.warn(`Skipping epoch proof submission as prover already submitted a proof for this epoch`, {
        ...ctx,
        proverId,
        length,
      });
      return true;
    }
    if (registered) {
      // L1 did not count the earlier proof as covering the whole epoch when it was submitted, e.g. it was sent
      // while the epoch was still open: our own partial proof, or a third party proving under our prover id.
      // If L1 does not count this proof as full either, the rollup rejects it and this returns 'failed' rather than
      // 'already-submitted'. That is unlikely: a full session only starts once the epoch is complete, and proving a
      // whole epoch takes long enough that the proof lands after the epoch has closed on L1. The remaining case is
      // an under-attested checkpoint of the epoch still pending after our range when we resend. Gas estimation
      // catches the revert before anything is sent.
      this.log.warn(`Resubmitting full epoch proof to replace a non-full registration of the same length`, {
        ...ctx,
        proverId,
        length,
      });
    }
    return false;
  }

  private async validateEpochProofSubmission(
    args: Omit<EpochProofSubmission, 'epochNumber'>,
    { rollupContract } = this.latestState,
  ): Promise<number> {
    const { fromCheckpoint, toCheckpoint, publicInputs, batchedBlobInputs, attestations, kind } = args;

    // Check that the checkpoint numbers match the expected epoch to be proven
    const { pending, proven } = await rollupContract.getTips();
    // A partial proof shorter than what is already proven earns nothing: rewards go only to provers holding
    // shares in the epoch's longest proven length, which a shorter range can never reach. A full-epoch proof
    // always matches that length, and the rollup accepts any proof whose predecessor is proven, so it still
    // registers our shares once the proven tip has run past this epoch entirely (another prover proving into a
    // later one) and stays worth sending until the epoch's submission window closes.
    if (kind === 'partial' && proven > toCheckpoint) {
      throw new Error(
        `Cannot submit epoch proof for ${fromCheckpoint}-${toCheckpoint} as proven checkpoint is ${proven}`,
      );
    }
    // toCheckpoint can't be greater than pending
    if (toCheckpoint > pending) {
      throw new Error(
        `Cannot submit epoch proof for ${fromCheckpoint}-${toCheckpoint} as proposed checkpoint is ${pending}`,
      );
    }

    // Check the archive for the immediate checkpoint before the epoch
    const checkpointLog = await rollupContract.getCheckpoint(CheckpointNumber(fromCheckpoint - 1));
    if (!publicInputs.previousArchiveRoot.equals(checkpointLog.archive)) {
      throw new Error(
        `Previous archive root mismatch: ${publicInputs.previousArchiveRoot.toString()} !== ${checkpointLog.archive.toString()}`,
      );
    }

    // Check the archive for the last checkpoint in the epoch
    const endCheckpointLog = await rollupContract.getCheckpoint(toCheckpoint);
    if (!publicInputs.endArchiveRoot.equals(endCheckpointLog.archive)) {
      throw new Error(
        `End archive root mismatch: ${publicInputs.endArchiveRoot.toString()} !== ${endCheckpointLog.archive.toString()}`,
      );
    }

    // The rollup only checks the attestations of the last checkpoint in the range, against the hash it stored
    // when that checkpoint was proposed. Checking it here turns a byte-level divergence into a named error
    // instead of an opaque `Rollup__InvalidAttestations` revert once the tx is mined.
    const submittedAttestationsHash = computeAttestationsHash(attestations);
    if (submittedAttestationsHash !== endCheckpointLog.attestationsHash.toString()) {
      throw new Error(
        `Attestations hash mismatch for checkpoint ${toCheckpoint}: ` +
          `${submittedAttestationsHash} !== ${endCheckpointLog.attestationsHash.toString()}`,
      );
    }

    // Check the batched blob inputs from the root rollup against the batched blob computed in ts
    const finalBlobAccumulator = batchedBlobInputs.toFinalBlobAccumulator();
    if (!publicInputs.blobPublicInputs.equals(finalBlobAccumulator)) {
      throw new Error(
        `Batched blob mismatch: ${inspect(publicInputs.blobPublicInputs)} !== ${inspect(finalBlobAccumulator)}`,
      );
    }

    // Compare the public inputs computed by the contract with the ones injected
    const rollupPublicInputs = await rollupContract.getEpochProofPublicInputs(this.getEpochProofPublicInputsArgs(args));
    const argsPublicInputs = [...publicInputs.toFields()];

    if (!areArraysEqual(rollupPublicInputs, argsPublicInputs, (a, b) => a.equals(b))) {
      throw await reportPublicInputsMismatch({
        rollupPublicInputs,
        argsPublicInputs,
        fromCheckpoint,
        toCheckpoint,
        rollupContract,
        log: this.log,
      });
    }

    // The production rollup advances the proven tip and accounts for rewards atomically. A later proof may
    // advance it further before inclusion; the contract accepts any already-proven prefix, including a shorter one.
    return Math.max(0, proven - fromCheckpoint + 1);
  }

  /**
   * Estimates what submitting the epoch proof would have cost on L1 without actually sending it.
   * Runs the same validation as `submitEpochProof`, encodes the calldata, estimates gas, and records metrics.
   * Used when proof publishing is disabled (e.g. PROVER_NODE_DISABLE_PROOF_PUBLISH=true on mainnet).
   */
  public async analyzeEpochProofSubmission(args: {
    epochNumber: EpochNumber;
    fromCheckpoint: CheckpointNumber;
    toCheckpoint: CheckpointNumber;
    publicInputs: RootRollupPublicInputs;
    proof: Proof;
    batchedBlobInputs: BatchedBlob;
    attestations: ViemCommitteeAttestations;
    headers: CheckpointHeader[];
    /** Whether the range covers the whole epoch. Governs whether an already-overtaken proof is still worth sending. */
    kind: 'full' | 'partial';
  }): Promise<void> {
    const { epochNumber, fromCheckpoint, toCheckpoint } = args;

    const provenPrefixLength = await this.validateEpochProofSubmission(args);

    const senderAddress = this.l1TxUtils.getSenderAddress();

    const route = await this.selectRoute(args, provenPrefixLength, { epochNumber, fromCheckpoint, toCheckpoint });
    const [gasLimit, feesPerGas, latestBlock] = await Promise.all([
      route.gasLimit ?? this.l1TxUtils.estimateGas(senderAddress.toString(), route),
      this.l1TxUtils.getFeesPerGas(),
      this.l1TxUtils.client.getBlock({ blockTag: 'latest' }),
    ]);

    const baseFeePerGas = latestBlock.baseFeePerGas ?? 0n;
    const { maxPriorityFeePerGas } = feesPerGas;

    const effectiveFeePerGas = baseFeePerGas + maxPriorityFeePerGas;
    const estimatedTotalFee = gasLimit * effectiveFeePerGas;

    const stats: EstimatedSubmitProofStats = {
      gasLimit,
      baseFeePerGas,
      maxPriorityFeePerGas,
      estimatedTotalFee,
    };

    this.log.info(`Estimated epoch proof submission cost (not submitted)`, {
      epochNumber,
      fromCheckpoint,
      toCheckpoint,
      gasLimit: gasLimit.toString(),
      baseFeePerGas: formatGwei(baseFeePerGas),
      maxPriorityFeePerGas: formatGwei(maxPriorityFeePerGas),
      estimatedTotalFeeEth: formatEther(estimatedTotalFee),
    });

    this.metrics.recordEstimatedSubmitProof(stats);
  }

  /**
   * Chooses where a proof goes, and encodes it. This has to be known before sending anything, since a second transaction
   * could land together with the first one.
   */
  private async selectRoute(
    args: SubmissionInputs,
    provenPrefixLength: number,
    ctx: object,
    state = this.latestState,
  ): Promise<SubmissionRoute> {
    const submitArgs = this.getSubmitEpochProofArgs(args, provenPrefixLength);
    if (args.discretionary) {
      const added = args.toCheckpoint - args.fromCheckpoint + 1 - provenPrefixLength;
      const { feeAssetPriceModifier } = args.pendingProposal?.proposal ?? {};
      return await this.selectGuardedRoute(
        submitArgs,
        args.discretionary,
        { added, feeAssetPriceModifier },
        ctx,
        state,
      );
    }
    const data = encodeSubmission(submitArgs);
    const direct = { to: this.proofSubmissionTarget, data, recordsProof: false };
    if (!this.relayProofForwarder) {
      return direct;
    }
    const route = await this.findForwarderRoute(data, state);
    if ('problem' in route) {
      const message = `Sending an epoch proof without recording it in the relay vault, since ${route.problem}`;
      if (route.isUnexpected) {
        this.log.error(message, undefined, { ...ctx });
      } else {
        this.log.warn(message, ctx);
      }
      return direct;
    }
    return route;
  }

  /**
   * Prepares a proof that only pays if it adds enough checkpoints. It never goes out in a transaction that would do
   * without them, so if the forwarder cannot be used it is not sent.
   * @param effect.added - How many checkpoints it would add now.
   * @param effect.feeAssetPriceModifier - What the proposal in front of it changes the price of the fee asset by.
   */
  private async selectGuardedRoute(
    submitArgs: SubmitProofArgs,
    { approveCost }: DiscretionarySubmission,
    { added, feeAssetPriceModifier }: { added: number; feeAssetPriceModifier: bigint | undefined },
    ctx: object,
    state: L1State,
  ): Promise<SubmissionRoute> {
    const refuse = (reason: string) => {
      this.log.info(`Not sending a discretionary epoch proof, since ${reason}`, ctx);
      return new L1TxNotApprovedError(false);
    };
    if (added < 1) {
      throw refuse('its checkpoints are already proven');
    }
    // With the highest minimum that works now. Any lower one takes the same gas, and works too.
    const route = await this.findForwarderRoute(encodeSubmission(submitArgs, added), state);
    if ('problem' in route) {
      throw refuse(route.problem);
    }
    const { maxFeePerGas } = await state.getFeesPerGas();
    const approval = await approveCost(
      { gasLimit: route.gasLimit, maxFeePerGas, recordsProof: true, feeAssetPriceModifier },
      { phase: 'quote' },
    );
    if (!approval) {
      throw refuse('its cost was not approved');
    }
    if ('needsExits' in approval) {
      return { ...route, minimumNew: added, needsExits: true };
    }
    const { minimumNew } = approval;
    if (!(minimumNew >= 1 && minimumNew <= added)) {
      throw refuse(`it adds ${added} checkpoints and has to add ${minimumNew}`);
    }
    return { ...route, data: encodeSubmission(submitArgs, minimumNew), minimumNew };
  }

  /** Returns how to send a proof through the relay proof forwarder, or why it cannot go through it from this account. */
  private async findForwarderRoute(data: Hex, state: L1State): Promise<PreparedEpochProof | ForwarderProblem> {
    const check = await this.relayProofForwarder?.check();
    if (!check || 'problem' in check) {
      return { problem: `the forwarder cannot be used: ${check?.problem ?? 'there is none'}` };
    }
    const to = check.forwarder.toString();
    try {
      const gasLimit = await state.estimateGas({ to, data });
      const [fees, balance] = await Promise.all([state.getFeesPerGas(), this.l1TxUtils.getSenderBalance()]);
      const required = (computeSendCost(fees, { gasLimit, blobCount: 0 }) * FORWARDER_FEE_MARGIN_PERCENTAGE) / 100n;
      return balance >= required
        ? { to, data, recordsProof: true, gasLimit }
        : {
            problem:
              `publisher ${this.getSenderAddress()} has ${formatEther(balance)} ETH and needs ` +
              `${formatEther(required)} ETH for that`,
          };
    } catch (err) {
      const reason =
        tryDecodeRevertReason(getNestedErrorData(err), [...ErrorsAbi, ...RELAY_PROOF_FORWARDER_ABI]) ??
        describeErrorWithoutUrls(err);
      return { problem: `estimating its gas through the forwarder at ${to} failed: ${reason}`, isUnexpected: true };
    }
  }

  /** Returns whether a transaction whose proof the rollup accepted also told the relay vault about it. */
  private getRecordingStatus(
    receipt: TransactionReceipt,
    { to, recordsProof }: Pick<SubmissionRoute, 'to' | 'recordsProof'>,
  ): ProofRecordingStatus {
    if (!recordsProof) {
      return 'bypassed';
    }
    const logs = receipt.logs.filter(log => isAddressEqual(log.address, to));
    const errors = parseEventLogs({ abi: RELAY_PROOF_FORWARDER_ABI, eventName: 'ProofNotRecorded', logs });
    return errors.length > 0 ? 'failed' : 'forwarded';
  }

  private async sendSubmitEpochProofTx(
    args: SubmissionInputs,
    { to, data, recordsProof, gasLimit, minimumNew, needsExits }: SubmissionRoute,
  ): Promise<{ receipt: TransactionReceipt; gasLimit: bigint; nonce: number } | 'failed' | 'unknown'> {
    if (needsExits) {
      this.log.info(`Not sending an epoch proof that needs exits, since it would go alone`, {
        toCheckpoint: args.toCheckpoint,
      });
      throw new L1TxNotApprovedError(false);
    }
    this.log.info(`Submitting epoch proof to L1 rollup contract`, {
      proofSize: args.proof.withoutPublicInputs().length,
      fromCheckpoint: args.fromCheckpoint,
      toCheckpoint: args.toCheckpoint,
      to,
      recordsProof,
      gasLimit,
      minimumNew,
    });
    try {
      const gasConfig = { ...(gasLimit !== undefined && { gasLimit }), txTimeoutAt: args.deadline };
      const spendingControl = this.makeSpendingControl(args, { recordsProof, minimumNew });
      const opts = { spendingControl, followUnansweredSend: true, purpose: getProofPurpose(args) };
      const { receipt, state } = await this.l1TxUtils.sendAndMonitorTransaction(
        { to, data },
        gasConfig,
        /*blobInputs*/ undefined,
        opts,
      );
      this.onGasLimit?.(state.gasLimit, recordsProof);
      if (receipt.status !== 'success') {
        const errorMsg = await this.l1TxUtils.tryGetErrorFromRevertedTx(
          data,
          { ...decodeCall(data), abi: SUBMIT_PROOF_ABI, address: to },
          /*blobInputs*/ undefined,
          /*stateOverride*/ [],
        );
        this.log.error(`Rollup submit epoch proof tx reverted with ${errorMsg ?? 'unknown error'}`, undefined, {
          txHash: receipt.transactionHash,
          gasUsed: receipt.gasUsed,
          gasLimit: state.gasLimit,
        });
      }
      return { receipt, gasLimit: state.gasLimit, nonce: state.nonce };
    } catch (err) {
      if (err instanceof L1TxNotApprovedError) {
        throw err;
      }
      this.log.error(`Rollup submit epoch proof failed`, err);
      return err instanceof L1TxTimeoutError ? 'unknown' : 'failed';
    }
  }

  /** Returns what decides on the costs of a proof, or undefined if it goes at any. */
  private makeSpendingControl(
    args: SubmissionInputs,
    { recordsProof, minimumNew }: Pick<SubmissionRoute, 'recordsProof' | 'minimumNew'>,
  ): L1TxSpendingControl | undefined {
    const { discretionary } = args;
    const limit = getSpendLimit(args, {});
    if (!discretionary && !limit) {
      return undefined;
    }
    return {
      approve: async ({ gasLimit, feesPerGas: { maxFeePerGas } }, { phase, attemptId }) =>
        !discretionary ||
        (minimumNew !== undefined &&
          (await isApprovedOnTerms(
            discretionary,
            { gasLimit, maxFeePerGas, recordsProof, isPublic: true },
            { phase, attemptId, minimumNew },
          ))),
      onNotSent: discretionary?.onNotSent,
      reserve:
        limit &&
        (({ gasLimit, feesPerGas: { maxFeePerGas }, nonce }) =>
          this.reserveSpend(limit, { sender: this.getSenderAddress(), nonce, maxSpend: gasLimit * maxFeePerGas })),
      isAbandoned: () => discretionary?.isAbandoned() ?? false,
    };
  }

  /** Records what a transaction can cost before it is signed. Returns false if it does not fit, or cannot be recorded. */
  private async reserveSpend(limit: Pick<ProofSpendLimit, 'holdProofs'>, spend: NonceSpend): Promise<boolean> {
    const result = await limit.holdProofs([spend]);
    if ('problem' in result) {
      return false;
    }
    using held = result;
    try {
      await held.commit();
      return true;
    } catch (err) {
      this.log.warn(`Not sending a proof, since what it can cost was not recorded: ${describeErrorWithoutUrls(err)}`);
      return false;
    }
  }

  /**
   * Returns how to resend a reverted proof tx, or undefined if it should not be resent.
   *
   * L1 state changes between our estimate and inclusion can raise the proof's gas cost without invalidating it. A
   * receipt does not say why a tx reverted, so a proof is resent only if a fresh estimate at the latest state succeeds
   * and asks for more gas than the reverted tx had: a revert the rollup would repeat fails the estimate, and a revert
   * that was not out of gas gets no larger limit.
   *
   * If the relay proof forwarder cannot be used any more, e.g. since the account paid for the reverted tx, the proof goes
   * straight to the rollup. That takes less gas, so then it is enough that the estimate succeeds. A discretionary proof
   * never does, and needs a new approval.
   */
  private async selectOutOfGasRetryRoute(
    args: SubmissionInputs,
    provenPrefixLength: number,
    reverted: SubmissionRoute,
    revertedGasLimit: bigint,
    ctx: object,
  ): Promise<SubmissionRoute | undefined> {
    try {
      const { gasLimit: _, ...revertedRoute } = reverted;
      const route: SubmissionRoute = reverted.recordsProof
        ? await this.selectRoute(args, provenPrefixLength, ctx)
        : revertedRoute;
      const gasLimit = route.gasLimit ?? (await this.l1TxUtils.estimateGas(this.getSenderAddress().toString(), route));
      return route.to !== reverted.to || gasLimit > revertedGasLimit ? { ...route, gasLimit } : undefined;
    } catch (err) {
      this.log.warn(`Not resending reverted epoch proof: gas estimation fails at the latest state`, { ...ctx, err });
      return undefined;
    }
  }

  private getEpochProofPublicInputsArgs(args: {
    fromCheckpoint: CheckpointNumber;
    toCheckpoint: CheckpointNumber;
    publicInputs: RootRollupPublicInputs;
    batchedBlobInputs: BatchedBlob;
    attestations: ViemCommitteeAttestations;
    headers: CheckpointHeader[];
  }) {
    // Returns arguments for EpochProofLib.sol -> getEpochProofPublicInputs()
    return [
      BigInt(args.fromCheckpoint) /*_start*/,
      BigInt(args.toCheckpoint) /*_end*/,
      {
        previousArchive: args.publicInputs.previousArchiveRoot.toString(),
        endArchive: args.publicInputs.endArchiveRoot.toString(),
        outHash: args.publicInputs.outHash.toString(),
        previousInboxRollingHash: args.publicInputs.previousInboxRollingHash.toString(),
        endInboxRollingHash: args.publicInputs.endInboxRollingHash.toString(),
        proverId: EthAddress.fromField(args.publicInputs.constants.proverId).toString(),
      } /*_args*/,
      args.headers.map(header => header.toViem()) /*_headers*/,
      getEthBlobEvaluationInputs(args.batchedBlobInputs) /*_blobPublicInputs*/,
    ] as const;
  }

  private getSubmitEpochProofArgs(
    args: {
      fromCheckpoint: CheckpointNumber;
      toCheckpoint: CheckpointNumber;
      publicInputs: RootRollupPublicInputs;
      proof: Proof;
      batchedBlobInputs: BatchedBlob;
      attestations: ViemCommitteeAttestations;
      headers: CheckpointHeader[];
    },
    provenPrefixLength: number,
  ) {
    // Returns arguments for EpochProofLib.sol -> submitEpochRootProof()
    const proofHex: Hex = bufferToHex(args.proof.withoutPublicInputs());
    const argsArray = this.getEpochProofPublicInputsArgs(args);
    return {
      start: argsArray[0],
      end: argsArray[1],
      args: argsArray[2],
      provenCheckpointFees: argsArray[3]
        .slice(0, provenPrefixLength)
        .map(({ coinbase, accumulatedFees }) => ({ coinbase, accumulatedFees })),
      headers: argsArray[3].slice(provenPrefixLength),
      attestations: args.attestations,
      blobInputs: argsArray[4],
      proof: proofHex,
    };
  }
}

/** Encodes the submission of a proof, which fails if it adds fewer checkpoints than the minimum, if there is one. */
function encodeSubmission(args: SubmitProofArgs, minimumNew?: number): Hex {
  return minimumNew === undefined
    ? encodeFunctionData({ abi: RollupAbi, functionName: 'submitEpochRootProof', args: [args] })
    : encodeFunctionData({
        abi: GUARDED_PROOF_ABI,
        functionName: 'submitEpochRootProofGuarded',
        args: [args, BigInt(minimumNew)],
      });
}

function decodeCall(data: Hex): { functionName: string; args: readonly unknown[] } {
  const { functionName, args = [] } = decodeFunctionData({ abi: SUBMIT_PROOF_ABI, data });
  return { functionName, args };
}

/**
 * Decodes a `Root rollup public inputs mismatch`, fetches the on-chain CheckpointLog for any
 * mismatching `checkpointHeaderHashes[i]`, emits a structured error log, and returns a thrown-ready
 * Error with a human-readable summary.
 *
 * Layout of `RootRollupPublicInputs.toFields()`:
 *   [0]                   previousArchiveRoot
 *   [1]                   endArchiveRoot
 *   [2]                   outHash
 *   [3]                   previousInboxRollingHash
 *   [4]                   endInboxRollingHash
 *   [5 .. 5+N-1]          checkpointHeaderHashes[i] for i in 0..N-1   (N = MAX_CHECKPOINTS_PER_EPOCH)
 *   [5+N .. 5+3N-1]       fees[i] = (recipient, value) for i in 0..N-1
 *   [5+3N .. 5+3N+4]      EpochConstantData (chainId, version, vkTreeRoot, protocolContractsHash, proverId)
 *   [5+3N+5 ..]           blobPublicInputs (FinalBlobAccumulator)
 */
async function reportPublicInputsMismatch(input: {
  rollupPublicInputs: readonly Fr[];
  argsPublicInputs: readonly Fr[];
  fromCheckpoint: CheckpointNumber;
  toCheckpoint: CheckpointNumber;
  rollupContract: RollupContract;
  log: Logger;
}): Promise<Error> {
  const { rollupPublicInputs, argsPublicInputs, fromCheckpoint, toCheckpoint, rollupContract, log } = input;
  const N = MAX_CHECKPOINTS_PER_EPOCH;
  const headerHashesStart = 5;
  const constantsStart = headerHashesStart + 3 * N;
  const blobStart = constantsStart + 5;
  const constantLabels = ['chainId', 'version', 'vkTreeRoot', 'protocolContractsHash', 'proverId'];

  const diffs: { index: number; label: string; rollup: Fr; computed: Fr; checkpointIndex?: number }[] = [];
  const len = Math.max(rollupPublicInputs.length, argsPublicInputs.length);
  for (let i = 0; i < len; i++) {
    const a = rollupPublicInputs[i] ?? Fr.ZERO;
    const b = argsPublicInputs[i] ?? Fr.ZERO;
    if (a.equals(b)) {
      continue;
    }
    let label: string;
    let checkpointIndex: number | undefined;
    if (i === 0) {
      label = 'previousArchiveRoot';
    } else if (i === 1) {
      label = 'endArchiveRoot';
    } else if (i === 2) {
      label = 'outHash';
    } else if (i === 3) {
      label = 'previousInboxRollingHash';
    } else if (i === 4) {
      label = 'endInboxRollingHash';
    } else if (i < headerHashesStart + N) {
      checkpointIndex = i - headerHashesStart;
      label = `checkpointHeaderHashes[${checkpointIndex}]`;
    } else if (i < headerHashesStart + 3 * N) {
      const feePairIndex = i - (headerHashesStart + N);
      const feeIndex = Math.floor(feePairIndex / 2);
      const sub = feePairIndex % 2 === 0 ? 'recipient' : 'value';
      label = `fees[${feeIndex}].${sub}`;
    } else if (i < blobStart) {
      label = `constants.${constantLabels[i - constantsStart]}`;
    } else {
      label = `blobPublicInputs[${i - blobStart}]`;
    }
    diffs.push({ index: i, label, rollup: a, computed: b, checkpointIndex });
  }

  // For each mismatching checkpointHeaderHash, fetch the L1 CheckpointLog so the operator can
  // see what was published on-chain alongside the prover's recomputed hash.
  const onChainCheckpoints = await Promise.all(
    diffs
      .filter(d => d.checkpointIndex !== undefined)
      .map(async d => {
        const checkpointNumber = CheckpointNumber(fromCheckpoint + d.checkpointIndex!);
        try {
          const cp = await rollupContract.getCheckpoint(checkpointNumber);
          return { checkpointIndex: d.checkpointIndex!, checkpointNumber, headerHash: cp.headerHash.toString() };
        } catch (err) {
          return { checkpointIndex: d.checkpointIndex!, checkpointNumber, error: (err as Error).message };
        }
      }),
  );

  log.error(`Root rollup public inputs mismatch`, undefined, {
    fromCheckpoint,
    toCheckpoint,
    numDiffs: diffs.length,
    diffs: diffs.map(d => ({
      index: d.index,
      label: d.label,
      rollup: d.rollup.toString(),
      computed: d.computed.toString(),
    })),
    onChainCheckpoints,
  });

  const fmt = (inputs: readonly Fr[]) => inputs.map(x => x.toString()).join(', ');
  const summary = diffs.map(d => `[${d.index} ${d.label}] L1=${d.rollup} prover=${d.computed}`).join('\n');
  return new Error(
    `Root rollup public inputs mismatch (${diffs.length} fields differ):\n${summary}\n` +
      `Rollup:  ${fmt(rollupPublicInputs)}\nComputed:${fmt(argsPublicInputs)}`,
  );
}

/**
 * Returns whether the rollup says that it accepted a proof in a transaction. One can succeed without that, e.g. if an L1
 * reorg took back the contract that it was sent to.
 */
export function hasProofEvent(
  rollup: EthAddress,
  { logs }: Pick<TransactionReceipt, 'logs'>,
  { toCheckpoint, publicInputs }: Pick<EpochProofSubmission, 'toCheckpoint' | 'publicInputs'>,
): boolean {
  const proverId = EthAddress.fromField(publicInputs.constants.proverId).toString();
  return (
    parseEventLogs({
      abi: RollupAbi,
      eventName: 'L2ProofVerified',
      args: { checkpointNumber: BigInt(toCheckpoint), proverId },
      logs: logs.filter(({ address }) => isAddressEqual(address, rollup.toString())),
    }).length > 0
  );
}

/** Reads whether L1 has a proof of the prover for the same checkpoints, and whether that makes this one useless. */
export async function readRegistration(
  rollup: Pick<RollupContract, 'getHasSubmittedProof' | 'getHasSubmittedFullEpochProof'>,
  {
    epochNumber,
    fromCheckpoint,
    toCheckpoint,
    publicInputs,
    kind,
  }: Pick<EpochProofSubmission, 'epochNumber' | 'fromCheckpoint' | 'toCheckpoint' | 'publicInputs' | 'kind'>,
) {
  const proverId = EthAddress.fromField(publicInputs.constants.proverId);
  const length = toCheckpoint - fromCheckpoint + 1;
  const [registered, registeredFullEpoch] = await Promise.all([
    rollup.getHasSubmittedProof(epochNumber, length, proverId),
    rollup.getHasSubmittedFullEpochProof(epochNumber, length, proverId),
  ]);
  return { registered, isUseless: registeredFullEpoch || (registered && kind === 'partial'), proverId, length };
}
