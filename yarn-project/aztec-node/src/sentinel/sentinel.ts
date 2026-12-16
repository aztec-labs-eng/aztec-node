import { INITIAL_CHECKPOINT_NUMBER } from '@aztec-labs/constants';
import { type EpochCache, requireStableCommittee } from '@aztec-labs/epoch-cache';
import {
  CheckpointNumber,
  CheckpointProposalHash,
  EpochNumber,
  SlotNumber,
} from '@aztec-labs/foundation/branded-types';
import {
  compactArray,
  countWhile,
  filterAsync,
  fromEntries,
  getEntries,
  mapValues,
} from '@aztec-labs/foundation/collection';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { createLogger } from '@aztec-labs/foundation/log';
import { RunningPromise } from '@aztec-labs/foundation/running-promise';
import type { P2PClient } from '@aztec-labs/p2p';
import {
  OffenseType,
  WANT_TO_SLASH_EVENT,
  type WantToSlashArgs,
  type Watcher,
  type WatcherEmitter,
  getOffenseTypeName,
} from '@aztec-labs/slasher';
import type { SlasherConfig } from '@aztec-labs/slasher/config';
import { type L2BlockSource, getAttestationInfoFromPublishedCheckpoint } from '@aztec-labs/stdlib/block';
import type { CheckpointReexecutionTracker } from '@aztec-labs/stdlib/checkpoint';
import type { ChainConfig } from '@aztec-labs/stdlib/config';
import {
  computeQuorum,
  getEpochAtSlot,
  getSlotRangeForEpoch,
  getTimestampForSlot,
} from '@aztec-labs/stdlib/epoch-helpers';
import {
  type CheckpointAttestation,
  ConsensusPayload,
  type CoordinationSignatureContext,
} from '@aztec-labs/stdlib/p2p';
import type {
  SingleValidatorStats,
  ValidatorStats,
  ValidatorStatusHistory,
  ValidatorStatusInSlot,
  ValidatorStatusType,
  ValidatorsEpochPerformance,
  ValidatorsStats,
} from '@aztec-labs/stdlib/validators';
import { type InboxEndpointReader, checkInboxEndpoint } from '@aztec-labs/validator-client';
import EventEmitter from 'node:events';

import type { SentinelConfig } from './config.js';
import { SentinelStore } from './store.js';

export type SentinelRuntimeConfig = Pick<
  SlasherConfig,
  | 'slashInactivityTargetPercentage'
  | 'slashInactivityPenalty'
  | 'slashInactivityConsecutiveEpochThreshold'
  | 'slashUnpublishedCheckpointPenalty'
> &
  Pick<SentinelConfig, 'sentinelEpochEndBufferSlots'> &
  Pick<ChainConfig, 'l1ChainId' | 'rollupAddress'>;

/**
 * Why a valid checkpoint proposal that never reached L1 could not have landed, regardless of its proposer.
 * `unexpected-parent-appeared` matches the reason the sequencer gives when it discards its own pipelined checkpoint
 * for the same cause.
 */
type OrphanedProposalReason =
  | 'parent-not-on-l1'
  | 'parent-hash-mismatch'
  | 'unexpected-parent-appeared'
  | 'inbox-endpoint-invalidated';

const ORPHANED_PROPOSAL_REASON_DESCRIPTIONS: Record<OrphanedProposalReason, string> = {
  'parent-not-on-l1': 'the parent checkpoint it built on never landed on L1',
  'parent-hash-mismatch': 'a different checkpoint landed on L1 in place of the parent it built on',
  'unexpected-parent-appeared':
    'a checkpoint from an earlier slot landed on L1 with its checkpoint number after it was built on the previous one',
  'inbox-endpoint-invalidated':
    'its signed Inbox endpoint was invalidated on L1 (for example by an L1 reorg changing the message prefix or bucket boundary)',
};

/** Refined status of a valid checkpoint proposal for a slot whose checkpoint never reached L1. */
type UnpublishedProposalClassification =
  | { status: 'checkpoint-unpublished' }
  | { status: 'checkpoint-orphaned'; reason: OrphanedProposalReason }
  | {
      status: 'checkpoint-valid';
      reason:
        | 'equivocation'
        | 'no-proposal-data'
        | 'below-quorum'
        | 'unexpected-parent-appeared'
        | 'inbox-endpoint-invalidated'
        | 'inbox-endpoint-unverified';
    };

/**
 * Whether the classification shows the proposal conflicts with L1 state — either a checkpoint that landed in its
 * parent's or its own position, or an invalidated Inbox endpoint. A validator whose view already reflected that L1
 * state rightly declines to attest.
 */
function excusesMissingAttestations(classification: UnpublishedProposalClassification | undefined): boolean {
  return (
    classification !== undefined &&
    'reason' in classification &&
    (classification.reason === 'parent-hash-mismatch' ||
      classification.reason === 'unexpected-parent-appeared' ||
      classification.reason === 'inbox-endpoint-invalidated')
  );
}

/** Maps a validator status to its category: proposer or attestation. */
function statusToCategory(status: ValidatorStatusInSlot): ValidatorStatusType {
  switch (status) {
    case 'attestation-sent':
    case 'attestation-missed':
      return 'attestation';
    default:
      return 'proposer';
  }
}

/**
 * The Sentinel observes validator behaviour every L2 slot, classifies it into a per-slot status,
 * emits per-slot `OffenseType.UNPUBLISHED_CHECKPOINT` offenses when a proposer fails to land a
 * valid checkpoint proposal that reached quorum, aggregates slot statuses into per-epoch
 * performance once each epoch is fully observed, and emits inactivity slash payloads when a
 * validator has been inactive for the configured number of consecutive epochs.
 *
 * ## Two cadences
 *
 * The sentinel runs `work()` every quarter L2 slot and drives two independent pipelines:
 *
 * 1. **Per-slot activity recording.** `processSlot(currentSlot - 2)` runs once per slot, with a
 *    two-slot lag to let P2P attestations settle and the archiver catch up. It classifies each
 *    committee member's behaviour for that slot via `getSlotActivity` and persists the result to
 *    `SentinelStore.historyMap` (sliding window of `sentinelHistoryLengthInEpochs * epochDuration`
 *    slots, default 24 epochs).
 *
 * 2. **Per-epoch evaluation.** `processEpochEnds(currentSlot)` runs every tick too. Once
 *    `sentinelEpochEndBufferSlots` (default 2) has elapsed past an epoch's last slot AND the
 *    per-slot recorder has covered that last slot, the sentinel calls `handleEpochEnd(epoch)`.
 *    That aggregates the slot-level statuses for the epoch into per-validator `{missed, total}`,
 *    persists it to `SentinelStore.epochMap` (default 2000-epoch window), and runs the slashing
 *    decision.
 *
 * Triggering per-epoch evaluation off local L2 state — rather than waiting for L1 proof
 * publication — decouples slashing from prover availability.
 *
 * ## Six-case taxonomy in `getSlotActivity`
 *
 * For each slot, the sentinel assigns the proposer one of six statuses, ranked highest-confidence
 * first, with case 5 refined into 5a and 5b:
 *
 *  - `checkpoint-mined`        — a checkpoint covering this slot has landed on L1
 *                                (fetched on demand via `archiver.getCheckpoint({ slot })`).
 *  - `checkpoint-unpublished`  — (5a) a valid checkpoint proposal built on a parent that is on L1
 *                                reached quorum, yet the proposer did not land it.
 *  - `checkpoint-orphaned`     — (5b) a valid checkpoint proposal could not land because the parent
 *                                it built on never reached L1 (the proposer pipelining cascade), or
 *                                because an earlier slot's checkpoint landed with its number after it
 *                                had built on the previous one.
 *  - `checkpoint-valid`        — the local node re-executed a checkpoint proposal for this slot
 *                                successfully (consulted via `CheckpointReexecutionTracker`), and it
 *                                could not be refined into 5a or 5b.
 *  - `checkpoint-invalid`      — the local node re-executed a checkpoint proposal for this slot
 *                                and rejected it (e.g. header/archive/out-hash mismatch, limit
 *                                breach). Proposer-fault.
 *  - `checkpoint-unvalidated`  — the local node observed a checkpoint proposal but could not
 *                                validate it (missing blocks/txs, timeouts). Treated as
 *                                proposer-fault for slashing.
 *  - `checkpoint-missed`       — block proposals seen on P2P but no checkpoint proposal at all.
 *  - `blocks-missed`           — no block proposals seen for this slot.
 *
 * Missing-attestor faults are recorded only in `checkpoint-mined` and the three valid-proposal
 * statuses (`checkpoint-unpublished`, `checkpoint-orphaned`, `checkpoint-valid`), where the local
 * node has positive evidence the checkpoint was canonical or valid. In the other four cases the
 * proposer is at fault and no attestor penalty applies. A valid proposal that conflicts with a checkpoint
 * that landed on L1, in its parent's position or its own, is also exempt: a validator holding the landed
 * checkpoint's blocks rightly refuses it.
 *
 * Neither `checkpoint-unpublished` nor `checkpoint-orphaned` counts toward `missedProposals` or
 * inactivity slashing. Instead, `checkpoint-unpublished` emits a per-slot
 * `WANT_TO_SLASH_EVENT` with `OffenseType.UNPUBLISHED_CHECKPOINT` and
 * `slashUnpublishedCheckpointPenalty` (0 records the offense without voting to slash).
 *
 * ## Re-execution tracker
 *
 * `CheckpointReexecutionTracker` is populated by the validator client's checkpoint proposal
 * handler: `handleCheckpointProposal` records an outcome (`valid` / `invalid` / `unvalidated`) keyed
 * by slot for most validation results, but none for a proposal with an invalid signature or one
 * whose checkpoint is already on L1.
 *
 * ## Inactivity slashing
 *
 * `handleEpochPerformance` filters the epoch's per-validator stats by
 * `slashInactivityTargetPercentage` and then calls `checkPastInactivity` to require
 * `slashInactivityConsecutiveEpochThreshold` consecutive past epochs over the same threshold
 * (read from `SentinelStore.epochMap`). Only validators meeting both conditions are emitted as
 * `WANT_TO_SLASH_EVENT` with `OffenseType.INACTIVITY`. The slot-level counters that feed this —
 * `missedProposals` and `missedAttestations` — include the four proposer-fault statuses plus
 * `attestation-missed`.
 *
 * ## Escape hatch
 *
 * If `epochCache.getCommittee(slot)` reports `isEscapeHatchOpen`, per-slot recording is skipped
 * (no history entries for that slot) and per-epoch evaluation writes an empty performance map
 * (no slashing).
 */
export class Sentinel extends (EventEmitter as new () => WatcherEmitter) implements Watcher {
  protected runningPromise: RunningPromise;

  protected initialSlot: SlotNumber | undefined;
  protected lastProcessedSlot: SlotNumber | undefined;
  /** Largest epoch number for which the end-of-epoch aggregator has run. */
  protected lastEvaluatedEpoch: EpochNumber | undefined;

  /** Bumped on every history write so cached stats are never served from before the write. */
  private historyGeneration = 0;
  /**
   * Stats for the default window, shared by every caller until the next processed slot or history write. Computing them
   * scans and deserializes the full history of every validator, while the inputs only change once per slot.
   */
  private defaultStatsCache:
    | {
        lastProcessedSlot: SlotNumber;
        initialSlot: SlotNumber | undefined;
        historyGeneration: number;
        stats: Promise<ValidatorsStats>;
      }
    | undefined;

  constructor(
    protected epochCache: EpochCache,
    protected archiver: L2BlockSource,
    protected p2p: P2PClient,
    protected store: SentinelStore,
    protected reexecutionTracker: CheckpointReexecutionTracker,
    protected inbox: InboxEndpointReader,
    protected config: SentinelRuntimeConfig,
    protected logger = createLogger('node:sentinel'),
  ) {
    super();
    const interval = (epochCache.getL1Constants().ethereumSlotDuration * 1000) / 4;
    this.runningPromise = new RunningPromise(this.work.bind(this), logger, interval);
  }

  private getSignatureContext(): CoordinationSignatureContext {
    return {
      chainId: this.config.l1ChainId,
      rollupAddress: this.config.rollupAddress,
    };
  }

  public updateConfig(config: Partial<SlasherConfig>) {
    this.config = { ...this.config, ...config };
  }

  public async start() {
    await this.init();
    this.runningPromise.start();
  }

  /**
   * Loads the initial slot. We will not process anything at or before the initial slot. Floors at the
   * archiver's synced L2 slot so the sentinel keeps making forward progress when L1 is advancing but L2 has no
   * activity (the synced slot is driven by L1 sync, not by L2 blocks). Falls back to the wallclock if the
   * archiver isn't ready yet (cold start).
   */
  protected async init() {
    this.initialSlot = await this.getCurrentSlot();
    this.logger.info(`Starting validator sentinel with initial slot ${this.initialSlot}`);
  }

  /**
   * Returns the L2 slot the sentinel should treat as "current": the archiver's last fully
   * synced L2 slot, falling back to the wallclock slot when the archiver isn't ready yet
   * (cold start). Anchoring to the synced slot keeps timing arithmetic (initial floor,
   * per-slot lag, end-of-epoch buffer, stats-range fallback) from speculating ahead of where
   * L1 actually is.
   */
  protected async getCurrentSlot(): Promise<SlotNumber> {
    return (await this.archiver.getSyncedL2SlotNumber()) ?? this.epochCache.getSlotNow();
  }

  public stop() {
    return this.runningPromise.stop();
  }

  /**
   * Fetches the L1-confirmed checkpoint covering a slot (if any) and derives the slot-level data the
   * activity classifier needs: the checkpoint number, archive root, consensus payload hash (used to fetch
   * matching p2p attestations regardless of feeAssetPriceModifier variants), and the recovered attestor set.
   * Reads on demand so the result is always against the canonical chain — a reorged-out checkpoint simply
   * stops being returned, with no stale mapping to clean up.
   */
  protected async getCheckpointForSlot(slot: SlotNumber): Promise<
    | {
        checkpointNumber: CheckpointNumber;
        archive: string;
        proposalPayloadHash: CheckpointProposalHash;
        attestors: EthAddress[];
      }
    | undefined
  > {
    const checkpoint = await this.archiver.getCheckpoint({ slot });
    if (!checkpoint) {
      return undefined;
    }
    const signatureContext = this.getSignatureContext();
    const proposalPayloadHash = CheckpointProposalHash.fromBuffer(
      ConsensusPayload.fromCheckpoint(checkpoint.checkpoint, signatureContext).getPayloadHash(),
    );
    return {
      checkpointNumber: checkpoint.checkpoint.number,
      archive: checkpoint.checkpoint.archive.root.toString(),
      proposalPayloadHash,
      attestors: getAttestationInfoFromPublishedCheckpoint(checkpoint, signatureContext)
        .filter(a => a.status === 'recovered-from-signature')
        .map(a => a.address!),
    };
  }

  /**
   * Called once per epoch, after the configured end-of-epoch buffer has elapsed beyond the
   * epoch's last slot. Computes per-epoch performance from the slot-level history collected
   * by `processSlot` and emits any inactivity slash payloads.
   */
  protected async handleEpochEnd(epoch: EpochNumber) {
    this.logger.debug(`Computing epoch performance for epoch ${epoch}`);
    const performance = await this.computeEpochPerformance(epoch);
    this.logger.info(`Computed epoch performance for epoch ${epoch}`, performance);

    await this.store.updateEpochPerformance(epoch, performance);
    await this.handleEpochPerformance(epoch, performance);
  }

  protected async computeEpochPerformance(epoch: EpochNumber): Promise<ValidatorsEpochPerformance> {
    const [fromSlot, toSlot] = getSlotRangeForEpoch(epoch, this.epochCache.getL1Constants());
    // An unstable committee throws, so the work loop retries the epoch once its seed is fixed.
    const lookup = requireStableCommittee(await this.epochCache.getCommittee(fromSlot));
    if (lookup.isEscapeHatchOpen) {
      this.logger.info(`Skipping epoch performance for epoch ${epoch} - escape hatch is open`);
      return {};
    }
    if (lookup.state === 'none') {
      this.logger.trace(`No committee found for slot ${fromSlot}`);
      return {};
    }
    // An open committee has no members, so its stats cover no validators.
    const committee = lookup.state === 'members' ? lookup.committee : [];

    const stats = await this.computeStats({
      fromSlot,
      toSlot,
      validators: committee,
    });
    this.logger.debug(`Stats for epoch ${epoch}`, { ...stats, fromSlot, toSlot, epoch });

    // Note that we are NOT using the total slots in the epoch as `total` here, since we only
    // compute missed attestations over the blocks that had a proposal in them. So, let's say
    // we have an epoch with 10 slots, but only 5 had a block proposal. A validator that was
    // offline, assuming they were not picked as proposer, will then be reported as having missed
    // 5/5 attestations. If we used the total, they'd be reported as 5/10, which would probably
    // allow them to avoid being slashed.
    return mapValues(stats.stats, stat => ({
      missed: stat.missedAttestations.count + stat.missedProposals.count,
      total: stat.missedAttestations.total + stat.missedProposals.total,
    }));
  }

  /**
   * Checks if a validator has been inactive for the specified number of consecutive epochs for which we have data on it.
   * @param validator The validator address to check
   * @param currentEpoch Epochs strictly before the current one are evaluated only
   * @param requiredConsecutiveEpochs Number of consecutive epochs required for slashing
   */
  protected async checkPastInactivity(
    validator: EthAddress,
    currentEpoch: EpochNumber,
    requiredConsecutiveEpochs: number,
  ): Promise<boolean> {
    if (requiredConsecutiveEpochs === 0) {
      return true;
    }

    // Get all historical per-epoch performance for this validator
    const allPerformance = await this.store.getEpochPerformance(validator);

    // Sort by epoch descending to get most recent first, keep only epochs strictly before the current one, and get the first N
    const pastEpochs = allPerformance.sort((a, b) => Number(b.epoch - a.epoch)).filter(p => p.epoch < currentEpoch);

    // If we don't have enough historical data, don't slash
    if (pastEpochs.length < requiredConsecutiveEpochs) {
      this.logger.debug(
        `Not enough historical data for slashing ${validator} for inactivity (${allPerformance.length} epochs < ${requiredConsecutiveEpochs} required)`,
      );
      return false;
    }

    // Check that we have at least requiredConsecutiveEpochs and that all of them are above the inactivity threshold
    return pastEpochs
      .slice(0, requiredConsecutiveEpochs)
      .every(p => (p.total === 0 ? false : p.missed / p.total >= this.config.slashInactivityTargetPercentage));
  }

  protected async handleEpochPerformance(epoch: EpochNumber, performance: ValidatorsEpochPerformance) {
    const inactiveValidators = getEntries(performance)
      .filter(([_, { missed, total }]) => total > 0 && missed / total >= this.config.slashInactivityTargetPercentage)
      .map(([address]) => address);

    this.logger.debug(`Found ${inactiveValidators.length} inactive validators in epoch ${epoch}`, {
      inactiveValidators,
      epoch,
      inactivityTargetPercentage: this.config.slashInactivityTargetPercentage,
    });

    const epochThreshold = this.config.slashInactivityConsecutiveEpochThreshold;
    const criminals: string[] = await filterAsync(inactiveValidators, address =>
      this.checkPastInactivity(EthAddress.fromString(address), epoch, epochThreshold - 1),
    );

    const args: WantToSlashArgs[] = criminals.map(address => ({
      validator: EthAddress.fromString(address),
      amount: this.config.slashInactivityPenalty,
      offenseType: OffenseType.INACTIVITY,
      epochOrSlot: BigInt(epoch),
    }));

    if (criminals.length > 0) {
      this.logger.info(
        `Identified ${criminals.length} inactivity offenses in at least ${epochThreshold} consecutive epochs`,
        {
          offenses: args.map(arg => ({
            validator: arg.validator.toString(),
            amount: arg.amount,
            offenseType: getOffenseTypeName(arg.offenseType),
            epochOrSlot: arg.epochOrSlot,
          })),
          epochThreshold,
        },
      );
      this.emit(WANT_TO_SLASH_EVENT, args);
    }
  }

  /**
   * Process data for two L2 slots ago.
   * Note that we do not process historical data, since we rely on p2p data for processing,
   * and we don't have that data if we were offline during the period.
   *
   * `currentSlot` is anchored to the archiver's last synced L2 slot rather than the wallclock,
   * so the per-slot lag (`isReadyToProcess`) and the end-of-epoch buffer (`processEpochEnds`)
   * advance with archiver.
   */
  public async work() {
    const currentSlot = await this.getCurrentSlot();
    try {
      // Per-slot activity recording (lag = 2 slots for P2P attestation settlement).
      const targetSlot = await this.isReadyToProcess(currentSlot);
      if (targetSlot !== false) {
        await this.processSlot(targetSlot);
      }

      // End-of-epoch evaluation (lag = sentinelEpochEndBufferSlots beyond the epoch's last slot).
      await this.processEpochEnds(currentSlot);
    } catch (err) {
      this.logger.error(`Failed to process slot ${currentSlot}`, err);
    }
  }

  /**
   * After the configured buffer has elapsed past an epoch's last slot, runs the end-of-epoch
   * aggregator for that epoch. Catches up if multiple epochs become eligible at once.
   */
  protected async processEpochEnds(currentSlot: SlotNumber) {
    const constants = this.epochCache.getL1Constants();
    const buffer = this.config.sentinelEpochEndBufferSlots;
    if (currentSlot < buffer) {
      return;
    }
    if (this.initialSlot === undefined) {
      return;
    }

    // We can close epoch E iff:
    //  - the per-slot recorder has covered the epoch's last slot (lastProcessedSlot ≥ toSlot(E))
    //  - the buffer has elapsed past the epoch's last slot (currentSlot − buffer ≥ toSlot(E))
    //  - the epoch is not in the past relative to when the sentinel started (toSlot(E) > initialSlot)
    if (this.lastProcessedSlot === undefined) {
      return;
    }
    const slotForBuffer = SlotNumber(currentSlot - buffer);

    // First eligible epoch to close is the one after lastEvaluatedEpoch, or the epoch containing
    // the initial slot if we haven't evaluated any yet (the initialSlot epoch may be partial — we
    // don't try to evaluate it, we start from initialSlot's epoch + 1).
    const startEpoch =
      this.lastEvaluatedEpoch !== undefined
        ? EpochNumber(this.lastEvaluatedEpoch + 1)
        : EpochNumber(getEpochAtSlot(this.initialSlot, constants) + 1);

    for (let epoch = startEpoch; ; epoch = EpochNumber(epoch + 1)) {
      const [, toSlot] = getSlotRangeForEpoch(epoch, constants);
      if (toSlot > this.lastProcessedSlot || toSlot > slotForBuffer) {
        break;
      }
      await this.handleEpochEnd(epoch);
      this.lastEvaluatedEpoch = epoch;
    }
  }

  /**
   * Check if we are ready to process data for two L2 slots ago, so we allow plenty of time for p2p to process all in-flight attestations.
   * We also don't move past the archiver last synced L2 slot, as we don't want to process data that is not yet available.
   * Last, we check the p2p is synced with the archiver, so it has pulled all attestations from it.
   */
  protected async isReadyToProcess(currentSlot: SlotNumber): Promise<SlotNumber | false> {
    if (currentSlot < 2) {
      this.logger.trace(`Current slot ${currentSlot} too early.`);
      return false;
    }

    const targetSlot = SlotNumber(currentSlot - 2);
    if (this.lastProcessedSlot && this.lastProcessedSlot >= targetSlot) {
      this.logger.trace(`Already processed slot ${targetSlot}`, { lastProcessedSlot: this.lastProcessedSlot });
      return false;
    }

    if (this.initialSlot === undefined) {
      this.logger.error(`Initial slot not loaded.`);
      return false;
    }

    if (targetSlot <= this.initialSlot) {
      this.logger.trace(`Refusing to process slot ${targetSlot} given initial slot ${this.initialSlot}`);
      return false;
    }

    const syncedSlot = await this.archiver.getSyncedL2SlotNumber();
    if (syncedSlot === undefined || syncedSlot < targetSlot) {
      this.logger.debug(`Waiting for archiver to sync with L2 slot ${targetSlot}`, { syncedSlot, targetSlot });
      return false;
    }

    const archiverLastBlockHash = await this.archiver.getL2Tips().then(tip => tip.proposed.hash);
    const p2pLastBlockHash = await this.p2p.getL2Tips().then(tips => tips.proposed.hash);
    const isP2pSynced = archiverLastBlockHash === p2pLastBlockHash;
    if (!isP2pSynced) {
      this.logger.debug(`Waiting for P2P client to sync with archiver`, { archiverLastBlockHash, p2pLastBlockHash });
      return false;
    }

    return targetSlot;
  }

  /**
   * Gathers committee and proposer data for a given slot, computes slot stats,
   * and updates overall stats.
   */
  protected async processSlot(slot: SlotNumber) {
    // An unstable committee throws, so the work loop retries the slot once its seed is fixed.
    const lookup = requireStableCommittee(await this.epochCache.getCommittee(slot));
    const { epoch } = lookup;
    if (lookup.isEscapeHatchOpen) {
      this.logger.info(`Skipping slot ${slot} at epoch ${epoch} - escape hatch is open`);
      this.lastProcessedSlot = slot;
      return;
    }
    if (lookup.state !== 'members') {
      this.logger.trace(`No committee found for slot ${slot} at epoch ${epoch}`, { committeeState: lookup.state });
      this.lastProcessedSlot = slot;
      return;
    }
    const { committee, seed } = lookup;
    const proposerIndex = this.epochCache.computeProposerIndex(slot, epoch, seed, BigInt(committee.length));
    const proposer = committee[Number(proposerIndex)];
    const stats = await this.getSlotActivity(slot, epoch, proposer, committee);
    this.logger.verbose(`Updating L2 slot ${slot} observed activity`, stats);
    await this.updateValidators(slot, stats);
    if (stats[proposer.toString()] === 'checkpoint-unpublished') {
      this.emitUnpublishedCheckpointOffense(proposer, slot);
    }
    this.lastProcessedSlot = slot;
  }

  private emitUnpublishedCheckpointOffense(proposer: EthAddress, slot: SlotNumber) {
    const offense: WantToSlashArgs = {
      validator: proposer,
      amount: this.config.slashUnpublishedCheckpointPenalty,
      offenseType: OffenseType.UNPUBLISHED_CHECKPOINT,
      epochOrSlot: BigInt(slot),
    };
    this.logger.info('Identified unpublished checkpoint offense', {
      validator: offense.validator.toString(),
      amount: offense.amount,
      offenseType: getOffenseTypeName(offense.offenseType),
      epochOrSlot: offense.epochOrSlot,
    });
    this.emit(WANT_TO_SLASH_EVENT, [offense]);
  }

  /**
   * Computes activity for a given slot using the six-case taxonomy.
   *
   * Proposer status:
   *  - case 6 `checkpoint-mined`        — a checkpoint covering this slot has landed on L1.
   *  - case 5a `checkpoint-unpublished` — a valid proposal with its parent on L1 reached quorum but
   *                                       was not landed by the proposer.
   *  - case 5b `checkpoint-orphaned`    — a valid proposal could not land because its parent never
   *                                       reached L1, or because an earlier slot took its checkpoint number.
   *  - case 5 `checkpoint-valid`        — the local node re-executed a checkpoint proposal for this
   *                                       slot successfully, and it could not be refined into 5a or 5b.
   *  - case 4 `checkpoint-invalid`      — the local node re-executed a checkpoint proposal for this
   *                                       slot and rejected it.
   *  - case 3 `checkpoint-unvalidated`  — the local node observed a checkpoint proposal for this
   *                                       slot but could not validate it (missing data, timeouts).
   *  - case 2 `checkpoint-missed`       — block proposals seen on P2P but no checkpoint proposal.
   *  - case 1 `blocks-missed`           — no block proposals seen for this slot.
   *
   * Missing-attestor penalties apply only in cases 5 (including 5a and 5b) and 6, where the local
   * node has positive evidence the checkpoint was valid or has been canonicalised on L1, and never when
   * the proposal conflicts with a checkpoint that landed in its parent's position or its own.
   */
  protected async getSlotActivity(slot: SlotNumber, epoch: EpochNumber, proposer: EthAddress, committee: EthAddress[]) {
    this.logger.debug(`Computing stats for slot ${slot} at epoch ${epoch}`, { slot, epoch, proposer, committee });

    // Gather attestors from both p2p (live attestations) and the archiver (signers on the
    // checkpoint if one has landed on L1). Fetched on demand so it always reflects the canonical chain.
    // Used regardless of which case applies.
    const checkpoint = await this.getCheckpointForSlot(slot);
    const p2pAttested = await this.p2p.getCheckpointAttestationsForSlot(slot, checkpoint?.proposalPayloadHash);
    const p2pAttestors = compactArray(p2pAttested.map(a => a.getSender()));
    const attestors = new Set(
      [...p2pAttestors.map(a => a.toString()), ...(checkpoint?.attestors.map(a => a.toString()) ?? [])].filter(
        addr => proposer.toString() !== addr,
      ),
    );

    // Determine the proposer status from the six-case taxonomy. A valid proposal that never reached L1 (case 5) is
    // refined into `checkpoint-unpublished` (5a) or `checkpoint-orphaned` (5b) when the evidence allows it.
    const reexecutionOutcome = this.reexecutionTracker.getOutcomeForSlot(slot);
    let status:
      | 'checkpoint-mined'
      | 'checkpoint-unpublished'
      | 'checkpoint-orphaned'
      | 'checkpoint-valid'
      | 'checkpoint-invalid'
      | 'checkpoint-unvalidated'
      | 'checkpoint-missed'
      | 'blocks-missed';
    let classification: UnpublishedProposalClassification | undefined;
    if (checkpoint) {
      status = 'checkpoint-mined';
    } else if (reexecutionOutcome === 'valid') {
      classification = await this.classifyUnpublishedProposal(slot, proposer, committee, p2pAttested);
      status = classification.status;
    } else if (reexecutionOutcome === 'invalid') {
      status = 'checkpoint-invalid';
    } else if (reexecutionOutcome === 'unvalidated') {
      status = 'checkpoint-unvalidated';
    } else {
      // No L1 checkpoint, no local re-execution outcome for this slot. Distinguish "proposer
      // sent block proposals but never made a checkpoint" from "proposer sent nothing".
      const hasBlockProposals = await this.p2p.hasBlockProposalsForSlot(slot);
      status = hasBlockProposals ? 'checkpoint-missed' : 'blocks-missed';
    }
    this.logger.debug(`Checkpoint status for slot ${slot}: ${status}`, { ...checkpoint, slot });

    // Missing-attestor faults only apply when we have positive evidence the proposal was valid.
    // A local `invalid` verdict vetoes them even for a mined checkpoint (an honest validator refuses
    // to sign what it re-executed as invalid), and so does a proposal equivocation in the slot: with
    // two conflicting proposals an honest attestor may have seen an invalid one and correctly
    // declined, so neither must count as a missed attestor (inactivity slashing). Nor does a proposal that conflicts
    // with a checkpoint that landed on L1 (see excusesMissingAttestations).
    const hasEquivocation = this.reexecutionTracker.hasEquivocation(slot);
    const attestorsExpected =
      (status === 'checkpoint-mined' ||
        status === 'checkpoint-unpublished' ||
        status === 'checkpoint-orphaned' ||
        status === 'checkpoint-valid') &&
      reexecutionOutcome !== 'invalid' &&
      !hasEquivocation &&
      !excusesMissingAttestations(classification);
    const missedAttestors = new Set(
      attestorsExpected
        ? committee.filter(v => !attestors.has(v.toString()) && !proposer.equals(v)).map(v => v.toString())
        : [],
    );

    this.logger.debug(`Retrieved ${attestors.size} attestors out of ${committee.length} for slot ${slot}`, {
      status,
      proposer: proposer.toString(),
      ...checkpoint,
      slot,
      attestors: [...attestors],
      missedAttestors: [...missedAttestors],
      committee: committee.map(c => c.toString()),
    });

    // Compute the status for each validator in the committee
    const statusFor = (who: `0x${string}`): ValidatorStatusInSlot | undefined => {
      if (who === proposer.toString()) {
        return status;
      } else if (attestors.has(who)) {
        return 'attestation-sent';
      } else if (missedAttestors.has(who)) {
        return 'attestation-missed';
      } else {
        return undefined;
      }
    };

    return Object.fromEntries(committee.map(v => v.toString()).map(who => [who, statusFor(who)]));
  }

  /**
   * Refines case 5 (a checkpoint proposal for the slot re-executed as valid, with no checkpoint for the slot on L1)
   * into whose fault it was that the proposal did not land:
   *
   *  - `checkpoint-orphaned` (5b) when other proposers prevented it: the parent it built on never landed on L1 (it is
   *    missing, or a different checkpoint holds the parent's position), or, with a quorum of attestations, an earlier
   *    slot's checkpoint landed with its number after it built on the previous one (`unexpected-parent-appeared`).
   *    The latter happens when the earlier slot's proposal reached this proposer too late to build on.
   *  - `checkpoint-unpublished` (5a) when its parent is on L1 and a quorum of the committee attested, so the proposer
   *    had everything it needed to publish. A later slot that lands the same checkpoint number does not exempt it:
   *    that slot only got the number because this proposer failed to land it.
   *  - `checkpoint-valid` (5) otherwise: the slot had an equivocation, the tracker has no parent or payload data to
   *    judge by, or attestations fell short of quorum. Short of quorum is a fault of the attestors, who are tagged
   *    `attestation-missed`, except after an unexpected parent appeared (`unexpected-parent-appeared`), when
   *    refusing to attest was correct.
   *
   * Only attestations for the proposal's own payload count toward quorum, since those are the only ones its proposer
   * could have published.
   */
  protected async classifyUnpublishedProposal(
    slot: SlotNumber,
    proposer: EthAddress,
    committee: EthAddress[],
    p2pAttested: CheckpointAttestation[],
  ): Promise<UnpublishedProposalClassification> {
    if (this.reexecutionTracker.hasEquivocation(slot)) {
      return { status: 'checkpoint-valid', reason: 'equivocation' };
    }
    const record = this.reexecutionTracker.getRecordForSlot(slot);
    const checkpointNumber = record?.checkpointNumber;
    const lastArchiveRoot = record?.lastArchiveRoot;
    const payloadHash = record?.payloadHash;
    const inboxTotalMsgCount = record?.inboxTotalMsgCount;
    const inboxRollingHash = record?.inboxRollingHash;
    if (
      checkpointNumber === undefined ||
      lastArchiveRoot === undefined ||
      payloadHash === undefined ||
      inboxTotalMsgCount === undefined ||
      inboxRollingHash === undefined
    ) {
      return { status: 'checkpoint-valid', reason: 'no-proposal-data' };
    }

    const logData = { slot, proposer: proposer.toString(), checkpointNumber };
    const orphaned = (
      reason: OrphanedProposalReason,
      extra: Record<string, unknown> = {},
      level: 'info' | 'verbose' = 'verbose',
    ): UnpublishedProposalClassification => {
      this.logger[level](
        `Valid checkpoint proposal for slot ${slot} was orphaned (${reason}): ${ORPHANED_PROPOSAL_REASON_DESCRIPTIONS[reason]}`,
        { ...logData, ...extra, reason },
      );
      return { status: 'checkpoint-orphaned', reason };
    };

    // The first checkpoint builds on genesis, which is always on L1.
    const parentNumber = checkpointNumber - 1;
    if (parentNumber >= INITIAL_CHECKPOINT_NUMBER) {
      const parent = await this.archiver.getCheckpointData({ number: CheckpointNumber(parentNumber) });
      if (!parent) {
        return orphaned('parent-not-on-l1');
      }
      if (parent.archive.root.toString() !== lastArchiveRoot) {
        return orphaned('parent-hash-mismatch');
      }
    }

    // The proposer's own attestation counts, as it does when its sequencer collects attestations for L1.
    const committeeMembers = new Set(committee.map(member => member.toString()));
    const attestationCount = new Set(
      p2pAttested
        .filter(attestation => attestation.getPayloadHash() === payloadHash)
        .map(attestation => attestation.getSender()?.toString())
        .filter(attestor => attestor !== undefined && committeeMembers.has(attestor)),
    ).size;
    const quorum = computeQuorum(committee.length);

    // A checkpoint landed for the slot itself would have made this case 6, so a holder of the same number comes from
    // an earlier or a later slot. Only an earlier one can have stopped this proposal from landing.
    const sameNumber = await this.archiver.getCheckpointData({ number: checkpointNumber });
    const sameNumberSlot = sameNumber?.header.slotNumber;
    if (sameNumberSlot !== undefined && sameNumberSlot < slot) {
      const conflictData = { takenBySlot: sameNumberSlot, attestationCount, quorum };
      if (attestationCount < quorum) {
        this.logger.verbose(
          `Valid checkpoint proposal for slot ${slot} fell short of quorum after checkpoint ${checkpointNumber} landed ` +
            `from earlier slot ${sameNumberSlot} (unexpected-parent-appeared), so missing attestations are not counted`,
          { ...logData, ...conflictData, reason: 'unexpected-parent-appeared' },
        );
        return { status: 'checkpoint-valid', reason: 'unexpected-parent-appeared' };
      }
      return orphaned('unexpected-parent-appeared', conflictData);
    }

    // Confirm the proposal's signed Inbox endpoint is still a live bucket boundary on L1 that existed during `slot`.
    // An L1 reorg between P2P broadcast and L1 submission can change the message prefix, shift bucket boundaries, or
    // re-mine the bucket after `slot` ended, preventing an honest proposer from landing the checkpoint.
    const endpointCheck = await checkInboxEndpoint(this.inbox, inboxTotalMsgCount, inboxRollingHash);
    const nextSlotStart = getTimestampForSlot(SlotNumber(slot + 1), this.epochCache.getL1Constants());
    const inboxBaseData = {
      attestationCount,
      quorum,
      inboxTotalMsgCount,
      inboxRollingHash: inboxRollingHash.toString(),
      inboxL1BlockNumber: endpointCheck.l1BlockNumber,
    };

    const inboxInvalidationReason = !endpointCheck.verified
      ? endpointCheck.reason === 'rolling_hash_mismatch' || endpointCheck.reason === 'interior_position'
        ? endpointCheck.reason
        : undefined
      : endpointCheck.bucketTimestamp >= nextSlotStart
        ? ('bucket_opened_after_slot' as const)
        : undefined;

    if (inboxInvalidationReason !== undefined) {
      const invalidationData = {
        ...inboxBaseData,
        inboxCheckReason: inboxInvalidationReason,
        ...(endpointCheck.verified
          ? {
              inboxBucketSeq: endpointCheck.bucketSeq,
              inboxBucketTimestamp: endpointCheck.bucketTimestamp,
              nextSlotStart,
            }
          : endpointCheck.reason !== 'unreadable'
            ? { inboxEndpointTotal: endpointCheck.endpointTotal }
            : {}),
      };
      if (attestationCount < quorum) {
        this.logger.info(
          `Valid checkpoint proposal for slot ${slot} fell short of quorum and its Inbox endpoint is no longer valid ` +
            `on L1 (${inboxInvalidationReason}), so missing attestations are not counted`,
          { ...logData, ...invalidationData, reason: 'inbox-endpoint-invalidated' },
        );
        return { status: 'checkpoint-valid', reason: 'inbox-endpoint-invalidated' };
      }
      return orphaned('inbox-endpoint-invalidated', invalidationData, 'info');
    }

    if (attestationCount < quorum) {
      return { status: 'checkpoint-valid', reason: 'below-quorum' };
    }

    if (!endpointCheck.verified) {
      const logLevel = endpointCheck.reason === 'unreadable' ? 'warn' : 'verbose';
      this.logger[logLevel](
        `Skipping unpublished-checkpoint classification for slot ${slot}: Inbox endpoint could not be verified on L1 (${endpointCheck.reason})`,
        {
          ...logData,
          ...inboxBaseData,
          inboxCheckReason: endpointCheck.reason,
          ...(endpointCheck.reason === 'unreadable' ? { err: endpointCheck.err } : {}),
        },
      );
      return { status: 'checkpoint-valid', reason: 'inbox-endpoint-unverified' };
    }

    this.logger.info(
      `Proposer did not publish checkpoint ${checkpointNumber} for slot ${slot} despite quorum and valid Inbox endpoint`,
      {
        ...logData,
        ...inboxBaseData,
        inboxBucketSeq: endpointCheck.bucketSeq,
        inboxBucketTimestamp: endpointCheck.bucketTimestamp,
      },
    );
    return { status: 'checkpoint-unpublished' };
  }

  /** Push the status for each slot for each validator. */
  protected async updateValidators(slot: SlotNumber, stats: Record<`0x${string}`, ValidatorStatusInSlot | undefined>) {
    this.historyGeneration++;
    try {
      await this.store.updateValidators(slot, stats);
    } finally {
      this.historyGeneration++;
    }
  }

  /**
   * Computes stats to be returned based on stored data. Calls without arguments cover the default window ending at the
   * last processed slot and are served from a cache that is refreshed whenever that slot or the stored history changes.
   */
  public computeStats(
    args: { fromSlot?: SlotNumber; toSlot?: SlotNumber; validators?: EthAddress[] } = {},
  ): Promise<ValidatorsStats> {
    const isDefaultWindow = args.fromSlot === undefined && args.toSlot === undefined && args.validators === undefined;
    // Before the first processed slot the default window ends at the wall-clock slot, which moves without any write.
    if (!isDefaultWindow || this.lastProcessedSlot === undefined) {
      return this.computeStatsUncached(args);
    }

    const { lastProcessedSlot, initialSlot, historyGeneration } = this;
    if (
      this.defaultStatsCache?.lastProcessedSlot !== lastProcessedSlot ||
      this.defaultStatsCache.initialSlot !== initialSlot ||
      this.defaultStatsCache.historyGeneration !== historyGeneration
    ) {
      const stats = this.computeStatsUncached(args);
      const entry = { lastProcessedSlot, initialSlot, historyGeneration, stats };
      this.defaultStatsCache = entry;
      // A failed computation is dropped so the next caller retries instead of receiving the cached rejection.
      stats.catch(() => {
        if (this.defaultStatsCache === entry) {
          this.defaultStatsCache = undefined;
        }
      });
    }
    return this.defaultStatsCache.stats;
  }

  private async computeStatsUncached({
    fromSlot,
    toSlot,
    validators,
  }: {
    fromSlot?: SlotNumber;
    toSlot?: SlotNumber;
    validators?: EthAddress[];
  }): Promise<ValidatorsStats> {
    const histories = validators
      ? fromEntries(await Promise.all(validators.map(async v => [v.toString(), await this.store.getHistory(v)])))
      : await this.store.getHistories();

    const slotNow = await this.getCurrentSlot();
    fromSlot ??= SlotNumber(Math.max((this.lastProcessedSlot ?? slotNow) - this.store.getHistoryLength(), 0));
    toSlot ??= this.lastProcessedSlot ?? slotNow;

    const stats = mapValues(histories, (history, address) =>
      this.computeStatsForValidator(address, history ?? [], fromSlot, toSlot),
    );

    return {
      stats,
      lastProcessedSlot: this.lastProcessedSlot,
      initialSlot: this.initialSlot,
      slotWindow: this.store.getHistoryLength(),
    };
  }

  /** Computes stats for a single validator. */
  public async getValidatorStats(
    validatorAddress: EthAddress,
    fromSlot?: SlotNumber,
    toSlot?: SlotNumber,
  ): Promise<SingleValidatorStats | undefined> {
    const [result] = await this.getValidatorStatsBatch([validatorAddress], fromSlot, toSlot);
    return result ?? undefined;
  }

  /** Computes stats in input order, sharing slot bounds and reads for duplicate validators. */
  public async getValidatorStatsBatch(
    validatorAddresses: EthAddress[],
    fromSlot?: SlotNumber,
    toSlot?: SlotNumber,
  ): Promise<(SingleValidatorStats | null)[]> {
    if (validatorAddresses.length === 0) {
      return [];
    }

    const lastProcessedSlot = this.lastProcessedSlot;
    const initialSlot = this.initialSlot;
    const slotWindow = this.store.getHistoryLength();
    const slot =
      lastProcessedSlot ?? (fromSlot === undefined || toSlot === undefined ? await this.getCurrentSlot() : 0);
    const effectiveFromSlot = fromSlot ?? SlotNumber(Math.max(slot - slotWindow, 0));
    const effectiveToSlot = toSlot ?? SlotNumber(slot);

    if (effectiveFromSlot > effectiveToSlot) {
      throw new Error('fromSlot must be less than or equal to toSlot');
    }

    if (BigInt(effectiveToSlot) - BigInt(effectiveFromSlot) > BigInt(slotWindow)) {
      throw new Error(
        `Slot range (${BigInt(effectiveToSlot) - BigInt(effectiveFromSlot)}) exceeds history length (${slotWindow}). ` +
          `Requested range: ${effectiveFromSlot} to ${effectiveToSlot}.`,
      );
    }

    const addresses = [...new Map(validatorAddresses.map(address => [address.toString(), address])).values()];
    const [histories, performances] = await Promise.all([
      this.store.getHistoryBatch(addresses),
      this.store.getEpochPerformanceBatch(addresses),
    ]);

    const results = addresses.map((address, index): SingleValidatorStats | null => {
      const history = histories[index];
      if (!history?.length) {
        return null;
      }
      return {
        validator: this.computeStatsForValidator(address.toString(), history, effectiveFromSlot, effectiveToSlot),
        allTimeEpochPerformance: performances[index],
        lastProcessedSlot,
        initialSlot,
        slotWindow,
      };
    });
    const resultsByAddress = new Map(addresses.map((address, index) => [address.toString(), results[index]]));
    return validatorAddresses.map(address => resultsByAddress.get(address.toString()) ?? null);
  }

  protected computeStatsForValidator(
    address: `0x${string}`,
    allHistory: ValidatorStatusHistory,
    fromSlot?: SlotNumber,
    toSlot?: SlotNumber,
  ): ValidatorStats {
    let history = fromSlot ? allHistory.filter(h => BigInt(h.slot) >= fromSlot) : allHistory;
    history = toSlot ? history.filter(h => BigInt(h.slot) <= toSlot) : history;
    const lastProposal = history
      .filter(
        h =>
          h.status === 'checkpoint-valid' ||
          h.status === 'checkpoint-unpublished' ||
          h.status === 'checkpoint-orphaned' ||
          h.status === 'checkpoint-mined',
      )
      .at(-1);
    const lastAttestation = history.filter(h => h.status === 'attestation-sent').at(-1);
    return {
      address: EthAddress.fromString(address),
      lastProposal: this.computeFromSlot(lastProposal?.slot),
      lastAttestation: this.computeFromSlot(lastAttestation?.slot),
      totalSlots: history.length,
      missedProposals: this.computeMissed(history, 'proposer', [
        'checkpoint-missed',
        'blocks-missed',
        'checkpoint-invalid',
        'checkpoint-unvalidated',
      ]),
      missedAttestations: this.computeMissed(history, 'attestation', ['attestation-missed']),
      history,
    };
  }

  protected computeMissed(
    history: ValidatorStatusHistory,
    computeOverCategory: ValidatorStatusType | undefined,
    filter: ValidatorStatusInSlot[],
  ) {
    const relevantHistory = history.filter(
      h => !computeOverCategory || statusToCategory(h.status) === computeOverCategory,
    );
    const filteredHistory = relevantHistory.filter(h => filter.includes(h.status));
    return {
      currentStreak: countWhile([...relevantHistory].reverse(), h => filter.includes(h.status)),
      rate: relevantHistory.length === 0 ? undefined : filteredHistory.length / relevantHistory.length,
      count: filteredHistory.length,
      total: relevantHistory.length,
    };
  }

  protected computeFromSlot(slot: SlotNumber | undefined) {
    if (slot === undefined) {
      return undefined;
    }
    const timestamp = getTimestampForSlot(slot, this.epochCache.getL1Constants());
    return { timestamp, slot, date: new Date(Number(timestamp) * 1000).toISOString() };
  }
}
