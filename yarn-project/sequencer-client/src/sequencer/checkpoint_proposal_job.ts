import { type EpochCache, PROPOSER_PIPELINING_SLOT_OFFSET, requireStableCommittee } from '@aztec-labs/epoch-cache';
import { SimulationOverridesBuilder, type SimulationOverridesPlan } from '@aztec-labs/ethereum/contracts';
import type { L1FeeAnalyzer } from '@aztec-labs/ethereum/l1-fee-analysis';
import type { L1GasPriceAboveCap } from '@aztec-labs/ethereum/l1-tx-utils';
import {
  BlockNumber,
  CheckpointNumber,
  EpochNumber,
  IndexWithinCheckpoint,
  SlotNumber,
} from '@aztec-labs/foundation/branded-types';
import { randomInt } from '@aztec-labs/foundation/crypto/random';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { InterruptError, TimeoutError } from '@aztec-labs/foundation/error';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { Signature } from '@aztec-labs/foundation/eth-signature';
import { filter } from '@aztec-labs/foundation/iterator';
import { type LogData, type Logger, type LoggerBindings, createLogger } from '@aztec-labs/foundation/log';
import { InterruptibleSleep } from '@aztec-labs/foundation/sleep';
import { type DateProvider, Timer, executeTimeout } from '@aztec-labs/foundation/timer';
import { type TypedEventEmitter, isErrorClass } from '@aztec-labs/foundation/types';
import type { P2P } from '@aztec-labs/p2p';
import type { SlasherClientInterface } from '@aztec-labs/slasher';
import {
  type BlockHash,
  CommitteeAttestation,
  CommitteeAttestationsAndSigners,
  L2Block,
  type L2BlockSink,
  type L2BlockSource,
  type ProposedCheckpointSink,
  type ValidateCheckpointResult,
} from '@aztec-labs/stdlib/block';
import {
  type Checkpoint,
  type ProposedCheckpointData,
  buildCheckpointSimulationOverridesPlan,
  getPreviousCheckpointInboxRollingHash,
  getPreviousCheckpointOutHashes,
  validateCheckpoint,
} from '@aztec-labs/stdlib/checkpoint';
import { computeQuorum, getLastL1SlotTimestampForL2Slot, getTimestampForSlot } from '@aztec-labs/stdlib/epoch-helpers';
import { Gas, type RollupFeeConfigProvider } from '@aztec-labs/stdlib/gas';
import {
  type BlockBuilderOptions,
  InsufficientValidTxsError,
  type ResolvedSequencerConfig,
  type WorldStateSynchronizer,
} from '@aztec-labs/stdlib/interfaces/server';
import type { InboxMessagePrefixRef, InboxMessageRange, L1ToL2MessageSource } from '@aztec-labs/stdlib/messaging';
import type {
  BlockProposal,
  BlockProposalOptions,
  CheckpointAttestation,
  CheckpointProposal,
  CheckpointProposalOptions,
  CoordinationSignatureContext,
} from '@aztec-labs/stdlib/p2p';
import { getCoordinationSignatureTypedData, orderAttestations, trimAttestations } from '@aztec-labs/stdlib/p2p';
import type { CheckpointHeader } from '@aztec-labs/stdlib/rollup';
import type { L2BlockBuiltStats } from '@aztec-labs/stdlib/stats';
import type { ProposerTimetable, SubslotSelection } from '@aztec-labs/stdlib/timetable';
import { AppendOnlyTreeSnapshot } from '@aztec-labs/stdlib/trees';
import { type FailedTx, Tx } from '@aztec-labs/stdlib/tx';
import { AttestationTimeoutError } from '@aztec-labs/stdlib/validators';
import { Attributes, type Traceable, type Tracer, trackSpan } from '@aztec-labs/telemetry-client';
import { CheckpointBuilder, type FullNodeCheckpointsBuilder, type ValidatorClient } from '@aztec-labs/validator-client';
import { DutyAlreadySignedError, SlashingProtectionError } from '@aztec-labs/validator-ha-signer/errors';
import { DutyType } from '@aztec-labs/validator-ha-signer/types';

import type { GlobalVariableBuilder } from '../global_variable_builder/global_builder.js';
import type {
  InvalidateCheckpointRequest,
  SendRequestsResult,
  SequencerPublisher,
} from '../publisher/sequencer-publisher.js';
import { hasAttestationManipulation, manipulateAttestations } from './attestation_manipulation.js';
import { CheckpointInboxConsumption } from './checkpoint_inbox_consumption.js';
import type { CheckpointProposalJobMetricsRecorder } from './checkpoint_proposal_job_metrics.js';
import type { CheckpointProposalJobTestHooks } from './checkpoint_proposal_job_test_hooks.js';
import { CheckpointVoter } from './checkpoint_voter.js';
import { SequencerInterruptedError } from './errors.js';
import type { SequencerEvents } from './events.js';
import type { InboxEndpointResolver } from './inbox_message_selection.js';
import type { SequencerMetrics } from './metrics.js';
import type { RequestsTracker } from './requests_tracker.js';
import type { SequencerRollupConstants } from './types.js';
import { SequencerState } from './utils.js';

/** How much time to sleep while waiting for min transactions to accumulate for a block */
const TXS_POLLING_MS = 500;
const ARCHIVER_SYNC_POLLING_MS = 200;

/** An empty transaction stream, for a block built over Inbox messages alone. */
async function* noTransactions(): AsyncGenerator<Tx> {}

/** An integrated preflight did not deliver a usable verdict before the deadline of the phase it serves. */
class PreflightDeadlineError extends Error {
  constructor(public readonly deadline: Date) {
    super(`Checkpoint preflight did not complete before its deadline at ${deadline.toISOString()}`);
    this.name = 'PreflightDeadlineError';
  }
}

/** Result from proposeCheckpoint when a checkpoint was successfully built and broadcast. */
type CheckpointProposalBroadcast = {
  checkpoint: Checkpoint;
  proposal: CheckpointProposal;
  blockProposedAt: number;
  /** Cumulative Inbox message count the checkpoint consumed through, for the pre-publication preflight. */
  consumedTotalMsgCount: bigint;
  /**
   * Chain state overrides built once per slot in proposeCheckpoint. Carries the pending parent override (archive +
   * slot + fee header) for pipelining, or the invalidation pending override when rolling back. Consumed by the
   * pre-gossip publisher.validateCheckpointHeaderAndInbox preflight, and the source of the proven pin the
   * pre-publication preflight keeps.
   */
  simulationOverridesPlan: SimulationOverridesPlan | undefined;
};

/** What proposeCheckpoint produced: a checkpoint broadcast to the committee, or, in fisherman mode, one only built. */
type CheckpointProposalOutcome =
  | ({ kind: 'broadcast' } & CheckpointProposalBroadcast)
  | { kind: 'built-only'; checkpoint: Checkpoint };

/** Result after attestation collection and signing, ready for L1 submission. */
type CheckpointProposalResult = {
  checkpoint: Checkpoint;
  attestations: CommitteeAttestationsAndSigners;
  attestationsSignature: Signature;
  /** Sequence number of the Inbox bucket the checkpoint's rolling hash corresponds to; the L1 `propose` lookup aid. */
  bucketHint: bigint;
};

/** Outcome of building a single block: built, skipped for lack of (valid) txs, or failed with an error. */
type BlockBuildAttempt =
  | { kind: 'built'; block: L2Block; usedTxs: Tx[] }
  | { kind: 'skipped'; reason: 'insufficient-txs' | 'insufficient-valid-txs' }
  | { kind: 'failed'; error: Error };

/**
 * Outcome of the block-building loop: the blocks built for the checkpoint, or an abort that discards them all. An
 * abort has already been reported (checkpoint event, warning and metric); the caller only has to give up the slot.
 */
type BlockBuildingResult =
  | {
      aborted: false;
      blocksInCheckpoint: L2Block[];
      /** The last block's proposal, held back to travel with the checkpoint proposal instead of being gossiped. */
      blockPendingBroadcast: BlockProposal | undefined;
    }
  | { aborted: true };

/**
 * Outcome of enqueueing a checkpoint invalidation: the enqueued request (undefined when there was nothing left to
 * invalidate), or a failure to simulate it.
 */
type InvalidationOutcome = { failed: false; request: InvalidateCheckpointRequest | undefined } | { failed: true };

/**
 * Handles the execution of a checkpoint proposal after the initial preparation phase.
 * This includes building blocks, collecting attestations, and publishing the checkpoint to L1,
 * as well as enqueueing votes for slashing and governance proposals. This class is created from
 * the Sequencer once the check for being the proposer for the slot has succeeded.
 */
export class CheckpointProposalJob implements Traceable {
  // Cleanup must await vote preparation even when fisherman mode skips submission or checkpoint building throws.
  private votePreparation: Promise<unknown>[] = [];
  private submission: Promise<unknown> = Promise.resolve();
  private feeStrategyComparison: ReturnType<L1FeeAnalyzer['getStrategyComparison']> | undefined;

  protected readonly log: Logger;
  private readonly checkpointEventLog: Logger;

  private readonly interruptibleSleep = new InterruptibleSleep();
  private interrupted = false;

  /**
   * Hash of this checkpoint's first block once it is in the local archiver, until the checkpoint itself is handed to
   * the archiver. While set, giving the checkpoint up leaves blocks on the local chain that no checkpoint will cover.
   */
  private unclaimedFirstBlockHash: BlockHash | undefined;
  /** Whether an HA peer holds one of this slot's signing duties, and so may be proposing the blocks pushed here. */
  private yieldedToHAPeer = false;

  /**
   * Invalidation enqueued by the parent check for the bad checkpoint L1 holds right above our parent when the bundle is
   * about to be sent, whether the build already saw it or it landed later. It is the only invalidation sent ahead of our
   * proposal: one created at build time could target a checkpoint that was replaced in the meantime.
   */
  private parentInvalidation: InvalidateCheckpointRequest | undefined;

  private getSignatureContext(): CoordinationSignatureContext {
    return this.signatureContext;
  }

  constructor(
    private readonly targetSlot: SlotNumber,
    private readonly targetEpoch: EpochNumber,
    private readonly checkpointNumber: CheckpointNumber,
    private readonly syncedToBlockNumber: BlockNumber,
    private readonly checkpointedCheckpointNumber: CheckpointNumber,
    /** L1 block of the archiver sync point the sequencer checked before starting this job. */
    private readonly syncedL1BlockNumber: bigint,
    // TODO(palla/mbps): Can we remove the proposer in favor of attestorAddress? Need to check fisherman-node flows.
    private readonly proposer: EthAddress | undefined,
    private readonly publisher: SequencerPublisher,
    private readonly attestorAddress: EthAddress,
    /**
     * The pending tip the build assumes L1 is rolled back to, set when the build started on an invalid pending chain.
     * The invalidation that performs the rollback is created when the bundle is sent, from L1's state at that point.
     */
    private readonly invalidateToPendingCheckpointNumber: CheckpointNumber | undefined,
    private readonly validatorClient: ValidatorClient,
    private readonly globalsBuilder: GlobalVariableBuilder,
    private readonly p2pClient: P2P,
    private readonly worldState: WorldStateSynchronizer,
    private readonly l1ToL2MessageSource: L1ToL2MessageSource,
    private readonly inbox: InboxEndpointResolver,
    private readonly l2BlockSource: L2BlockSource,
    private readonly checkpointsBuilder: FullNodeCheckpointsBuilder,
    private readonly blockSink: L2BlockSink & ProposedCheckpointSink,
    private readonly l1Constants: SequencerRollupConstants,
    private readonly feeConfigProvider: RollupFeeConfigProvider,
    private readonly signatureContext: CoordinationSignatureContext,
    protected config: ResolvedSequencerConfig,
    protected timetable: ProposerTimetable,
    private readonly slasherClient: SlasherClientInterface | undefined,
    private readonly epochCache: EpochCache,
    private readonly dateProvider: DateProvider,
    private readonly metrics: SequencerMetrics,
    private readonly checkpointMetrics: CheckpointProposalJobMetricsRecorder,
    protected readonly eventEmitter: TypedEventEmitter<SequencerEvents>,
    // Shared with the owning sequencer, which drains it during shutdown; the fire-and-forget L1
    // submission this job backgrounds is tracked here rather than in a job-local tracker.
    protected readonly pendingRequests: RequestsTracker,
    private readonly setStateFn: (state: SequencerState, slot: SlotNumber) => void,
    public readonly tracer: Tracer,
    bindings?: LoggerBindings,
    private readonly proposedCheckpointData?: ProposedCheckpointData,
    private readonly testHooks?: CheckpointProposalJobTestHooks,
  ) {
    this.log = createLogger('sequencer:checkpoint-proposal', {
      ...bindings,
      instanceId: `slot-${this.getBuildSlot()}`,
    });
    this.checkpointEventLog = createLogger('sequencer:checkpoint-events', {
      ...bindings,
      instanceId: `slot-${this.getBuildSlot()}`,
    });
  }

  /** Executes the job and tracks publisher cleanup through the end of background submission. */
  public async execute(): Promise<Checkpoint | undefined> {
    try {
      const checkpoint = await this.executeCheckpoint();
      if (this.config.fishermanMode) {
        this.feeStrategyComparison = this.publisher.getL1FeeAnalyzer()?.getStrategyComparison();
      }
      return checkpoint;
    } finally {
      this.pendingRequests.trackRequest(this.finish(), () => this.interrupt());
    }
  }

  private async finish(): Promise<void> {
    using _publisher = this.publisher;
    await Promise.allSettled([...this.votePreparation, this.submission]);
  }

  /**
   * The wall-clock slot during which this job builds, i.e. the slot one before {@link targetSlot} under
   * proposer pipelining. Also the slot of the parent checkpoint this job builds on top of.
   */
  private getBuildSlot(): SlotNumber {
    return SlotNumber(this.targetSlot - PROPOSER_PIPELINING_SLOT_OFFSET);
  }

  /**
   * Sets the sequencer state for this job, reporting the target slot the checkpoint is being proposed for
   * (not the wall-clock build slot). The slot is informational on the event payload/metrics; the job knows
   * its own target slot, so callers only pass the state.
   */
  private setState(state: SequencerState): void {
    this.setStateFn(state, this.targetSlot);
  }

  /** Interrupts job-owned waits, including the publisher's send-at-slot sleep, so shutdown can finish. */
  public interrupt(): void {
    this.interrupted = true;
    this.interruptibleSleep.interrupt(true);
    this.publisher.interrupt();
  }

  private async awaitInterruptibleSleep(ms: number): Promise<void> {
    if (this.interrupted) {
      throw new SequencerInterruptedError();
    }
    if (ms <= 0) {
      return;
    }
    try {
      await this.interruptibleSleep.sleep(ms);
    } catch (err) {
      if (err instanceof InterruptError) {
        throw new SequencerInterruptedError();
      }
      throw err;
    }
  }

  private logCheckpointEvent(eventName: string, message: string, fields: Record<string, unknown>): void {
    this.checkpointEventLog.debug(message, {
      eventName: `sequencer-checkpoint-${eventName}`,
      ...fields,
    });
  }

  /** Emits a failure checkpoint event followed by the operator log line for it, both carrying the same context. */
  private reportCheckpointFailure(
    event: 'build-failed' | 'publish-failed' | 'block-build-failed',
    message: string,
    context: LogData & { reason: string },
    log: { level: 'verbose' | 'info' | 'warn' } | { level: 'error'; err: unknown },
  ): void {
    const eventMessages = {
      'build-failed': `Checkpoint build failed for slot ${this.targetSlot}`,
      'publish-failed': `Checkpoint publish failed for slot ${this.targetSlot}`,
      'block-build-failed': `Block build failed for slot ${this.targetSlot}`,
    };
    this.logCheckpointEvent(event, eventMessages[event], context);
    if (log.level === 'error') {
      this.log.error(message, log.err, context);
    } else {
      this.log[log.level](message, context);
    }
  }

  /**
   * Executes the checkpoint proposal job.
   * Builds blocks, assembles checkpoint, and broadcasts the proposal (blocking).
   * Attestation collection, signing, and L1 submission are backgrounded so the
   * work loop can return to IDLE immediately for consecutive slot proposals.
   * Returns the built checkpoint if successful, undefined otherwise.
   */
  @trackSpan('CheckpointProposalJob.execute')
  private async executeCheckpoint(): Promise<Checkpoint | undefined> {
    // Enqueue governance and slashing votes (returns promises that will be awaited later)
    // In fisherman mode, we simulate slashing but don't actually publish to L1
    // These are constant for the whole slot, so we only enqueue them once
    const votesPromises = new CheckpointVoter(
      this.targetSlot,
      this.publisher,
      this.attestorAddress,
      this.validatorClient,
      this.slasherClient,
      this.l1Constants,
      this.config,
      this.metrics,
      this.log,
    ).enqueueVotes();
    this.votePreparation = votesPromises;

    // Build blocks, assemble checkpoint, and broadcast proposal (BLOCKING).
    // Returns after broadcast — attestation collection is deferred.
    const outcome = await this.proposeCheckpoint();

    if (!outcome) {
      await this.pruneAbandonedCheckpointBlocks();
      await Promise.all(votesPromises);
      // Still submit votes even without a checkpoint.
      // Under proposer pipelining, vote-offenses signatures are EIP-712-bound to `targetSlot`
      // (the pipelined slot in which the multicall is expected to mine). Submitting at the
      // wall-clock time would let the multicall mine in a different L2 slot, causing
      // signature verification to fail silently inside Multicall3. Delay submission to the
      // start of `targetSlot` so the tx mines in the slot the vote was signed for.
      if (!this.config.fishermanMode) {
        this.submission =
          this.invalidateToPendingCheckpointNumber === undefined
            ? this.publisher.sendRequestsAt(this.targetSlot)
            : this.sendRequestsWithInvalidationWithoutProposal();
      }
      return undefined;
    }

    const { checkpoint } = outcome;
    this.metrics.recordCheckpointProposalSuccess();

    // Do not post anything to L1 if we are fishermen, but do perform L1 fee analysis
    if (outcome.kind === 'built-only') {
      await this.handleCheckpointEndAsFisherman(checkpoint);
      return checkpoint;
    }

    // Background the attestation → signing → L1 pipeline so the work loop is unblocked
    this.submission = this.waitForAttestationsAndEnqueueSubmissionAsync(outcome, votesPromises);

    // Return the built checkpoint immediately — the work loop is now unblocked
    return checkpoint;
  }

  /**
   * Background pipeline: collects attestations, signs them, enqueues the checkpoint, and submits to L1.
   * Runs as a fire-and-forget task tracked in the sequencer's shared tracker so the work loop is unblocked.
   */
  private async waitForAttestationsAndEnqueueSubmissionAsync(
    broadcast: CheckpointProposalBroadcast,
    votesPromises: Promise<unknown>[],
  ): Promise<void> {
    const { checkpoint, consumedTotalMsgCount, simulationOverridesPlan } = broadcast;

    try {
      // Wait for all votes actions, enqueued at the beginning, to resolve
      await Promise.all(votesPromises);

      // Try to collect attestations from the committee
      const signedAttestations = await this.getSignedCommitteeAttestations(broadcast);

      // Wait for the previous checkpoint to land on L1 before submitting, so we can check it
      // matches the proposed checkpoint we used as parent, and has valid attestations.
      if (signedAttestations && (await this.waitForValidParentCheckpointOnL1())) {
        // Wait for the window the propose is actually sent in before resolving anything from L1. The Inbox bucket
        // hint the preflight returns is an unsigned bucket sequence, and an L1 reorg that re-partitions the Inbox
        // renumbers buckets without changing a single message: a hint resolved a slot earlier would then name a
        // bucket that no longer ends where this checkpoint does, and `propose` reverts on a checkpoint that is
        // otherwise still perfectly publishable.
        await this.publisher.waitForTargetSlot(this.targetSlot);
        if (this.interrupted) {
          throw new SequencerInterruptedError();
        }
        // Attestation collection took seconds and L1 may have moved: re-run the integrated header and Inbox
        // preflight against L1's current state, and take the bucket hint from it.
        const bucketHint = await this.preflightBeforePublication(
          checkpoint.header,
          consumedTotalMsgCount,
          simulationOverridesPlan,
        );
        if (bucketHint !== undefined && (await this.checkpointBlocksAreStillLocal(checkpoint))) {
          if (this.config.republishAfterFakeAttestation) {
            await this.publishWithFakeAttestationAndEnqueueInvalidation(
              checkpoint,
              signedAttestations.attestations,
              bucketHint,
            );
          }
          await this.enqueueCheckpointForSubmission({ checkpoint, ...signedAttestations, bucketHint });
        }
      }

      // If we failed to collect attestations, at least check if we need to issue an invalidation
      if (!signedAttestations) {
        await this.enqueueInvalidationIfPendingChainInvalid();
      }

      // Send whatever was enqueued: votes + (propose | invalidation | nothing).
      const l1Response = await this.publisher.sendRequestsAt(this.targetSlot);
      const proposedAction = l1Response?.successfulActions.find(a => a === 'propose');
      if (proposedAction) {
        this.logCheckpointEvent('published', `Checkpoint published for slot ${this.targetSlot}`, {
          slot: this.targetSlot,
          checkpointNumber: this.checkpointNumber,
          successfulActions: l1Response?.successfulActions,
          sentActions: l1Response?.sentActions,
        });
        this.eventEmitter.emit('checkpoint-published', { checkpoint: this.checkpointNumber, slot: this.targetSlot });
        const coinbase = checkpoint.header.coinbase;
        await this.metrics.incFilledSlot(coinbase);
      } else {
        this.reportCheckpointFailure(
          'publish-failed',
          `Checkpoint publish failed for slot ${this.targetSlot}`,
          {
            slot: this.targetSlot,
            checkpointNumber: this.checkpointNumber,
            successfulActions: l1Response?.successfulActions,
            failedActions: l1Response?.failedActions,
            sentActions: l1Response?.sentActions,
            expiredActions: l1Response?.expiredActions,
            reason: 'propose_action_not_successful',
          },
          { level: 'warn' },
        );
        this.eventEmitter.emit('checkpoint-publish-failed', { ...l1Response, slot: this.targetSlot });
        this.metrics.recordPipelineDiscard();
      }
    } catch (err) {
      if (err instanceof SequencerInterruptedError) {
        return;
      }
      this.reportCheckpointFailure(
        'publish-failed',
        `Background attestation/L1 pipeline failed for slot ${this.targetSlot}`,
        {
          slot: this.targetSlot,
          checkpointNumber: this.checkpointNumber,
          reason: err instanceof Error ? err.message : String(err),
        },
        { level: 'error', err },
      );
      this.eventEmitter.emit('checkpoint-publish-failed', { slot: this.targetSlot });
      this.metrics.recordPipelineDiscard();
    }
  }

  /**
   * Runs the integrated header and Inbox preflight immediately before publication, against L1's current Rollup
   * storage plus the operations this job's bundle applies before the propose (an invalidation forcing the pending tip
   * back). The pre-gossip overrides that bridged the unpublished parent are not carried over, since the parent has
   * been confirmed on L1 by now. The one assumption that is carried over is the build's proven pin while a prune is
   * due at the target slot: the verdict is then conditional on the epoch proof landing by the target slot, which is
   * the same assumption the build made and which `propose` itself validates.
   *
   * Returns the live bucket sequence to publish as the unsigned `propose` hint, or undefined when the checkpoint can
   * no longer be published, in which case the slot is abandoned without touching the signed contents.
   */
  private async preflightBeforePublication(
    header: CheckpointHeader,
    consumedTotalMsgCount: bigint,
    buildPlan: SimulationOverridesPlan | undefined,
  ): Promise<bigint | undefined> {
    const overridesPlan = await this.getPublicationSimulationOverridesPlan(buildPlan);
    try {
      return await this.preflightWithinDeadline(
        header,
        consumedTotalMsgCount,
        overridesPlan,
        this.getL1PublishDeadline(),
      );
    } catch (err) {
      if (err instanceof SequencerInterruptedError) {
        throw err;
      }
      const reason =
        err instanceof PreflightDeadlineError ? 'publication_preflight_timeout' : 'publication_preflight_failed';
      const context = {
        slot: this.targetSlot,
        checkpointNumber: this.checkpointNumber,
        consumedTotalMsgCount,
        inboxRollingHash: header.inboxRollingHash.toString(),
        reason,
        error: err instanceof Error ? err.message : String(err),
      };
      this.reportCheckpointFailure(
        'publish-failed',
        `Pre-publication header and Inbox preflight did not clear the checkpoint; abandoning slot ${this.targetSlot}`,
        context,
        { level: 'warn' },
      );
      this.metrics.recordCheckpointProposalFailed(reason);
      this.eventEmitter.emit('checkpoint-publish-failed', { slot: this.targetSlot });
      return undefined;
    }
  }

  /**
   * Runs the integrated header and Inbox preflight within what remains of `deadline`. The simulation is abandoned
   * once the phase it serves has run out of time, and a verdict arriving after the deadline, or after the job was
   * interrupted, is not acted on: signing or enqueueing on it would commit this node past the point at which the
   * checkpoint can still land.
   */
  private async preflightWithinDeadline(
    header: CheckpointHeader,
    consumedTotalMsgCount: bigint,
    overridesPlan: SimulationOverridesPlan | undefined,
    deadline: Date,
  ): Promise<bigint> {
    const remainingMs = deadline.getTime() - this.dateProvider.now();
    if (remainingMs <= 0) {
      throw new PreflightDeadlineError(deadline);
    }
    const bucketHint = await executeTimeout(
      () =>
        this.publisher.validateCheckpointHeaderAndInbox(
          header,
          {
            expectedTotal: consumedTotalMsgCount,
            expectedParentCheckpointNumber: CheckpointNumber(this.checkpointNumber - 1),
          },
          overridesPlan,
        ),
      remainingMs,
      () => new PreflightDeadlineError(deadline),
    );
    if (this.interrupted) {
      throw new SequencerInterruptedError();
    }
    if (this.dateProvider.now() >= deadline.getTime()) {
      throw new PreflightDeadlineError(deadline);
    }
    return bucketHint;
  }

  /**
   * The latest moment at which the checkpoint proposal can still gather attestations: the single consensus
   * `attestation_deadline` (`target_slot_start + S - 2E`). Nothing signed after it can be attested to.
   */
  private getAttestationDeadline(): Date {
    return new Date(this.timetable.getAttestationDeadline(this.targetSlot) * 1000);
  }

  /**
   * Latest L1 block the propose can still land in for the target slot: the last Ethereum block inside the target slot
   * (`target_slot_start + S - E`). This is one ethereum slot later than `attestation_deadline`, which bounds when
   * validators must have signed, not when the proposer must have sent. Using the attestation deadline here is too
   * tight: attestations are collected up to (and, when not enforcing, past) it, so the propose tx would be enqueued
   * already expired and time out before it can mine.
   */
  private getL1PublishDeadline(): Date {
    return new Date(Number(getLastL1SlotTimestampForL2Slot(this.targetSlot, this.l1Constants)) * 1000);
  }

  /**
   * The state overrides for the pre-publication preflight: only what the send will actually observe that the current
   * L1 state does not show. An invalidation enqueued for this slot forces the pending tip back before the propose
   * executes, so the preflight must see that tip. The build pinned the proven tip so that a prune due at the target
   * slot would not collapse the parent in simulation, on the standing assumption that the epoch proof lands by then;
   * `propose` itself is what validates that assumption, so while the proof is still outstanding the same pin is kept
   * here rather than letting the preflight abandon a checkpoint the send may well land. The unlanded-parent overrides
   * (archive, fee header, parent cell) are not carried over: the parent has been confirmed on L1 by now.
   *
   * Under the test-only `skipWaitForValidParentCheckpointOnL1` the parent was never confirmed on L1, so the build-time
   * plan describing it is reused; that keeps the hypothetical context the test asked for and is not a production path.
   */
  private async getPublicationSimulationOverridesPlan(
    buildPlan: SimulationOverridesPlan | undefined,
  ): Promise<SimulationOverridesPlan | undefined> {
    if (this.config.skipWaitForValidParentCheckpointOnL1) {
      return buildPlan;
    }
    const builder = new SimulationOverridesBuilder();
    if (this.parentInvalidation) {
      builder.withChainTips({ pending: this.parentInvalidation.forcePendingCheckpointNumber });
    }
    const provenPin = buildPlan?.chainTipsOverride?.proven;
    if (provenPin !== undefined && (await this.l2BlockSource.isPruneDueAtSlot(this.targetSlot))) {
      this.log.warn(
        `Assuming proof for epoch ending at checkpoint ${provenPin} lands by target slot ${this.targetSlot} for the publication preflight`,
        { slot: this.targetSlot, checkpointNumber: this.checkpointNumber, provenOverride: provenPin },
      );
      builder.withChainTips({ proven: provenPin });
    }
    return builder.build();
  }

  /**
   * Whether the local archiver still holds the last block of the checkpoint about to be published, under the hash it
   * was built with. Attestation collection takes seconds, and the archiver can drop the proposed blocks in that
   * window: the end-of-slot prune takes every block of a slot that closed without a checkpoint, a checkpoint seen on
   * L1 that conflicts with the local chain prunes the blocks it disagrees with, and an L1 reorg that replaced the
   * messages the blocks consumed prunes them too. Publishing blocks this node no longer holds would put a checkpoint
   * on L1 that its own archiver cannot serve.
   *
   * The hash is compared rather than the height alone, since a chain rebuilt after a prune reuses the block numbers.
   *
   * This is a preflight, not a guarantee: the archiver can still prune between here and the moment the transaction
   * lands. What the check buys is the common case, where the prune is already visible by the time the slot arrives.
   *
   * Skipped whenever proposed blocks aren't pushed (`skipPushProposedBlocksToArchiver`, fisherman mode): the archiver
   * never held them in the first place, so their absence says nothing about a prune.
   *
   * Also skipped under the test-only `skipWaitForValidParentCheckpointOnL1`, which exists to publish a checkpoint
   * descending from a parent the local archiver rejects. Rejecting that parent prunes this checkpoint's blocks as a
   * matter of course, so the check would only ever abandon the very scenario the flag was set to produce.
   */
  private async checkpointBlocksAreStillLocal(checkpoint: Checkpoint): Promise<boolean> {
    if (
      this.config.skipPushProposedBlocksToArchiver ||
      this.config.fishermanMode ||
      this.config.skipWaitForValidParentCheckpointOnL1
    ) {
      return true;
    }
    const lastBlock = checkpoint.blocks.at(-1);
    if (lastBlock === undefined) {
      return true;
    }
    const blockHash = await lastBlock.hash();
    const local = await this.l2BlockSource.getBlockData({ number: lastBlock.number });
    if (local !== undefined && local.blockHash.equals(blockHash)) {
      return true;
    }

    const context = {
      slot: this.targetSlot,
      checkpointNumber: this.checkpointNumber,
      blockNumber: lastBlock.number,
      blockHash: blockHash.toString(),
      localBlockHash: local?.blockHash.toString(),
      reason: 'checkpoint_blocks_pruned',
    };
    this.reportCheckpointFailure(
      'publish-failed',
      `The local archiver no longer holds the blocks of this checkpoint; abandoning slot ${this.targetSlot} rather ` +
        `than publishing a checkpoint this node cannot serve`,
      context,
      { level: 'warn' },
    );
    this.metrics.recordCheckpointProposalFailed('checkpoint_blocks_pruned');
    return false;
  }

  /** Enqueues the checkpoint for L1 submission. Called after pipeline sleep in execute(). */
  private async enqueueCheckpointForSubmission(result: CheckpointProposalResult): Promise<void> {
    const { checkpoint, attestations, attestationsSignature, bucketHint } = result;

    this.setState(SequencerState.PUBLISHING_CHECKPOINT);
    const txTimeoutAt = this.getL1PublishDeadline();

    // If we have been configured to potentially skip publishing checkpoint then roll the dice here
    if (
      this.config.skipPublishingCheckpointsPercent !== undefined &&
      this.config.skipPublishingCheckpointsPercent > 0
    ) {
      const roll = Math.max(0, randomInt(100));
      if (roll < this.config.skipPublishingCheckpointsPercent) {
        this.log.warn(
          `Skipping publishing proposal for checkpoint ${checkpoint.number}. Configured percentage: ${this.config.skipPublishingCheckpointsPercent}, generated value: ${roll}`,
        );
        return;
      }
    }

    await this.publisher.enqueueProposeCheckpoint(checkpoint, attestations, attestationsSignature, bucketHint, {
      txTimeoutAt,
    });
  }

  /**
   * Test-only (`republishAfterFakeAttestation`): publishes the checkpoint with one of the collected attestations
   * replaced by a fake one, waits for the local archiver to flag it, and enqueues its invalidation, so the next send
   * bundles the invalidation with the checkpoint carrying the collected attestations.
   */
  private async publishWithFakeAttestationAndEnqueueInvalidation(
    checkpoint: Checkpoint,
    collected: CommitteeAttestationsAndSigners,
    bucketHint: bigint,
  ): Promise<void> {
    const logCtx = { slot: this.targetSlot, checkpointNumber: this.checkpointNumber };
    const lookup = requireStableCommittee(await this.epochCache.getCommittee(this.targetSlot));
    const fakeAttestations = manipulateAttestations({
      config: { injectFakeAttestation: true },
      epochCache: this.epochCache,
      signatureContext: this.getSignatureContext(),
      log: this.log,
      slotNumber: this.targetSlot,
      epoch: lookup.epoch,
      seed: lookup.seed,
      committee: lookup.state === 'members' ? lookup.committee : [],
      // Copies, since the manipulation overwrites a signature in place and the collected set is published afterwards.
      attestations: collected.attestations.map(a => new CommitteeAttestation(a.address, a.signature)),
    });

    // The slot's slashing-protected signature already covers the collected attestations, and the protection would
    // refuse a second payload for the slot, so this throwaway set is signed under an unprotected context.
    const signer = this.proposer ?? this.publisher.getSenderAddress();
    const fakeAttestationsSignature = await this.validatorClient.signWithAddress(
      signer,
      getCoordinationSignatureTypedData(fakeAttestations),
      { dutyType: DutyType.AUTH_REQUEST },
    );

    await this.publisher.enqueueProposeCheckpoint(checkpoint, fakeAttestations, fakeAttestationsSignature, bucketHint, {
      txTimeoutAt: this.getL1PublishDeadline(),
    });
    this.log.warn(`Publishing checkpoint ${this.checkpointNumber} with a fake attestation`, logCtx);
    const response = await this.publisher.sendRequests(this.targetSlot);
    if (!response?.successfulActions.includes('propose')) {
      this.log.warn(`Checkpoint ${this.checkpointNumber} with a fake attestation did not land`, logCtx);
      return;
    }

    const deadlineMs = this.getL1PublishDeadline().getTime();
    while (this.dateProvider.now() < deadlineMs) {
      const status = await this.l2BlockSource.getPendingChainValidationStatus();
      if (!status.valid && status.checkpoint.checkpointNumber === this.checkpointNumber) {
        this.log.warn(`Invalidating checkpoint ${this.checkpointNumber} before publishing it again`, logCtx);
        await this.enqueueInvalidation(status);
        return;
      }
      await this.awaitInterruptibleSleep(ARCHIVER_SYNC_POLLING_MS);
    }
    this.log.warn(`Archiver did not flag checkpoint ${this.checkpointNumber} before the publish deadline`, logCtx);
  }

  /**
   * Wait until the archiver syncs past the given L2 slot number.
   * The deadline is the end of `this.targetSlot`, beyond which any pipelined work would miss its
   * L1 submission window and is no longer useful.
   */
  private async waitForSyncedL2SlotNumber(waitForSlot: SlotNumber): Promise<boolean> {
    const targetSlotStart = Number(getTimestampForSlot(this.targetSlot, this.l1Constants));
    const targetSlotEndMs = (targetSlotStart + this.l1Constants.slotDuration) * 1000;
    const syncDelayTolerance = this.l1Constants.ethereumSlotDuration * 2 * 1000;
    const timeoutSeconds = Math.max(0.1, (targetSlotEndMs + syncDelayTolerance - this.dateProvider.now()) / 1000);

    try {
      const timer = new Timer();
      while (true) {
        const syncedSlot = await this.l2BlockSource.getSyncedL2SlotNumber();
        if (syncedSlot !== undefined && syncedSlot >= waitForSlot) {
          return true;
        }
        if (timeoutSeconds && timer.s() > timeoutSeconds) {
          throw new TimeoutError(`Timeout awaiting archiver sync past slot ${waitForSlot}`);
        }
        await this.awaitInterruptibleSleep(ARCHIVER_SYNC_POLLING_MS);
      }
    } catch (err) {
      if (err instanceof SequencerInterruptedError) {
        throw err;
      }
      this.log.warn(
        `Archiver did not sync L1 past slot ${waitForSlot} before slot ${this.targetSlot} expired, discarding pipelined work`,
        { checkpointNumber: this.checkpointNumber },
      );
      this.emitPipelinedCheckpointDiscarded('archiver-sync-timeout');
      return false;
    }
  }

  /**
   * Waits for the parent checkpoint to land on L1 before submitting a pipelined checkpoint.
   * Polls until the archiver has synced L1 past the parent's slot, then verifies:
   * - If we built on a proposed parent: it must have landed on L1 with matching hash and valid attestations.
   * - If we built without a proposed parent: no new checkpoint must have appeared for that slot, and any checkpoint with
   *   invalid attestations on L1 must be one we can invalidate ahead of our proposal in the same bundle.
   * If the parent has invalid attestations, enqueues an invalidation. Returns whether to proceed with the proposal.
   */
  protected async waitForValidParentCheckpointOnL1(): Promise<boolean> {
    if (this.config.skipWaitForValidParentCheckpointOnL1) {
      this.log.warn(`Skipping waitForValidParentCheckpointOnL1 due to test configuration`, {
        checkpointNumber: this.checkpointNumber,
      });
      // The build still assumed L1 rolled back from an invalid tip, so the bundle has to carry the invalidation.
      if (this.invalidateToPendingCheckpointNumber !== undefined && !this.config.skipInvalidateBlockAsProposer) {
        const validationStatus = await this.l2BlockSource.getPendingChainValidationStatus();
        if (!validationStatus.valid) {
          const outcome = await this.enqueueInvalidation(validationStatus);
          this.parentInvalidation = outcome.failed ? undefined : outcome.request;
        }
      }
      return true;
    }

    const parentCheckpointNumber = CheckpointNumber(this.checkpointNumber - 1);

    // Wait until archiver has synced L1 past the parent's slot (the build slot, one before targetSlot)
    if (!(await this.waitForSyncedL2SlotNumber(this.getBuildSlot()))) {
      return false;
    }

    const tips = await this.l2BlockSource.getL2Tips();
    const checkpointedNumber = tips.checkpointed.checkpoint.number;

    // We built on top of a proposed checkpoint. Verify it landed on L1 as expected.
    if (this.proposedCheckpointData) {
      // After syncing from L1 we see the chain tip has invalid attestations. This means the parent checkpoint was posted
      // with invalid attestations, or it built on top of something with invalid attestations and didnt invalidate them.
      // Either way, we thought our parent would be valid, so we have to throw away our work. But at least we'll try and
      // invalidate on L1 so we clean up the chain for the next proposer. And we'll slash them, but that's handled elsewhere.
      const validationStatus = await this.l2BlockSource.getPendingChainValidationStatus();
      if (!validationStatus.valid) {
        this.log.warn(
          `Parent checkpoint ${parentCheckpointNumber} has invalid attestations, discarding pipelined work`,
          { checkpointNumber: this.checkpointNumber, reason: validationStatus.reason },
        );
        this.emitPipelinedCheckpointDiscarded('parent-invalid-attestations');
        await this.enqueueInvalidation(validationStatus);
        return false;
      }

      // The pending chain is valid. But did the parent checkpoint land on L1 at all?
      if (checkpointedNumber < parentCheckpointNumber) {
        this.log.warn(`Parent checkpoint ${parentCheckpointNumber} did not land on L1, discarding pipelined work`, {
          checkpointNumber: this.checkpointNumber,
          checkpointedNumber,
        });
        this.emitPipelinedCheckpointDiscarded('parent-not-on-l1');
        return false;
      }

      // It landed. But is it the one we were expecting?
      const expectedHash = this.proposedCheckpointData.header.hash().toString();
      if (tips.checkpointed.checkpoint.hash !== expectedHash) {
        this.log.warn(`Parent checkpoint ${parentCheckpointNumber} hash mismatch on L1, discarding pipelined work`, {
          checkpointNumber: this.checkpointNumber,
          expectedHash,
          actualHash: tips.checkpointed.checkpoint.hash,
        });
        this.emitPipelinedCheckpointDiscarded('parent-hash-mismatch');
        return false;
      }

      return true;
    } else {
      // We didn't see a proposed checkpoint at build time, so we built on checkpointed parent from two slots ago.
      // But if a new checkpoint for the previous slot appeared on L1 in the meantime, our checkpoint assumed the wrong parent,
      // so we have to discard our work. This can happen if we're somehow cut off from p2p and fail to see the checkpoint
      // proposal for the previous slot.
      if (checkpointedNumber > parentCheckpointNumber) {
        this.log.warn(
          `Unexpected checkpoint ${checkpointedNumber} landed on L1 after we built on top of parent ${parentCheckpointNumber}, discarding pipelined work`,
          { checkpointNumber: this.checkpointNumber, checkpointedNumber },
        );
        this.emitPipelinedCheckpointDiscarded('unexpected-parent-appeared');
        return false;
      }

      // A checkpoint with invalid attestations may sit at L1's pending tip: the one the build rolled back from, a
      // different one that replaced it at the same number, or one that landed after we started building. The archiver
      // keeps it off the checkpointed chain, so the check above misses it, but our proposal cannot land on top of it.
      const validationStatus = await this.l2BlockSource.getPendingChainValidationStatus();
      if (validationStatus.valid) {
        return true;
      }

      // Invalidating a bad checkpoint right above our parent rolls L1 back to exactly the parent we built on, so our
      // checkpoint is still valid as built: send the invalidation ahead of it in the same bundle.
      const invalidCheckpointNumber = validationStatus.checkpoint.checkpointNumber;
      if (invalidCheckpointNumber === this.checkpointNumber && !this.config.skipInvalidateBlockAsProposer) {
        this.log.warn(
          `Checkpoint ${invalidCheckpointNumber} with invalid attestations landed on top of our parent ${parentCheckpointNumber}, invalidating it before proposing`,
          { checkpointNumber: this.checkpointNumber, reason: validationStatus.reason },
        );
        const outcome = await this.enqueueInvalidation(validationStatus);
        if (outcome.failed) {
          this.emitPipelinedCheckpointDiscarded('parent-invalidation-failed');
          return false;
        }
        this.parentInvalidation = outcome.request;
        return true;
      }

      this.log.warn(
        `Pending chain has checkpoint ${invalidCheckpointNumber} with invalid attestations, discarding pipelined work`,
        { checkpointNumber: this.checkpointNumber, reason: validationStatus.reason },
      );
      this.emitPipelinedCheckpointDiscarded('parent-invalid-attestations');
      await this.enqueueInvalidation(validationStatus);
      return false;
    }
  }

  /** Enqueues an invalidation if the archiver reports an invalid pending chain once it has synced the build slot. */
  private async enqueueInvalidationIfPendingChainInvalid(): Promise<void> {
    if (!(await this.waitForSyncedL2SlotNumber(this.getBuildSlot()))) {
      return;
    }
    const validationStatus = await this.l2BlockSource.getPendingChainValidationStatus();
    if (!validationStatus.valid) {
      this.log.warn(
        `Checkpoint ${validationStatus.checkpoint.checkpointNumber} has invalid attestations, enqueuing invalidation without a proposal`,
        {
          checkpointNumber: this.checkpointNumber,
          checkpoint: validationStatus.checkpoint,
          reason: validationStatus.reason,
        },
      );
      await this.enqueueInvalidation(validationStatus);
    }
  }

  /**
   * Sends the slot's votes when the build started on an invalid pending chain but produced no proposal, preceded by an
   * invalidation of whatever invalid checkpoint L1 holds by then, so the next proposer does not inherit it. A failure
   * to create the invalidation must not hold back the votes.
   *
   * Known limitation, accepted: the votes wait for the archiver to sync the build slot. If the archiver lags past the
   * end of the target slot, the invalidation's deadline has already passed and the publisher drops the whole bundle,
   * votes included. This needs an invalid pending tip, nothing built, votes to send and a lagging archiver at once.
   */
  private async sendRequestsWithInvalidationWithoutProposal(): Promise<SendRequestsResult | undefined> {
    try {
      await this.enqueueInvalidationIfPendingChainInvalid();
    } catch (err) {
      if (!(err instanceof SequencerInterruptedError)) {
        this.log.warn(`Failed to enqueue invalidation for slot ${this.targetSlot} without a proposal`, {
          slot: this.targetSlot,
          checkpointNumber: this.checkpointNumber,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return await this.publisher.sendRequestsAt(this.targetSlot);
  }

  /** Emits the pipelined-checkpoint-discarded event and records the metric. */
  private emitPipelinedCheckpointDiscarded(reason: string): void {
    this.metrics.recordPipelineParentCheckpointMismatch(reason);
    this.eventEmitter.emit('pipelined-checkpoint-discarded', {
      slot: this.targetSlot,
      checkpointNumber: this.checkpointNumber,
      reason,
    });
  }

  /**
   * Simulates and enqueues an invalidation request for the invalid parent checkpoint. Returns the enqueued request, or
   * undefined if nothing was enqueued. A failed simulation is logged and reported as `failed` rather than thrown, so it
   * cannot keep the slot's already-enqueued requests from being sent.
   */
  private async enqueueInvalidation(validationStatus: ValidateCheckpointResult): Promise<InvalidationOutcome> {
    if (this.config.skipInvalidateBlockAsProposer) {
      this.log.warn(`Skipping checkpoint invalidation as proposer due to test configuration`);
      return { failed: false, request: undefined };
    }
    let invalidateRequest: InvalidateCheckpointRequest | undefined;
    try {
      invalidateRequest = await this.publisher.simulateInvalidateCheckpoint(validationStatus);
    } catch (err) {
      if (err instanceof SequencerInterruptedError) {
        throw err;
      }
      this.log.warn(`Failed to simulate the checkpoint invalidation for slot ${this.targetSlot}`, {
        slot: this.targetSlot,
        checkpointNumber: this.checkpointNumber,
        invalidCheckpoint: validationStatus.valid ? undefined : validationStatus.checkpoint,
        error: err instanceof Error ? err.message : String(err),
      });
      return { failed: true };
    }
    if (invalidateRequest) {
      const submissionSlotStart = Number(getTimestampForSlot(this.targetSlot, this.l1Constants));
      const txTimeoutAt = new Date((submissionSlotStart + this.l1Constants.slotDuration) * 1000);
      this.publisher.enqueueInvalidateCheckpoint(invalidateRequest, { txTimeoutAt });
    } else {
      this.log.info(`Invalidation simulation returned undefined, checkpoint may have been removed already`, {
        checkpointNumber: this.checkpointNumber,
      });
    }
    return { failed: false, request: invalidateRequest };
  }

  @trackSpan('CheckpointProposalJob.proposeCheckpoint', function () {
    return {
      // nullish operator needed for tests
      [Attributes.COINBASE]: this.validatorClient.getCoinbaseForAttestor(this.attestorAddress)?.toString(),
      [Attributes.SLOT_NUMBER]: this.targetSlot,
    };
  })
  private async proposeCheckpoint(): Promise<CheckpointProposalOutcome | undefined> {
    try {
      const now = this.dateProvider.now();
      if (this.proposedCheckpointData) {
        // Measure against the wall-clock slot whose build window we are currently using.
        // In pipelining mode `targetSlot` is intentionally one slot ahead, which makes the
        // target-slot boundary a full slot away from the actual build start time.
        const slotBoundaryMs = Number(getTimestampForSlot(this.getBuildSlot(), this.l1Constants)) * 1000;
        this.checkpointMetrics.recordPipelinedCheckpointBuildStartOffsetFromSlotBoundary(now - slotBoundaryMs);
      }
      this.checkpointMetrics.startCheckpointTiming(now);

      // Get operator configured coinbase and fee recipient for this attestor
      const coinbase = this.validatorClient.getCoinbaseForAttestor(this.attestorAddress);
      const feeRecipient = this.validatorClient.getFeeRecipientForAttestor(this.attestorAddress);

      // Start the checkpoint
      this.setState(SequencerState.INITIALIZING_CHECKPOINT);
      this.logCheckpointEvent('slot-started', `Starting checkpoint proposal for slot ${this.targetSlot}`, {
        buildSlot: this.getBuildSlot(),
        submissionSlot: this.targetSlot,
        slot: this.targetSlot,
        checkpointNumber: this.checkpointNumber,
        proposer: this.proposer?.toString(),
        attestorAddress: this.attestorAddress.toString(),
        publisherAddress: this.publisher.getSenderAddress().toString(),
        coinbase: coinbase.toString(),
      });
      this.metrics.incOpenSlot(this.targetSlot);

      // Build the simulation plan for this slot. When pipelining, this overrides L1's view of
      // pending/archive/fee-header to "as if the proposed parent had landed", so both the
      // mana-min-fee simulation (in the globals builder) and the pre-gossip
      // validateCheckpointHeaderAndInbox preflight see the chain tip the eventual L1 send will see.
      // The fee simulation and the pipelined parent's fee header are read at one L1 block, so the quote does not mix
      // two L1 snapshots (governance can change the mana target in between). It is the L1 block of the archiver sync
      // point the sequencer checked was up to date before starting this job, the state the rest of the job builds on.
      const feeL1BlockNumber = this.syncedL1BlockNumber;
      const simulationOverridesPlan = await buildCheckpointSimulationOverridesPlan({
        checkpointNumber: this.checkpointNumber,
        proposedCheckpointData: this.proposedCheckpointData,
        invalidateToPendingCheckpointNumber: this.invalidateToPendingCheckpointNumber,
        checkpointedCheckpointNumber: this.checkpointedCheckpointNumber,
        rollup: this.publisher.rollupContract,
        l1BlockNumber: feeL1BlockNumber,
        signatureContext: this.signatureContext,
        log: this.log,
      });

      const checkpointGlobalVariables = await this.globalsBuilder.buildCheckpointGlobalVariables(
        coinbase,
        feeRecipient,
        this.targetSlot,
        simulationOverridesPlan,
        { blockNumber: feeL1BlockNumber },
      );

      // Collect the out hashes of all the checkpoints before this one in the same epoch.
      // Under pipelining the parent checkpoint may not be on L1 yet at build time, so the helper
      // splices in the parent's checkpointOutHash from the locally-known proposed checkpoint so
      // the resulting `epochOutHash` matches what validators (and L1) compute once the parent
      // lands on L1.
      const previousCheckpointOutHashes = await getPreviousCheckpointOutHashes({
        blockSource: this.l2BlockSource,
        epoch: this.targetEpoch,
        checkpointNumber: this.checkpointNumber,
        // The rollup's epoch duration, as validators use: the job's own constants take it from node config.
        l1Constants: this.epochCache.getL1Constants(),
        pipeliningEnabled: true,
        proposedCheckpointData: this.proposedCheckpointData,
        log: this.log,
      });

      // Chain start for this checkpoint's inbox rolling hash: the parent checkpoint's `inboxRollingHash`. Unlike the
      // epoch out-hash tree, the chain is continuous across epochs, so this is always the immediately preceding
      // checkpoint's value (or zero at genesis).
      const previousInboxRollingHash = await getPreviousCheckpointInboxRollingHash({
        blockSource: this.l2BlockSource,
        checkpointNumber: this.checkpointNumber,
        proposedCheckpointData: this.proposedCheckpointData,
        log: this.log,
      });

      // Anchor the modifier to the predicted parent fee header: L1 will apply it against
      // that, not against the latest published checkpoint (which lags by one under pipelining).
      const predictedParentEthPerFeeAssetE12 =
        simulationOverridesPlan?.pendingCheckpointState?.feeHeader?.ethPerFeeAsset;
      const feeAssetPriceModifier = await this.publisher.getFeeAssetPriceModifier(predictedParentEthPerFeeAssetE12);

      // Create a long-lived forked world state for the checkpoint builder
      await using fork = await this.worldState.fork(this.syncedToBlockNumber, { closeDelayMs: 12_000 });

      // Streaming Inbox: the consumption cursor starts at the parent state this checkpoint builds on. The fork's
      // L1-to-L2 tree leaf count is the parent's cumulative consumed total (compact indexing), whose prefix hash the
      // local message log serves.
      const consumption = await CheckpointInboxConsumption.start(fork, {
        messageSource: this.l1ToL2MessageSource,
        inbox: this.inbox,
        dateProvider: this.dateProvider,
        log: this.log,
        logContext: { slot: this.targetSlot, checkpointNumber: this.checkpointNumber },
      });

      // Create checkpoint builder for the entire slot
      const checkpointBuilder = await this.checkpointsBuilder.startCheckpoint(
        this.checkpointNumber,
        checkpointGlobalVariables,
        feeAssetPriceModifier,
        previousCheckpointOutHashes,
        previousInboxRollingHash,
        fork,
        this.log.getBindings(),
      );

      // Options for the validator client when creating block and checkpoint proposals
      const blockProposalOptions: BlockProposalOptions = {
        publishFullTxs: !!this.config.publishTxsWithProposals,
        broadcastInvalidBlockProposal: this.config.broadcastInvalidBlockProposal,
      };

      const checkpointProposalOptions: CheckpointProposalOptions = {
        publishFullTxs: !!this.config.publishTxsWithProposals,
        broadcastInvalidCheckpointProposal:
          this.config.broadcastInvalidCheckpointProposalOnly || this.config.broadcastInvalidBlockProposal,
      };

      let blocksInCheckpoint: L2Block[] = [];
      let blockPendingBroadcast: BlockProposal | undefined = undefined;
      const checkpointBuildTimer = new Timer();

      try {
        // Main loop: build blocks for the checkpoint
        const result = await this.buildBlocksForCheckpoint(
          checkpointBuilder,
          checkpointGlobalVariables.timestamp,
          blockProposalOptions,
          consumption,
        );
        if (result.aborted) {
          return undefined;
        }
        blocksInCheckpoint = result.blocksInCheckpoint;
        blockPendingBroadcast = result.blockPendingBroadcast;
      } catch (err) {
        // These errors are expected in HA mode, so we yield and let another HA node handle the slot
        // The only distinction between the 2 errors is SlashingProtectionError throws when the payload is different,
        // which is normal for block building (may have picked different txs)
        if (this.handleHASigningError(err, 'Block proposal')) {
          return undefined;
        }
        throw err;
      }

      if (blocksInCheckpoint.length === 0) {
        this.reportCheckpointFailure(
          'build-failed',
          `No blocks were built for slot ${this.targetSlot}`,
          { slot: this.targetSlot, checkpointNumber: this.checkpointNumber, reason: 'no_blocks_built' },
          { level: 'warn' },
        );
        this.eventEmitter.emit('checkpoint-empty', { slot: this.targetSlot });
        return undefined;
      }

      const minBlocksForCheckpoint = this.config.minBlocksForCheckpoint;
      if (minBlocksForCheckpoint !== undefined && blocksInCheckpoint.length < minBlocksForCheckpoint) {
        this.reportCheckpointFailure(
          'build-failed',
          `Checkpoint has fewer blocks than minimum (${blocksInCheckpoint.length} < ${minBlocksForCheckpoint}), skipping proposal`,
          {
            slot: this.targetSlot,
            checkpointNumber: this.checkpointNumber,
            blocksBuilt: blocksInCheckpoint.length,
            minBlocksForCheckpoint,
            reason: 'min_blocks_not_met',
          },
          { level: 'warn' },
        );
        return undefined;
      }

      // Assemble and broadcast the checkpoint proposal, including the last block that was not
      // broadcasted yet, and wait to collect the committee attestations.
      this.setState(SequencerState.ASSEMBLING_CHECKPOINT);
      const checkpoint = await checkpointBuilder.completeCheckpoint();

      // Final validation: per-block limits are only checked if the operator set them explicitly.
      // Otherwise, checkpoint-level budgets were already enforced by the redistribution logic.
      try {
        validateCheckpoint(checkpoint, {
          rollupManaLimit: Number(this.feeConfigProvider.getFeeConfig().manaLimit),
          maxL2BlockGas: this.config.maxL2BlockGas,
          maxDABlockGas: this.config.maxDABlockGas,
          maxTxsPerBlock: this.config.maxTxsPerBlock,
          maxTxsPerCheckpoint: this.config.maxTxsPerCheckpoint,
        });
      } catch (err) {
        this.reportCheckpointFailure(
          'build-failed',
          `Built an invalid checkpoint at slot ${this.targetSlot} (skipping proposal)`,
          {
            slot: this.targetSlot,
            checkpointNumber: this.checkpointNumber,
            blocksBuilt: blocksInCheckpoint.length,
            reason: 'invalid_checkpoint',
            checkpoint: checkpoint.header.toInspect(),
          },
          { level: 'error', err },
        );
        return undefined;
      }

      // Record checkpoint-level build metrics
      this.checkpointMetrics.recordCheckpointBuild(
        checkpointBuildTimer.ms(),
        blocksInCheckpoint.length,
        checkpoint.getStats().txCount,
        Number(checkpoint.header.totalManaUsed.toBigInt()),
      );
      this.logCheckpointEvent('built', `Checkpoint built for slot ${this.targetSlot}`, {
        slot: this.targetSlot,
        buildSlot: this.getBuildSlot(),
        checkpointNumber: this.checkpointNumber,
        proposer: this.proposer?.toString(),
        attestorAddress: this.attestorAddress.toString(),
        publisherAddress: this.publisher.getSenderAddress().toString(),
        blocksBuilt: blocksInCheckpoint.length,
        txCount: checkpoint.getStats().txCount,
        totalMana: Number(checkpoint.header.totalManaUsed.toBigInt()),
      });

      // In fisherman mode, return the checkpoint without broadcasting or collecting attestations
      if (this.config.fishermanMode) {
        this.log.info(
          `Built checkpoint for slot ${this.targetSlot} with ${blocksInCheckpoint.length} blocks. ` +
            `Skipping proposal in fisherman mode.`,
          {
            slot: this.targetSlot,
            checkpoint: checkpoint.header.toInspect(),
            blocksBuilt: blocksInCheckpoint.length,
          },
        );
        this.metrics.recordCheckpointSuccess();
        return { kind: 'built-only', checkpoint };
      }

      // Re-check L1 gas against the publisher cap after building: if fees rose above the cap while the checkpoint was
      // built, the L1 proposal is unlikely to mine, so abandon before gossiping so the next slot does not pipeline on
      // top of a checkpoint that will not land.
      if (this.config.skipBuildingAboveL1GasPriceMax) {
        let aboveCap: L1GasPriceAboveCap | undefined;
        try {
          aboveCap = await this.publisher.getL1GasPriceAboveCap();
        } catch (err) {
          this.log.warn(`Failed to compare L1 gas price against the publisher cap, broadcasting anyway`, {
            slot: this.targetSlot,
            checkpointNumber: this.checkpointNumber,
            err,
          });
        }
        if (aboveCap) {
          this.reportCheckpointFailure(
            'build-failed',
            `Skipping checkpoint broadcast for slot ${this.targetSlot}: L1 gas above cap`,
            {
              slot: this.targetSlot,
              checkpointNumber: this.checkpointNumber,
              ...aboveCap,
              publisher: this.publisher.getSenderAddress(),
              reason: 'l1_gas_price_above_cap',
            },
            { level: 'info' },
          );
          this.metrics.recordCheckpointProposalFailed('l1_gas_price_above_cap');
          return undefined;
        }
      }

      // Validate the header and the Inbox consumption against L1 state before broadcasting: the parent the header
      // builds on, the final message position resolving to a live bucket, and L1's settlement, cap and censorship
      // rules. If this fails the slot is aborted before any gossip work. The pipelined parent is supplied through
      // the simulation overrides, so this verdict is conditional on that parent landing; the pre-publication
      // preflight repeats it once the parent has landed, keeping only the assumptions still outstanding then.
      // The simulation is bounded by the attestation deadline: a verdict that arrives once no validator can attest
      // any more must not lead to signing.
      try {
        await this.preflightWithinDeadline(
          checkpoint.header,
          consumption.consumedTotalMsgCount,
          simulationOverridesPlan,
          this.getAttestationDeadline(),
        );
      } catch (err) {
        if (err instanceof SequencerInterruptedError) {
          return undefined;
        }
        const reason = err instanceof PreflightDeadlineError ? 'header_validation_timeout' : 'header_validation_failed';
        this.log.error(`Pre-broadcast header and Inbox validation failed for slot ${this.targetSlot}; aborting`, err, {
          slot: this.targetSlot,
          checkpointNumber: this.checkpointNumber,
          consumedTotalMsgCount: consumption.consumedTotalMsgCount,
          inboxRollingHash: checkpoint.header.inboxRollingHash.toString(),
          reason,
        });
        this.metrics.recordCheckpointProposalFailed(reason);
        this.eventEmitter.emit('header-validation-failed', {
          slot: this.targetSlot,
          checkpointNumber: this.checkpointNumber,
          reason: err instanceof Error ? err.message : String(err),
        });
        return undefined;
      }

      if (this.config.claimParentArchiveRoot) {
        this.log.warn(`Claiming the parent's archive root for checkpoint ${this.checkpointNumber} (testing only)`, {
          checkpointNumber: this.checkpointNumber,
          slot: this.targetSlot,
        });
        checkpoint.archive = new AppendOnlyTreeSnapshot(
          checkpoint.header.lastArchiveRoot,
          checkpoint.archive.nextAvailableLeafIndex,
        );
      }

      // Create the checkpoint proposal and broadcast it
      const proposal = await this.validatorClient.createCheckpointProposal(
        checkpoint.header,
        checkpoint.archive.root,
        this.checkpointNumber,
        feeAssetPriceModifier,
        blockPendingBroadcast,
        this.proposer,
        checkpointProposalOptions,
      );

      // Advance our own optimistic proposed-checkpoint tip locally before gossiping. Gossipsub
      // doesn't echo our own messages back, so this is how the proposer makes its own proposed
      // checkpoint visible for pipelining the next slot. Built from local checkpoint data — never
      // from the broadcast proposal archive, which may be deliberately corrupted under test flags.
      // claimParentArchiveRoot corrupts the local archive too, so it is paired with skipPushProposedBlocksToArchiver.
      // Fail closed: if this throws, the outer catch aborts the slot before gossiping.
      await this.syncProposedCheckpointToArchiver(
        checkpoint,
        proposal,
        blocksInCheckpoint.length,
        feeAssetPriceModifier,
      );

      const blockProposedAt = this.dateProvider.now();
      if (this.config.skipBroadcastCheckpointProposal) {
        // Test-only: suppress the CheckpointProposal so peers never see a proposed checkpoint for
        // this slot, but still broadcast the held last block standalone so peers' archivers ingest
        // it as a proposed-but-uncheckpointed tip — the exact orphan-block state that
        // pruneOrphanProposedBlocks / checkSync must handle.
        if (blockPendingBroadcast && !this.config.skipBroadcastProposals) {
          await this.p2pClient.broadcastProposal(blockPendingBroadcast);
        }
      } else if (!this.config.skipBroadcastProposals) {
        await this.p2pClient.broadcastCheckpointProposal(proposal);
        this.checkpointMetrics.noteCheckpointBroadcast(this.dateProvider.now());
      }

      // Return immediately after broadcast — attestation collection happens in the background.
      return {
        kind: 'broadcast',
        checkpoint,
        proposal,
        blockProposedAt,
        consumedTotalMsgCount: consumption.consumedTotalMsgCount,
        simulationOverridesPlan,
      };
    } catch (err) {
      if (err && (err instanceof DutyAlreadySignedError || err instanceof SlashingProtectionError)) {
        // swallow this error. It's already been logged by a function deeper in the stack
        this.yieldedToHAPeer = true;
        return undefined;
      }

      this.log.error(`Error building checkpoint at slot ${this.targetSlot}`, err);
      return undefined;
    }
  }

  /**
   * Builds blocks for a checkpoint within the current slot.
   */
  @trackSpan('CheckpointProposalJob.buildBlocksForCheckpoint')
  private async buildBlocksForCheckpoint(
    checkpointBuilder: CheckpointBuilder,
    timestamp: bigint,
    blockProposalOptions: BlockProposalOptions,
    consumption: CheckpointInboxConsumption,
  ): Promise<BlockBuildingResult> {
    const blocksInCheckpoint: L2Block[] = [];
    const txHashesAlreadyIncluded = new Set<string>();
    const initialBlockNumber = BlockNumber(this.syncedToBlockNumber + 1);

    // Last block in the checkpoint will usually be flagged as pending broadcast, so we send it along with the checkpoint proposal
    let blockPendingBroadcast: BlockProposal | undefined = undefined;

    while (true) {
      const blocksBuilt = blocksInCheckpoint.length;
      const indexWithinCheckpoint = IndexWithinCheckpoint(blocksBuilt);
      const blockNumber = BlockNumber(initialBlockNumber + blocksBuilt);

      if (blocksBuilt >= this.config.maxBlocksPerCheckpoint) {
        this.log.debug(`Reached max blocks per checkpoint`, {
          slot: this.targetSlot,
          blocksBuilt,
          maxBlocksPerCheckpoint: this.config.maxBlocksPerCheckpoint,
        });
        break;
      }

      const nowSeconds = this.dateProvider.now() / 1000;
      const timingInfo = this.timetable.selectNextSubslot(this.targetSlot, nowSeconds);

      if (!timingInfo.canStart) {
        this.log.debug(`Not enough time left in slot to start another block`, {
          slot: this.targetSlot,
          blocksBuilt,
          nowSeconds,
        });
        // Streaming Inbox: the sub-slot schedule ran out mid-checkpoint, so the cursor may sit at a prefix that is not
        // a live L1 bucket end, which no checkpoint can be published on. Resolve once and, if it is not one, build one
        // more block rather than lose the slot; this is the only place the loop overrides the timetable. A cursor
        // still at the checkpoint start needs nothing: the parent checkpoint already ended on a live bucket end.
        if (consumption.hasConsumedInThisCheckpoint) {
          const forced = await this.buildForcedEndpointBlock(checkpointBuilder, consumption, {
            blockTimestamp: timestamp,
            blockNumber,
            indexWithinCheckpoint,
            txHashesAlreadyIncluded,
            blockProposalOptions,
          });
          if (forced.kind === 'aborted') {
            return { aborted: true };
          }
          if (forced.kind === 'built') {
            blocksInCheckpoint.push(forced.block);
            blockPendingBroadcast = forced.proposal;
          }
        }
        break;
      }

      // Streaming Inbox: select this block's message range against the current (not-yet-advanced) consumption
      // cursor. The state is only advanced once the block builds successfully, so a failed build (retried in a
      // later sub-slot) re-derives the range rather than losing it. The builder inserts the messages and rolls them
      // back with the fork on failure. The endpoint must be reached by whichever block ends the checkpoint, which
      // includes the block that reaches the per-checkpoint block cap, not just the timetable's last sub-slot.
      const maxBlocks = Math.min(this.config.maxBlocksPerCheckpoint, this.timetable.getMaxBlocksPerCheckpoint());
      const isCheckpointFinalBlock = timingInfo.isLastBlock || blocksBuilt + 1 >= maxBlocks;
      const selection = await consumption.selectRange({
        isFinalBlock: isCheckpointFinalBlock,
        buildDeadline: timingInfo.deadline,
      });

      // No checkpoint ending on the messages this block could consume can be published: stop before signing
      // anything more and give up the slot.
      if (selection.kind === 'abort') {
        this.reportStreamingAbort(consumption, selection.reason, {
          blocksBuilt,
          blockNumber,
          ...selection.context,
        });
        return { aborted: true };
      }

      const buildResult = await this.buildSingleBlock(checkpointBuilder, {
        // Create all blocks with the same timestamp
        blockTimestamp: timestamp,
        // Create an empty block if we haven't already and this is the last one
        forceCreate: timingInfo.isLastBlock && blocksBuilt === 0 && this.config.buildCheckpointIfEmpty,
        buildDeadline: new Date(timingInfo.deadline * 1000),
        blockNumber,
        indexWithinCheckpoint,
        txHashesAlreadyIncluded,
        l1ToL2Messages: selection.range.messages,
      });

      // If we failed to build the block due to insufficient txs, we try again if there is still time left in the slot
      if (buildResult.kind === 'skipped') {
        // If this was the last subslot, we're done.
        if (timingInfo.isLastBlock) {
          break;
        }
        // Otherwise, if there is still time for more blocks, we wait until the next subslot and try again
        await this.waitUntilNextSubslot(timingInfo.deadline);
        continue;
      }

      // If there was an error building the block, we just exit the loop and give up the rest of the slot.
      // We don't want to risk building more blocks if something went wrong.
      if (buildResult.kind === 'failed') {
        if (!(buildResult.error instanceof SequencerInterruptedError)) {
          this.log.warn(`Halting block building for slot ${this.targetSlot}`, {
            slot: this.targetSlot,
            blocksBuilt,
            error: buildResult.error,
          });
        }
        break;
      }

      const { block, usedTxs } = buildResult;
      this.checkpointMetrics.noteCheckpointBlockBuilt(this.dateProvider.now(), {
        isFirstBlock: blocksBuilt === 0,
        isLastBlock: timingInfo.isLastBlock,
      });

      blocksInCheckpoint.push(block);
      usedTxs.forEach(tx => txHashesAlreadyIncluded.add(tx.txHash.toString()));

      const { proposal, blockPrefixRef } = await this.commitBuiltBlock(
        block,
        usedTxs,
        selection.range,
        consumption,
        blockProposalOptions,
      );

      await this.notifyBlockReadyToBroadcast({
        block,
        blockNumber,
        indexWithinCheckpoint,
        timingInfo,
        inboxPrefixRef: blockPrefixRef,
        consumedMessageCount: consumption.consumedTotalMsgCount,
        blocksBuiltIncludingThis: blocksInCheckpoint.length,
        maxBlocksInCheckpoint: maxBlocks,
      });

      // If this is the last block, do not broadcast it, since it will be included in the checkpoint proposal.
      if (timingInfo.isLastBlock) {
        this.log.verbose(`Completed final block ${blockNumber} for slot ${this.targetSlot}`, {
          slot: this.targetSlot,
          blockNumber,
          blocksBuilt,
        });

        blockPendingBroadcast = proposal;
        break;
      }

      // Once we have a signed proposal and the archiver agreed with our proposed block, then we broadcast it.
      if (proposal && !this.config.skipBroadcastProposals) {
        await this.p2pClient.broadcastProposal(proposal);
      }

      // Wait until the next block's start time
      await this.waitUntilNextSubslot(timingInfo.deadline);
    }

    this.log.verbose(`Block building loop completed for slot ${this.targetSlot}`, {
      slot: this.targetSlot,
      blocksBuilt: blocksInCheckpoint.length,
    });

    return { aborted: false, blocksInCheckpoint, blockPendingBroadcast };
  }

  /**
   * Awaits the injected test hook, if any, at the instant a block is signed and stored locally but not yet on the
   * wire. Absent hooks cost one undefined check, and a hook that throws fails the checkpoint the same way the
   * archiver sync above it does, so a test cannot leave the job blocked by a broken hook.
   *
   * `remainingBuildSubslots` is a snapshot taken here: a hook that holds the job spends the slot's real budget, so a
   * caller that needs to know whether another block can still be built asks the `schedule` view instead. That view
   * answers for the loop's own next iteration, which happens no earlier than this sub-slot's deadline because the
   * loop waits it out, and which stops at the checkpoint's block-count cap regardless of how much time is left.
   */
  private async notifyBlockReadyToBroadcast(opts: {
    block: L2Block;
    blockNumber: BlockNumber;
    indexWithinCheckpoint: IndexWithinCheckpoint;
    timingInfo: Extract<SubslotSelection, { canStart: true }>;
    inboxPrefixRef: InboxMessagePrefixRef;
    consumedMessageCount: bigint;
    blocksBuiltIncludingThis: number;
    maxBlocksInCheckpoint: number;
  }): Promise<void> {
    const onCheckpointPhase = this.testHooks?.onCheckpointPhase;
    if (onCheckpointPhase === undefined) {
      return;
    }
    const { block, timingInfo } = opts;
    const subslotIndex = timingInfo.index;
    const subslotDeadline = timingInfo.deadline;
    const sendDeadline =
      this.timetable.getCheckpointProposalReceiveDeadline(this.targetSlot) - this.timetable.p2pPropagationTime;
    await onCheckpointPhase({
      phase: 'block-ready-to-broadcast',
      slot: this.targetSlot,
      checkpointNumber: this.checkpointNumber,
      blockNumber: opts.blockNumber,
      indexWithinCheckpoint: opts.indexWithinCheckpoint,
      blockHash: await block.hash(),
      isStandalone: !timingInfo.isLastBlock,
      remainingBuildSubslots: Math.max(0, opts.maxBlocksInCheckpoint - (subslotIndex + 1)),
      subslotIndex,
      proposalSendDeadline: new Date(sendDeadline * 1000),
      consumedMessageCount: opts.consumedMessageCount,
      inboxPrefixRef: opts.inboxPrefixRef,
      schedule: {
        nowMs: () => this.dateProvider.now(),
        selectNextBuildSubslot: nowSeconds => this.selectNextBuildSubslot(nowSeconds, subslotDeadline),
        canBuildAnotherBlock: nowSeconds => {
          if (opts.blocksBuiltIncludingThis >= opts.maxBlocksInCheckpoint) {
            return false;
          }
          const next = this.selectNextBuildSubslot(nowSeconds, subslotDeadline);
          return next.canStart && next.index > subslotIndex;
        },
        getProposalReceiveDeadlineSeconds: () => this.timetable.getCheckpointProposalReceiveDeadline(this.targetSlot),
        getProposalReceiveStartSeconds: () => this.timetable.getCheckpointProposalReceiveStart(this.targetSlot),
        getAttestationDeadlineSeconds: () => this.timetable.getAttestationDeadline(this.targetSlot),
      },
    });
  }

  /**
   * The sub-slot the build loop would select on the iteration after one that ended at `subslotDeadline`. The loop
   * waits out that deadline before re-selecting, so the selection never happens earlier than it however quickly the
   * block was built — asking the timetable at the current instant instead would report the sub-slot just used.
   */
  private selectNextBuildSubslot(nowSeconds: number, subslotDeadline: number): SubslotSelection {
    return this.timetable.selectNextSubslot(this.targetSlot, Math.max(nowSeconds, subslotDeadline));
  }

  /**
   * Ends the checkpoint at a live L1 bucket end with one extra message-only block, after the sub-slot schedule ran
   * out mid-checkpoint. Resolves the endpoint the way the checkpoint's final block would; when the cursor already is
   * one, nothing is built and the checkpoint publishes as it stands. The block carries no transactions: it is
   * already past the schedule, so it must not spend its remaining time executing any.
   *
   * Returns the block and its signed proposal, `not-needed` when the cursor already sits on a live bucket end, or an
   * abort when the checkpoint has to be abandoned. The abort is already reported. The consumption cursor advances to
   * the endpoint only once the block has built.
   */
  private async buildForcedEndpointBlock(
    checkpointBuilder: CheckpointBuilder,
    consumption: CheckpointInboxConsumption,
    opts: {
      blockTimestamp: bigint;
      blockNumber: BlockNumber;
      indexWithinCheckpoint: IndexWithinCheckpoint;
      txHashesAlreadyIncluded: Set<string>;
      blockProposalOptions: BlockProposalOptions;
    },
  ): Promise<
    | { kind: 'built'; block: L2Block; proposal: BlockProposal | undefined }
    | { kind: 'not-needed' }
    | { kind: 'aborted' }
  > {
    const decision = await consumption.resolveForcedEndpoint({
      blockNumber: opts.blockNumber,
      getDeadline: () => this.getForcedEndpointBlockDeadline(),
    });
    if (decision.kind === 'abort') {
      this.reportStreamingAbort(consumption, decision.reason, { phase: 'forced_tail_block', ...decision.context });
      return { kind: 'aborted' };
    }
    if (decision.kind === 'already-at-endpoint') {
      return { kind: 'not-needed' };
    }

    const buildResult = await this.buildSingleBlock(checkpointBuilder, {
      forceCreate: true,
      skipTransactions: true,
      blockTimestamp: opts.blockTimestamp,
      buildDeadline: decision.deadline,
      blockNumber: opts.blockNumber,
      indexWithinCheckpoint: opts.indexWithinCheckpoint,
      txHashesAlreadyIncluded: opts.txHashesAlreadyIncluded,
      l1ToL2Messages: decision.range.messages,
    });
    if (buildResult.kind !== 'built') {
      this.reportStreamingAbort(consumption, 'inbox_completion_unresolved', {
        phase: 'forced_tail_block',
        cause: buildResult.kind === 'skipped' ? buildResult.reason : buildResult.error.message,
        endpointTotalMsgCount: decision.range.end.totalMessageCount,
      });
      return { kind: 'aborted' };
    }

    const { proposal } = await this.commitBuiltBlock(
      buildResult.block,
      buildResult.usedTxs,
      decision.range,
      consumption,
      opts.blockProposalOptions,
    );
    this.checkpointMetrics.noteCheckpointBlockBuilt(this.dateProvider.now(), {
      isFirstBlock: false,
      isLastBlock: true,
    });
    return { kind: 'built', block: buildResult.block, proposal };
  }

  /**
   * Build deadline for the forced endpoint block. The proposer timetable's last block build time already budgets
   * checkpoint preparation and propagation ahead of the receive deadline validators enforce on ingress, so it is the
   * bound. Past it the block is still attempted (a late proposal beats an unpublishable checkpoint), bounded by that
   * receive deadline less one propagation budget. The attestation deadline is a re-execution cutoff and never applies.
   */
  private getForcedEndpointBlockDeadline(): { deadline: Date; pastLastBlockBuildTime: boolean } {
    const lastBlockBuildTime = this.timetable.getLastBlockBuildTime(this.targetSlot);
    if (this.dateProvider.now() / 1000 < lastBlockBuildTime) {
      return { deadline: new Date(lastBlockBuildTime * 1000), pastLastBlockBuildTime: false };
    }
    const hardStop =
      this.timetable.getCheckpointProposalReceiveDeadline(this.targetSlot) - this.timetable.p2pPropagationTime;
    return { deadline: new Date(hardStop * 1000), pastLastBlockBuildTime: true };
  }

  /**
   * Commits the Inbox range a block was built over, then signs and stores the block. The loop and the forced tail
   * block share it; what to do with the signed proposal (gossip it or hold it for the checkpoint) stays theirs.
   */
  private async commitBuiltBlock(
    block: L2Block,
    usedTxs: Tx[],
    range: InboxMessageRange,
    consumption: CheckpointInboxConsumption,
    blockProposalOptions: BlockProposalOptions,
  ): Promise<{ proposal: BlockProposal | undefined; blockPrefixRef: InboxMessagePrefixRef }> {
    // Streaming Inbox: the block built successfully, so advance the cursor to the prefix it consumed through and
    // sign that prefix as this block's reference. A block that consumed nothing re-signs the cursor's prefix.
    const blockPrefixRef = consumption.commit(range);

    // Sign the block proposal. This will throw if HA signing fails.
    const proposal = await this.createBlockProposal(
      block,
      usedTxs,
      {
        ...blockProposalOptions,
        broadcastInvalidBlockProposal:
          blockProposalOptions.broadcastInvalidBlockProposal ||
          block.indexWithinCheckpoint === this.config.invalidBlockProposalIndexWithinCheckpoint,
      },
      blockPrefixRef,
    );

    // Sync the proposed block to the archiver to make it available, only after we've managed to sign the proposal,
    // so we avoid polluting our archive with a block that would fail.
    // We wait for the sync to succeed, as this helps catch consistency errors, even if it means we lose some time for block-building.
    // If this throws, we abort the entire checkpoint.
    await this.syncProposedBlockToArchiver(block, blockPrefixRef);

    return { proposal, blockPrefixRef };
  }

  /** Creates a block proposal for a given block via the validator client (unless in fisherman mode) */
  private createBlockProposal(
    block: L2Block,
    usedTxs: Tx[],
    blockProposalOptions: BlockProposalOptions,
    inboxPrefixRef: InboxMessagePrefixRef,
  ): Promise<BlockProposal | undefined> {
    if (this.config.fishermanMode) {
      this.log.info(`Skipping block proposal for block ${block.number} in fisherman mode`);
      return Promise.resolve(undefined);
    }
    return this.validatorClient.createBlockProposal(
      block.header,
      this.checkpointNumber,
      block.indexWithinCheckpoint,
      block.archive.root,
      usedTxs,
      this.proposer,
      inboxPrefixRef,
      blockProposalOptions,
    );
  }

  /**
   * Reports that the streaming Inbox selection cannot complete this checkpoint and the slot is abandoned: the
   * checkpoint event, an operator warning and the failure metric. The blocks already signed are content-valid; only
   * the checkpoint that would end on them is unpublishable.
   */
  private reportStreamingAbort(
    consumption: CheckpointInboxConsumption,
    reason: string,
    extraContext: Record<string, unknown> = {},
  ): void {
    const context = {
      slot: this.targetSlot,
      checkpointNumber: this.checkpointNumber,
      ...consumption.toLogContext(),
      reason,
      ...extraContext,
    };
    this.reportCheckpointFailure(
      'build-failed',
      `Streaming Inbox consumption cannot complete this checkpoint; abandoning slot ${this.targetSlot}`,
      context,
      { level: 'warn' },
    );
    this.metrics.recordCheckpointProposalFailed(reason);
    this.eventEmitter.emit('checkpoint-build-aborted', {
      slot: this.targetSlot,
      checkpointNumber: this.checkpointNumber,
      reason,
      consumedTotalMsgCount: consumption.consumedTotalMsgCount,
    });
  }

  /**
   * Sleeps until it is time to produce the next block in the slot.
   * @param nextSubslotStart - Absolute wall-clock timestamp in seconds of the previous sub-slot deadline.
   */
  @trackSpan('CheckpointProposalJob.waitUntilNextSubslot')
  protected async waitUntilNextSubslot(nextSubslotStart: number) {
    this.setState(SequencerState.WAITING_UNTIL_NEXT_BLOCK);
    this.log.verbose(`Waiting until time for the next block at ${nextSubslotStart}s`, {
      slot: this.targetSlot,
    });
    await this.awaitInterruptibleSleep(Math.max(0, nextSubslotStart * 1000 - this.dateProvider.now()));
  }

  /** Builds a single block. Called from the main block building loop. */
  @trackSpan('CheckpointProposalJob.buildSingleBlock')
  protected async buildSingleBlock(
    checkpointBuilder: CheckpointBuilder,
    opts: {
      forceCreate?: boolean;
      /** Build over the messages alone, without offering the builder any transaction to execute. */
      skipTransactions?: boolean;
      blockTimestamp: bigint;
      blockNumber: BlockNumber;
      indexWithinCheckpoint: IndexWithinCheckpoint;
      buildDeadline: Date | undefined;
      txHashesAlreadyIncluded: Set<string>;
      /** Streaming Inbox message bundle for this block's L1-to-L2 tree; empty when it consumes nothing. */
      l1ToL2Messages: Fr[];
    },
  ): Promise<BlockBuildAttempt> {
    const {
      blockTimestamp,
      forceCreate,
      skipTransactions,
      blockNumber,
      indexWithinCheckpoint,
      buildDeadline,
      txHashesAlreadyIncluded,
      l1ToL2Messages,
    } = opts;

    this.log.verbose(
      `Preparing block ${blockNumber} index ${indexWithinCheckpoint} at checkpoint ${this.checkpointNumber} for slot ${this.targetSlot}`,
      { ...checkpointBuilder.getConstantData(), ...opts },
    );

    try {
      // Wait until we have enough txs to build the block
      const { canStartBuilding, minTxs } = await this.waitForMinTxs(opts);
      if (!canStartBuilding) {
        this.reportCheckpointFailure(
          'block-build-failed',
          `Not enough age-eligible txs to build block ${blockNumber} at index ${indexWithinCheckpoint} in slot ${this.targetSlot} (needs ${minTxs} eligible)`,
          {
            reason: 'insufficient_txs',
            blockNumber,
            slot: this.targetSlot,
            checkpointNumber: this.checkpointNumber,
            indexWithinCheckpoint,
            minTxs,
          },
          { level: 'verbose' },
        );
        this.eventEmitter.emit('block-tx-count-check-failed', { minTxs, slot: this.targetSlot });
        this.metrics.recordBlockProposalFailed('insufficient_txs');
        return { kind: 'skipped', reason: 'insufficient-txs' };
      }

      // Create iterator to pending txs. We filter out txs already included in previous blocks in the checkpoint
      // just in case p2p failed to sync the provisional block and didn't get to remove those txs from the mempool yet.
      // Block building only executes txs, so we skip loading their proofs unless these same tx objects get attached
      // to the broadcasted proposals via publishTxsWithProposals.
      const pendingTxs = skipTransactions
        ? noTransactions()
        : filter(
            this.p2pClient.iterateEligiblePendingTxs({ includeProof: !!this.config.publishTxsWithProposals }),
            tx => !txHashesAlreadyIncluded.has(tx.txHash.toString()),
          );

      this.log.debug(`Building block ${blockNumber} at index ${indexWithinCheckpoint} for slot ${this.targetSlot}`, {
        slot: this.targetSlot,
        blockNumber,
        indexWithinCheckpoint,
      });
      this.setState(SequencerState.CREATING_BLOCK);

      // Per-block limits are operator overrides (from SEQ_MAX_L2_BLOCK_GAS etc.) further capped
      // by remaining checkpoint-level budgets inside CheckpointBuilder before each block is built.
      // minValidTxs is passed into the builder so it can reject the block *before* updating state.
      // A zero-tx block is proven by the no-txs block-root circuit at any index, but one carrying neither txs
      // nor messages past the first block is pure padding, so the floor for minValidTxs is 1 there.
      const configuredMinValidTxs = forceCreate ? 0 : (this.config.minValidTxsPerBlock ?? minTxs);
      const minValidTxs =
        indexWithinCheckpoint > 0 && l1ToL2Messages.length === 0
          ? Math.max(configuredMinValidTxs, 1)
          : configuredMinValidTxs;
      const blockBuilderOptions: BlockBuilderOptions = {
        maxTransactions: this.config.maxTxsPerBlock,
        maxBlockGas:
          this.config.maxL2BlockGas !== undefined || this.config.maxDABlockGas !== undefined
            ? new Gas(this.config.maxDABlockGas ?? Infinity, this.config.maxL2BlockGas ?? Infinity)
            : undefined,
        deadline: buildDeadline,
        isBuildingProposal: true,
        minValidTxs,
        maxBlocksPerCheckpoint: this.timetable.getMaxBlocksPerCheckpoint(),
        perBlockAllocationMultiplier: this.config.perBlockAllocationMultiplier,
        perBlockDAAllocationMultiplier: this.config.perBlockDAAllocationMultiplier,
        l1ToL2Messages,
      };

      // Actually build the block by executing txs. The builder throws InsufficientValidTxsError
      // if the number of successfully processed txs is below minValidTxs, ensuring state is not
      // updated for blocks that will be discarded.
      const buildResult = await this.buildSingleBlockWithCheckpointBuilder(
        checkpointBuilder,
        pendingTxs,
        blockNumber,
        blockTimestamp,
        blockBuilderOptions,
      );

      // If any txs failed during execution, drop them from the mempool so we don't pick them up again
      await this.dropFailedTxsFromP2P(buildResult.failedTxs);

      if (buildResult.status === 'insufficient-valid-txs') {
        this.reportCheckpointFailure(
          'block-build-failed',
          `Block ${blockNumber} at index ${indexWithinCheckpoint} on slot ${this.targetSlot} has too few valid txs to be proposed`,
          {
            reason: 'insufficient_valid_txs',
            slot: this.targetSlot,
            checkpointNumber: this.checkpointNumber,
            blockNumber,
            numTxs: buildResult.processedCount,
            indexWithinCheckpoint,
            minValidTxs,
          },
          { level: 'warn' },
        );
        this.eventEmitter.emit('block-build-failed', {
          reason: `Insufficient valid txs`,
          slot: this.targetSlot,
        });
        this.metrics.recordBlockProposalFailed('insufficient_valid_txs');
        return { kind: 'skipped', reason: 'insufficient-valid-txs' };
      }

      // Block creation succeeded, emit stats and metrics
      const { block, publicProcessorDuration, usedTxs, blockBuildDuration, numTxs } = buildResult;

      const blockStats = {
        eventName: 'l2-block-built',
        duration: blockBuildDuration,
        publicProcessDuration: publicProcessorDuration,
        ...block.getStats(),
      } satisfies L2BlockBuiltStats;

      const blockHash = await block.hash();
      const txHashes = block.body.txEffects.map(tx => tx.txHash);
      const manaPerSec = block.header.totalManaUsed.toNumberUnsafe() / (blockBuildDuration / 1000);

      this.log.info(
        `Built block ${block.number} at checkpoint ${this.checkpointNumber} for slot ${this.targetSlot} with ${numTxs} txs`,
        { blockHash, txHashes, manaPerSec, ...blockStats },
      );

      // `slot` is the target/submission slot (may be one ahead when pipelining),
      // `buildSlot` is the wall-clock slot during which the block was actually built.
      this.eventEmitter.emit('block-proposed', {
        blockNumber: block.number,
        blockHash,
        checkpointNumber: this.checkpointNumber,
        indexWithinCheckpoint: block.indexWithinCheckpoint,
        slot: this.targetSlot,
        buildSlot: this.getBuildSlot(),
      });
      this.metrics.recordBuiltBlock(blockBuildDuration, block.header.totalManaUsed.toNumberUnsafe(), this.targetSlot);

      return { kind: 'built', block, usedTxs };
    } catch (err: any) {
      this.eventEmitter.emit('block-build-failed', {
        reason: err.message,
        slot: this.targetSlot,
      });
      this.reportCheckpointFailure(
        'block-build-failed',
        `Error building block`,
        {
          reason: err instanceof Error ? err.message : String(err),
          slot: this.targetSlot,
          checkpointNumber: this.checkpointNumber,
          blockNumber,
        },
        { level: 'error', err },
      );
      this.metrics.recordBlockProposalFailed(err.name || 'unknown_error');
      this.metrics.recordFailedBlock();
      return { kind: 'failed', error: err };
    }
  }

  /** Uses the checkpoint builder to build a block, catching InsufficientValidTxsError. */
  private async buildSingleBlockWithCheckpointBuilder(
    checkpointBuilder: CheckpointBuilder,
    pendingTxs: AsyncIterable<Tx>,
    blockNumber: BlockNumber,
    blockTimestamp: bigint,
    blockBuilderOptions: BlockBuilderOptions,
  ) {
    try {
      const workTimer = new Timer();
      const result = await checkpointBuilder.buildBlock(pendingTxs, blockNumber, blockTimestamp, blockBuilderOptions);
      const blockBuildDuration = workTimer.ms();
      return { ...result, blockBuildDuration, status: 'success' as const };
    } catch (err: unknown) {
      if (isErrorClass(err, InsufficientValidTxsError)) {
        return {
          failedTxs: err.failedTxs,
          processedCount: err.processedCount,
          status: 'insufficient-valid-txs' as const,
        };
      }
      throw err;
    }
  }

  /** Waits until minTxs are available on the pool for building a block. */
  @trackSpan('CheckpointProposalJob.waitForMinTxs')
  private async waitForMinTxs(opts: {
    forceCreate?: boolean;
    blockNumber: BlockNumber;
    indexWithinCheckpoint: IndexWithinCheckpoint;
    buildDeadline: Date | undefined;
    /** Streaming Inbox message bundle this block consumes; a non-empty bundle permits a zero-tx (message-only) block. */
    l1ToL2Messages: Fr[];
  }): Promise<{ canStartBuilding: boolean; minTxs: number }> {
    const { indexWithinCheckpoint, blockNumber, buildDeadline, forceCreate } = opts;

    // A non-empty streaming Inbox bundle is work on its own: the block must be produced even with zero txs,
    // regardless of minTxsPerBlock, so the messages get inserted (message-only block).
    // Without a bundle, a non-first block needs at least one tx to avoid empty filler blocks even when
    // minTxsPerBlock is zero.
    const hasStreamingBundle = opts.l1ToL2Messages.length > 0;
    const minTxs = hasStreamingBundle
      ? 0
      : indexWithinCheckpoint > 0 && this.config.minTxsPerBlock === 0
        ? 1
        : this.config.minTxsPerBlock;

    // Latest time to keep waiting for txs: wait_for_txs_deadline = block_build_deadline(k) - min_block_duration.
    const startBuildingDeadline = buildDeadline
      ? new Date(buildDeadline.getTime() - this.timetable.minBlockDuration * 1000)
      : undefined;

    // Gate on age-eligible txs so we don't start building on txs the builder would then filter out for being
    // too fresh. hasEligiblePendingTxs early-exits once minTxs are eligible instead of counting the whole pool.
    while (!forceCreate && !(await this.p2pClient.hasEligiblePendingTxs(minTxs))) {
      // If we're past deadline, or we have no deadline, give up
      const now = this.dateProvider.nowAsDate();
      if (startBuildingDeadline === undefined || now >= startBuildingDeadline) {
        return { canStartBuilding: false, minTxs };
      }

      // Wait a bit before checking again
      this.setState(SequencerState.WAITING_FOR_TXS);
      this.log.verbose(
        `Waiting for ${minTxs} age-eligible txs to build block ${blockNumber} at index ${indexWithinCheckpoint} in slot ${this.targetSlot}`,
        { blockNumber, slot: this.targetSlot, indexWithinCheckpoint, minTxs },
      );
      await this.waitForTxsPollingInterval();
    }

    return { canStartBuilding: true, minTxs };
  }

  private async getSignedCommitteeAttestations(
    broadcast: CheckpointProposalBroadcast,
  ): Promise<{ attestations: CommitteeAttestationsAndSigners; attestationsSignature: Signature } | undefined> {
    const { proposal, blockProposedAt } = broadcast;
    this.setState(SequencerState.COLLECTING_ATTESTATIONS);
    const attestations = await this.waitForAttestations(proposal);
    if (!attestations) {
      return undefined;
    }
    this.checkpointMetrics.recordCheckpointAttestationDelay(this.dateProvider.now() - blockProposedAt);

    // Proposer must sign over the attestations before pushing them to L1
    const signer = this.proposer ?? this.publisher.getSenderAddress();
    try {
      const attestationsSignature = await this.validatorClient.signAttestationsAndSigners(
        attestations,
        signer,
        this.targetSlot,
        this.checkpointNumber,
      );
      return { attestations, attestationsSignature };
    } catch (err) {
      if (this.handleHASigningError(err, 'Attestations signature')) {
        return;
      }
      this.log.error(`Error signing attestations for checkpoint proposal at slot ${proposal.slotNumber}`, err);
      return undefined;
    }
  }

  /**
   * Waits for enough attestations to be collected via p2p.
   * This is run after all blocks for the checkpoint have been built.
   */
  @trackSpan('CheckpointProposalJob.waitForAttestations')
  private async waitForAttestations(
    proposal: CheckpointProposal,
  ): Promise<CommitteeAttestationsAndSigners | undefined> {
    const slotNumber = proposal.slotNumber;
    const lookup = requireStableCommittee(await this.epochCache.getCommittee(slotNumber));

    if (lookup.state === 'none') {
      throw new Error('No committee when collecting attestations');
    } else if (lookup.state === 'open') {
      this.log.verbose(`Attesting committee is empty`);
      return CommitteeAttestationsAndSigners.empty(this.getSignatureContext());
    }
    const { committee, seed, epoch } = lookup;
    this.log.debug(`Attesting committee length is ${committee.length}`, { committee });

    const numberOfRequiredAttestations = computeQuorum(committee.length);

    if (this.config.skipCollectingAttestations) {
      this.log.warn('Skipping attestation collection as per config (attesting with own keys only)');
      const attestations = await this.validatorClient?.collectOwnAttestations(proposal, this.checkpointNumber);
      this.logCheckpointAttestations('collected', committee, attestations ?? [], numberOfRequiredAttestations, {
        reason: 'collect_own_only',
      });
      return new CommitteeAttestationsAndSigners(
        orderAttestations(attestations ?? [], committee),
        this.getSignatureContext(),
      );
    }

    // Hard attestation-collection cutoff = the single consensus attestation_deadline (target_slot_start + S - 2E).
    const attestationDeadlineSeconds = this.timetable.getAttestationDeadline(this.targetSlot);
    const attestationDeadline = new Date(attestationDeadlineSeconds * 1000);

    this.metrics.recordRequiredAttestations(
      numberOfRequiredAttestations,
      Math.max(0, attestationDeadline.getTime() - this.dateProvider.now()),
    );

    const collectAttestationsTimer = new Timer();
    let collectedAttestationsCount: number = 0;
    try {
      const attestations = await this.validatorClient.collectAttestations(
        proposal,
        numberOfRequiredAttestations,
        attestationDeadline,
        this.checkpointNumber,
      );

      collectedAttestationsCount = attestations.length;

      // Trim attestations to minimum required to save L1 calldata gas
      const localAddresses = this.validatorClient.getValidatorAddresses();
      const trimmed = trimAttestations(
        attestations,
        numberOfRequiredAttestations,
        this.attestorAddress,
        localAddresses,
      );
      if (trimmed.length < attestations.length) {
        this.log.debug(`Trimmed attestations from ${attestations.length} to ${trimmed.length} for L1 submission`);
      }

      // Rollup contract requires that the signatures are provided in the order of the committee
      const sorted = orderAttestations(trimmed, committee);
      this.logCheckpointAttestations('collected', committee, attestations, numberOfRequiredAttestations, {
        submittedCount: trimmed.length,
      });

      // Manipulate the attestations if we've been configured to do so
      if (hasAttestationManipulation(this.config)) {
        return manipulateAttestations({
          config: this.config,
          epochCache: this.epochCache,
          signatureContext: this.getSignatureContext(),
          log: this.log,
          slotNumber: proposal.slotNumber,
          epoch,
          seed,
          committee,
          attestations: sorted,
        });
      }

      return new CommitteeAttestationsAndSigners(sorted, this.getSignatureContext());
    } catch (err) {
      if (err && err instanceof AttestationTimeoutError) {
        collectedAttestationsCount = err.collectedCount;
        this.logCheckpointAttestations('failed', committee, undefined, numberOfRequiredAttestations, {
          collectedCount: collectedAttestationsCount,
          reason: 'timeout',
        });
        this.log.error(
          `Timeout while waiting for attestations for checkpoint proposal at slot ${proposal.slotNumber} (collected ${collectedAttestationsCount}/${numberOfRequiredAttestations})`,
          err,
        );
      } else {
        this.logCheckpointAttestations('failed', committee, undefined, numberOfRequiredAttestations, {
          collectedCount: collectedAttestationsCount,
          reason: err instanceof Error ? err.message : String(err),
        });
        this.log.error(`Error collecting attestations for checkpoint proposal at slot ${proposal.slotNumber}`, err);
      }
      return undefined;
    } finally {
      this.metrics.recordCollectedAttestations(collectedAttestationsCount, collectAttestationsTimer.ms());
    }
  }

  private logCheckpointAttestations(
    status: 'collected' | 'failed',
    committee: EthAddress[],
    attestations: CheckpointAttestation[] | undefined,
    requiredAttestations: number,
    opts: { collectedCount?: number; submittedCount?: number; reason?: string } = {},
  ) {
    const signedValidators =
      attestations
        ?.map(attestation => attestation.getSender()?.toString())
        .filter((address): address is `0x${string}` => address !== undefined) ?? [];
    const collectedCount = opts.collectedCount ?? new Set(signedValidators).size;
    const missingValidatorCount = status === 'failed' ? Math.max(0, requiredAttestations - collectedCount) : undefined;
    this.logCheckpointEvent(`attestations-${status}`, `Checkpoint attestations ${status} for slot ${this.targetSlot}`, {
      slot: this.targetSlot,
      checkpointNumber: this.checkpointNumber,
      committeeSize: committee.length,
      requiredAttestations,
      collectedAttestations: collectedCount,
      ...(opts.submittedCount !== undefined && { submittedAttestations: opts.submittedCount }),
      ...(missingValidatorCount !== undefined && { missingValidatorCount }),
      ...(opts.reason !== undefined && { reason: opts.reason }),
    });
  }

  private async dropFailedTxsFromP2P(failedTxs: FailedTx[]) {
    if (failedTxs.length === 0) {
      return;
    }
    const failedTxData = failedTxs.map(fail => fail.tx);
    const failedTxHashes = failedTxData.map(tx => tx.getTxHash());
    const failures = failedTxs.map(fail => ({ txHash: fail.tx.getTxHash().toString(), reason: fail.error.message }));
    this.log.warn(
      `Dropping ${failedTxs.length} txs from mempool due to failures during block building for slot ${this.targetSlot}`,
      { slot: this.targetSlot, checkpointNumber: this.checkpointNumber, failures },
    );
    await this.p2pClient.handleFailedExecution(failedTxHashes);
  }

  /**
   * Adds the proposed block to the archiver so it's available via P2P.
   * Gossip doesn't echo messages back to the sender, so the proposer's archiver/world-state
   * would never receive its own block without this explicit sync.
   *
   * In fisherman mode we skip this push: the fisherman builds blocks locally for validation
   * and fee analysis only, and pushing them to the archiver causes spurious reorg cascades
   * whenever the real proposer's block arrives from L1.
   */
  private async syncProposedBlockToArchiver(block: L2Block, inboxPrefixRef: InboxMessagePrefixRef): Promise<void> {
    if (this.config.skipPushProposedBlocksToArchiver || this.config.fishermanMode) {
      this.log.warn(`Skipping push of proposed block ${block.number} to archiver`, {
        blockNumber: block.number,
        slot: block.header.globalVariables.slotNumber,
      });
      return;
    }
    // The archiver re-validates this reference against its own messages inside the insert transaction, which is what
    // stops a block built before an L1 reorg from landing after the reorg pruned the chain it belongs to.
    this.log.debug(`Syncing proposed block ${block.number} to archiver`, {
      blockNumber: block.number,
      slot: block.header.globalVariables.slotNumber,
    });
    await this.blockSink.addBlock(block, inboxPrefixRef);
    this.unclaimedFirstBlockHash ??= await block.hash();
  }

  /**
   * Adds the proposed checkpoint to the archiver so the proposer's optimistic proposed-checkpoint
   * tip advances locally. Gossip doesn't echo our own messages back, so without this the proposer
   * would never see its own proposed checkpoint and couldn't pipeline the next slot.
   *
   * Skipped whenever proposed blocks aren't pushed (`skipPushProposedBlocksToArchiver`, fisherman
   * mode): the archiver derives the checkpoint archive from its stored blocks, so without them the
   * push would fail. All blocks were already added (and awaited) during block building, so this
   * needs no retry — they are guaranteed present by the time we get here.
   */
  private async syncProposedCheckpointToArchiver(
    checkpoint: Checkpoint,
    proposal: CheckpointProposal,
    blockCount: number,
    feeAssetPriceModifier: bigint,
  ): Promise<void> {
    if (this.config.skipPushProposedBlocksToArchiver || this.config.fishermanMode) {
      return;
    }
    const startBlock = BlockNumber(this.syncedToBlockNumber + 1);
    this.log.debug(`Syncing proposed checkpoint ${this.checkpointNumber} to archiver`, {
      checkpointNumber: this.checkpointNumber,
      slot: this.targetSlot,
      startBlock,
      blockCount,
    });
    await this.blockSink.addProposedCheckpoint({
      header: checkpoint.header,
      checkpointNumber: this.checkpointNumber,
      startBlock,
      blockCount,
      totalManaUsed: checkpoint.header.totalManaUsed.toBigInt(),
      feeAssetPriceModifier,
      signer: proposal.getSender(),
    });
    this.unclaimedFirstBlockHash = undefined;
  }

  /**
   * Prunes this checkpoint's blocks from the local archiver once the job has given the checkpoint up after pushing
   * them. Until then the node serves them as its chain tip: world state applies them, the tx pool marks their txs
   * mined, and RPC users build txs on them, all of which the orphan prune would only undo seconds later. Pruning
   * every block after the parent rather than just the last one, since without the checkpoint none of them can land.
   *
   * Left to the orphan prune when the job was interrupted, since the sequencer is then stopping and the archiver sync
   * loop that runs the prune may be stopping with it, and when an HA peer holds one of the slot's duties, since the
   * peer may be proposing these very blocks and the orphan prune waits for its checkpoint proposal. Never throws: a
   * failed prune only leaves the blocks to the orphan prune.
   */
  private async pruneAbandonedCheckpointBlocks(): Promise<void> {
    const firstBlockHash = this.unclaimedFirstBlockHash;
    if (firstBlockHash === undefined || this.interrupted || this.yieldedToHAPeer) {
      return;
    }
    this.unclaimedFirstBlockHash = undefined;
    const context = {
      slot: this.targetSlot,
      checkpointNumber: this.checkpointNumber,
      parentBlockNumber: this.syncedToBlockNumber,
      firstBlockHash: firstBlockHash.toString(),
    };
    try {
      const prunedBlocks = await this.blockSink.pruneAbandonedProposedBlocks(this.syncedToBlockNumber, firstBlockHash);
      this.log.info(`Pruned the blocks of abandoned checkpoint ${this.checkpointNumber} from the local archiver`, {
        ...context,
        prunedBlocks,
      });
    } catch (err) {
      this.log.warn(
        `Failed to prune the blocks of abandoned checkpoint ${this.checkpointNumber}; leaving them to the orphan prune`,
        { ...context, error: err instanceof Error ? err.message : String(err) },
      );
    }
  }

  /** Runs fee analysis and logs checkpoint outcome as fisherman */
  private async handleCheckpointEndAsFisherman(checkpoint: Checkpoint) {
    // Perform L1 fee analysis before clearing requests
    // The callback is invoked asynchronously after the next block is mined
    const feeAnalysis = await this.publisher.analyzeL1Fees(this.targetSlot, analysis =>
      this.metrics.recordFishermanFeeAnalysis(analysis),
    );

    this.log.info(`Validation checkpoint building SUCCEEDED for slot ${this.targetSlot}`, {
      ...checkpoint.toCheckpointInfo(),
      ...checkpoint.getStats(),
      feeAnalysisId: feeAnalysis?.id,
    });

    this.publisher.clearPendingRequests();
  }

  /**
   * Helper to handle HA double-signing errors. Returns true if the error was handled (caller should yield).
   */
  private handleHASigningError(err: any, errorContext: string): boolean {
    if (err instanceof DutyAlreadySignedError || err instanceof SlashingProtectionError) {
      this.yieldedToHAPeer = true;
    }
    if (err instanceof DutyAlreadySignedError) {
      this.log.info(`${errorContext} for slot ${this.targetSlot} already signed by another HA node, yielding`, {
        slot: this.targetSlot,
        signedByNode: err.signedByNode,
      });
      return true;
    }
    if (err instanceof SlashingProtectionError) {
      this.log.info(`${errorContext} for slot ${this.targetSlot} blocked by slashing protection, yielding`, {
        slot: this.targetSlot,
        existingMessageHash: err.existingMessageHash,
        attemptedMessageHash: err.attemptedMessageHash,
      });
      return true;
    }
    return false;
  }

  /** Waits the polling interval for transactions. Extracted for test overriding. */
  protected async waitForTxsPollingInterval(): Promise<void> {
    await this.awaitInterruptibleSleep(TXS_POLLING_MS);
  }

  /** Returns fee strategy statistics captured before the publisher is disposed. */
  public getFeeStrategyComparison(): ReturnType<L1FeeAnalyzer['getStrategyComparison']> | undefined {
    return this.feeStrategyComparison;
  }
}
